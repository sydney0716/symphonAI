import { runCheck, type CheckShell } from './check-runner.js'
import { phaseFinishNotice } from './roadmap.js'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkStore } from './store.js'
import { checksFor, type Loop, type Entry, type BoardSnapshot } from './work.js'
import { git, gitOutput, serial, exists } from './git.js'
import { reviewPending } from './loops.js'
import { shorten } from './limits.js'
import type {} from './index.js'
const failedChecks = (loop: Loop) => (loop.final_checks ?? []).filter(check => !check.passed)
const failedCheckText = (loop: Loop) =>
  shorten(failedChecks(loop).map(check => `${check.spec_id} · ${check.command}${check.output ? ` (${check.output.trim()})` : ''}`).join('; '), 1000)
const missingFix = (loop: Loop, work: Entry[]) => failedChecks(loop).some(check => !work.some(entry => entry.spec && entry.follows === check.spec_id))

export function createDecisions(ctx: Context, store: WorkStore) {
  const checkAgents = new Set<string>(),
    checkFinished = new Map<string, { promise: Promise<void>; resolve: () => void }>()
  const checkControllers = new Map<string, AbortController>()
  const lifetime = new AbortController(),
    active = new Map<string, Promise<void>>(),
    checking = new Set<string>(),
    announced = new Map<string, string>()
  const update = async (root: string, id: string, change: (loop: Loop) => Loop) =>
    store.transact(root, current => ({
      data: { ...current, loops: current.loops?.map(loop => (loop.id === id ? change(loop) : loop)) },
      result: undefined,
    }))
  const notify = (leader: Agent, text: string) =>
    leader.steer({
      id: randomUUID() as Parameters<Agent['steer']>[0]['id'],
      role: 'user',
      source: { kind: 'symphonai-queue' },
      content: [{ type: 'text', text }],
    })
  const announce = (leader: Agent, loop: Loop, text: string) => {
    const key = `${leader.id}:${loop.id}`
    if (announced.get(key) === text) return
    announced.set(key, text)
    notify(leader, text)
  }
  const entries = (snapshot: BoardSnapshot, id: string) =>
    snapshot.agents.flatMap(agent => agent.entries).filter(entry => entry.loop_id === id)
  const removeQueue = async (root: string, id: string) =>
    store.transact(root, current => ({
      data: {
        ...current,
        queue: current.queue?.map(item =>
          item.entry.loop_id === id && (item.state === 'queued' || item.state === 'held')
            ? { ...item, state: 'removed' as const, reason: 'Loop stopped.' }
            : item,
        ),
      },
      result: undefined,
    }))
  const finish = async (leader: Agent, loop: Loop, decision: 'Keep' | 'Discard') => {
    await update(leader.id, loop.id, value => ({ ...value, decision, decision_pending: true }))
    await removeQueue(leader.id, loop.id)
    const snapshot = await store.read(leader.id),
      work = entries(snapshot, loop.id)
    loop = snapshot.loops?.find(value => value.id === loop.id) ?? loop
    let commits = 0
    try {
      commits = (await git(loop.repo, 'log', `${loop.base}..${loop.branch}`, '--format=%s')).split('\n').filter(Boolean).length
    } catch {
      if (decision === 'Keep') throw new Error('The loop branch is missing; cannot keep it.')
    }
    await serial(loop.repo, async () => {
      const paths = new Set([...work.flatMap(entry => (entry.worktree ? [entry.worktree] : [])), loop.integration_path])
      for (const path of paths) if (await exists(path)) await git(loop.repo, 'worktree', 'remove', '--force', path)
      const branches = new Set(work.flatMap(entry => (entry.work_branch ? [entry.work_branch] : [])))
      if (decision === 'Discard') branches.add(loop.branch)
      for (const branch of branches) {
        let present = true
        try {
          await git(loop.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + branch)
        } catch {
          present = false
        }
        if (present) await git(loop.repo, 'branch', '-D', '--', branch)
      }
    })
    await update(leader.id, loop.id, value => ({
      ...value,
      state: decision === 'Discard' ? 'discarded' : value.cancel_requested ? 'cancelled' : 'kept',
      decision,
      decision_pending: false,
      question_id: undefined,
    }))
    await store.mutate(leader.id, agents => ({
      agents: agents.map(agent => ({
        ...agent,
        entries: agent.entries.map(entry => (entry.loop_id === loop.id && entry.worktree ? { ...entry, worktree_removed: true } : entry)),
      })),
      result: undefined,
    }))
    if (decision === 'Keep' && !loop.cancel_requested && (loop.final_checks ?? []).every(check => check.passed)) {
      const phaseNotice = loop.phase ? await phaseFinishNotice(ctx, leader.id, loop.branch, loop.phase).catch(() => '') : ''

      notify(
        leader,
        `${loop.id} is ready to merge on ${loop.branch}: ${commits} commits, final checks ${
          loop.final_checks?.filter(check => check.passed).length ?? 0
        }/${loop.final_checks?.length ?? 0} passed. The work is on that branch; the person's own branch is unchanged. Offer to merge it with merge_work when they ask.${phaseNotice}`,
      )
    } else {
      notify(
        leader,
        `${loop.id} ${decision === 'Discard' ? 'discarded' : loop.cancel_requested ? 'cancelled' : 'kept on ' + loop.branch}: ${commits} commits, final checks ${loop.final_checks?.filter(check => check.passed).length ?? 0}/${loop.final_checks?.length ?? 0} passed.`,
      )
    }
  }
  const finalChecks = async (leader: Agent, loop: Loop) => {
    if (ctx.symphonaiBoard.stops.isHeld(leader.id)) {
      await update(leader.id, loop.id, value => ({ ...value, state: 'paused', paused_from: 'checking' }))
      return
    }
    const key = `${leader.id}:${loop.id}`
    if (checking.has(key)) return
    checking.add(key)
    let resolveCheck!: () => void
    const checkPromise = new Promise<void>(resolve => {
      resolveCheck = resolve
    })
    checkFinished.set(key, { promise: checkPromise, resolve: resolveCheck })
    const controller = new AbortController()
    checkControllers.set(key, controller)
    let checkAgent: Agent | undefined, disposeCheck: (() => Promise<void>) | undefined, oldDirectory: string | undefined
    try {
      await update(leader.id, loop.id, value => ({ ...value, state: 'checking' }))
      const snapshot = await store.read(leader.id),
        plan = snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === loop.plan_id)?.plan
      const work = entries(snapshot, loop.id)
        .filter(entry => entry.spec)
        .sort((a, b) => {
          const order = (entry: Entry) =>
            entry.draft_id
              ? Number(entry.draft_id.split('.')[1])
              : (plan?.drafts.findIndex(draft => draft.sent_as === entry.spec_id?.split('F')[0]) ?? 999)
          return order(a) - order(b)
        })
      const owner = snapshot.agents.find(owner => owner.entries.some(entry => entry.loop_id === loop.id && entry.spec))
      checkAgent = owner ? ctx.agents.get(owner.id as Agent['id']) : undefined
      if (!checkAgent) {
        const handle = await ctx.agents.create({
          sessionId: `loop-check-${randomUUID()}` as Agent['id'],
          meta: {
            cwd: loop.integration_path,
            agentPreset: 'implementer',
            parentSession: leader.id,
            origin: 'subagent',
            delegationDepth: 1,
          },
          setup: async scope => {
            await ctx.agentPresets.mount(scope, 'implementer')
          },
        })
        checkAgent = handle.agent
        disposeCheck = handle.dispose
      }
      checkAgents.add(checkAgent.id)
      try {
        oldDirectory = await ctx.symphonaiBoard.loops.directory().ensure(checkAgent)
      } catch {
        /* The completed spec tree may already be retired. */
      }
      ctx.symphonaiBoard.loops.workspaces.set(checkAgent.id, loop.integration_path)
      await ctx.symphonaiBoard.loops.directory().set(checkAgent, loop.integration_path)
      const records: NonNullable<Loop['final_checks']> = [],
        shell = ctx.get('shell') as CheckShell
      const environment = ctx.get('shellEnv') as { collect(exec: unknown): unknown },
        policy = ctx.get('sandboxPolicy') as { resolve(request: { session: Agent['session'] }): unknown } | undefined
      const latest = new Map<string, string>()
      for (const { spec_id: id } of work) {
        const [base, follow] = id!.split('F')
        const previous = latest.get(base)
        if (!previous || Number(follow ?? 0) > Number(previous.split('F')[1] ?? 0)) latest.set(base, id!)
      }
      for (const entry of work) {
        const spec_id = latest.get(entry.spec_id!.split('F')[0])!
        for (const command of checksFor(entry.spec!)) {
          if (records.some(record => record.spec_id === spec_id && record.command === command)) continue
          if (ctx.symphonaiBoard.stops.isHeld(leader.id) || controller.signal.aborted) return
          let output = '',
            exit_code: number | null = null,
            passed = false
          try {
            const signal = AbortSignal.any([lifetime.signal, controller.signal, AbortSignal.timeout(120000)])
            const check = await runCheck(
              shell,
              {
                command,
                workdir: loop.integration_path,
                timeoutMs: 120000,
                signal,
                dshEnv: environment.collect({ agent: checkAgent, signal, name: 'symphonai_final_check' }),
                ...(shell.sandboxMode === undefined ? {} : { sandboxPolicy: policy?.resolve({ session: checkAgent.session }) }),
              },
              500,
            )
            output = check.output
            if (!check.result) throw new Error('Final check execution failed.')
            if (!check.result.timedOut && !check.result.aborted) exit_code = check.result.exitCode
            passed = exit_code === 0
          } catch {
            output = output || 'Final check could not execute.'
          }
          if (lifetime.signal.aborted || controller.signal.aborted) return
          records.push({ spec_id, command, exit_code, passed, output })
        }
      }
      if (!controller.signal.aborted && !ctx.symphonaiBoard.stops.isHeld(leader.id)) {
        const result = { ...loop, final_checks: records }
        const failed = failedChecks(result)
        const reason = failed.some(check => check.exit_code === null)
          ? `Final checks could not run: ${failedCheckText(result)}`
          : failed.length && failedChecks(loop).length
            ? `Final checks still fail after follow-up work: ${failedCheckText(result)}. Ask the person what to change before continuing.`
            : undefined
        await update(leader.id, loop.id, value => value.cancel_requested ? value : {
          ...value, final_checks: records, reason, question_id: undefined,
          state: reason ? 'needs_attention' : failed.length ? 'running' : 'awaiting_decision',
        })
      }
    } catch {
      if (!controller.signal.aborted && !lifetime.signal.aborted)
        await update(leader.id, loop.id, value => ({
          ...value,
          state: 'needs_attention',
          reason: 'Final checks could not start in the integration worktree.',
        }))
    } finally {
      try {
        if (checkAgent) {
          if (disposeCheck) await disposeCheck()
          else if (oldDirectory && (await exists(oldDirectory))) await ctx.symphonaiBoard.loops.directory().set(checkAgent, oldDirectory)
        }
      } finally {
        if (checkAgent) {
          checkAgents.delete(checkAgent.id)
          if (oldDirectory) ctx.symphonaiBoard.loops.workspaces.set(checkAgent.id, oldDirectory)
          else ctx.symphonaiBoard.loops.workspaces.delete(checkAgent.id)
        }
        checking.delete(key)
        checkControllers.delete(key)
        checkFinished.get(key)?.resolve()
        checkFinished.delete(key)
      }
    }
  }
  const advance = async (leader: Agent, id: string, completeCancellation = false): Promise<void> => {
    const key = `${leader.id}:${id}`
    const prior = active.get(key)
    if (prior) return prior
    const run = async () => {
      const snapshot = await store.read(leader.id)
      const loop = snapshot.loops?.find(loop => loop.id === id)
      if (!loop) return
      if (loop.cancel_requested) {
        if (!completeCancellation) return
        await update(leader.id, id, value => ({ ...value, state: 'cancelled', question_id: undefined }))
        announced.delete(key)
        notify(leader, `${id} stopped. Retained branch ${loop.branch} and its worktrees.`)
        return
      }
      if (lifetime.signal.aborted || ctx.symphonaiBoard.stops.isHeld(leader.id)) return
      const work = entries(snapshot, id)
      if (loop.state === 'awaiting_decision') {
        const failed = failedChecks(loop)
        if (!failed.length) {
          await finish(leader, loop, 'Keep')
          announced.delete(key)
          return
        }
        const cannotRun = failed.some(check => check.exit_code === null)
        const reason = cannotRun ? `Final checks could not run: ${failedCheckText(loop)}` : undefined
        await update(leader.id, id, value => ({ ...value, state: cannotRun ? 'needs_attention' : 'running', reason, question_id: undefined }))
        if (reason) announce(leader, loop, `${id} needs attention. ${reason}`)
        else announce(leader, loop, `${id} final checks failed: ${failedCheckText(loop)}. Send follow-up specs for the failing checks in this loop, using the listed spec ids as follows.`)
        return
      }
      if (loop.state === 'running' && missingFix(loop, work)) {
        announce(leader, loop, `${id} final checks failed: ${failedCheckText(loop)}. Send follow-up specs for the failing checks in this loop, using the listed spec ids as follows.`)
        return
      }
      if (loop.state !== 'needs_attention') return
      if (loop.question_id) await update(leader.id, id, value => ({ ...value, question_id: undefined }))
      const parent = work.find(entry => entry.spec_id === loop.conflict_spec)
      if (parent?.spec && loop.conflict_files?.length) {
        const resolving = work.filter(entry => entry.resolving)
        const queued = snapshot.queue?.filter(item => item.entry.loop_id === id && item.entry.resolving) ?? []
        if (queued.some(item => ['queued', 'held'].includes(item.state) && item.args.follows === parent.spec_id) ||
            resolving.some(entry => entry.follows === parent.spec_id && !entry.report && !entry.error && !entry.stop_reason)) return
        if (!resolving.length && !queued.length) {
          const tip = await git(loop.repo, 'rev-parse', loop.branch)
          const checks = checksFor(parent.spec)
          await ctx.symphonaiBoard.queue.enqueuePlan(
            leader,
            [{
              follows: parent.spec_id,
              goal: `Rebase your branch onto ${tip} and resolve the conflicts in ${loop.conflict_files.join(', ')}, keeping both changes’ intent.`,
              ...(checks.length ? { checks } : { no_checks: ('no_checks' in parent.spec && parent.spec.no_checks) || 'No checks in parent spec.' }),
              acceptance_criteria: parent.spec.acceptance_criteria,
            }],
            { loop_id: id, batch_id: loop.batch_id, original_batch: loop.original_batch, resolving: true },
          )
          return
        }
      }
      announce(leader, loop, `${id} needs attention. ${loop.reason ?? 'Review the retained work.'} Tell the person what happened in one or two lines.`)
    }
    const pending = run().catch(error => {
      if (!lifetime.signal.aborted) {
        const message = shorten(error instanceof Error ? error.message : String(error), 500)
        const text = `${id} could not continue. ${message} Tell the person what happened in one or two lines.`
        if (announced.get(key) !== text) {
          announced.set(key, text)
          notify(leader, text)
        }
      }
    }).finally(() => active.delete(key))
    active.set(key, pending)
    return pending
  }
  const done = (snapshot: BoardSnapshot, loop: Loop) => {
    if (snapshot.queue?.some(item => item.state === 'queued' && item.entry.loop_id === loop.id) || reviewPending(snapshot, loop.batch_id))
      return false
    const work = entries(snapshot, loop.id)
    if (!work.some(entry => entry.spec) || missingFix(loop, work)) return false
    if (
      snapshot.queue?.some(
        item =>
          item.entry.loop_id === loop.id &&
          item.state === 'blocked' &&
          !work.some(
            entry =>
              (entry.follows === item.work_id || (item.entry.draft_id && entry.draft_id === item.entry.draft_id)) &&
              entry.report?.outcome === 'completed' &&
              entry.integration === 'done',
          ),
      )
    )
      return false
    if (
      snapshot.agents.some(
        agent => agent.entries.some(entry => entry.loop_id === loop.id) && ctx.agents.get(agent.id as Agent['id'])?.status === 'running',
      )
    )
      return false
    return work
      .filter(entry => entry.spec)
      .every(
        entry =>
          work.some(next => next.follows === entry.spec_id) || (entry.report?.outcome === 'completed' && entry.integration === 'done'),
      )
  }
  const evaluate = async (root: string) => {
    const leader = ctx.agents.get(root as Agent['id'])
    if (!leader || ctx.symphonaiBoard.stops.isHeld(root) || ctx.symphonaiBoard.loops.recovery.isRecovering(root)) return
    const snapshot = await store.read(root)
    for (const loop of snapshot.loops ?? []) {
      if (loop.cancel_requested || !['running', 'awaiting_decision', 'needs_attention'].includes(loop.state)) continue
      if (loop.state === 'running' && done(snapshot, loop)) await finalChecks(leader, loop)
      await advance(leader, loop.id)
    }
  }
  ctx.effect(() => () => lifetime.abort())
  return {
    pauseChecks(root: string) {
      const pending: Promise<void>[] = []
      for (const [key, controller] of checkControllers)
        if (key.startsWith(root + ':')) {
          controller.abort()
          const done = checkFinished.get(key)
          if (done) pending.push(done.promise)
        }
      return Promise.all(pending)
    },
    isCheckingAgent: (id: string) => checkAgents.has(id),
    evaluate,
    ask: (leader: Agent, id: string) => advance(leader, id, true),
    finalChecks,
    finish,
    removeQueue,
    update,
    async dismiss(root: string, id: string) {
      const key = `${root}:${id}`
      checkControllers.get(key)?.abort()
      await active.get(key)
      await checkFinished.get(key)?.promise
    },
  }
}
export function registerLoopDecisions(ctx: Context) {
  ctx.tools.register(
    defineTool({
      name: 'discard_work',
      description: 'Remove a loop’s branch and worktrees. Call only when the person asks to discard that loop.',
      parameters: { loop_id: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const leader = exec.agent
        if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader')
          throw new Error('Only the Leader discards loop work.')
        const board = ctx.symphonaiBoard
        const selected = (await board.store.read(leader.id)).loops?.find(loop => loop.id === args.loop_id)
        if (!selected) throw new Error('Unknown loop id.')
        if (selected.merged) throw new Error('This work has already been merged.')
        if (selected.state === 'discarded') return { loopId: selected.id, state: 'discarded' }
        await board.loops.recovery.cancel(leader, selected.id)
        await board.loops.decisions.dismiss(leader.id, selected.id)
        const loop = (await board.store.read(leader.id)).loops!.find(value => value.id === selected.id)!
        if (loop.merged) throw new Error('This work has already been merged.')
        await board.loops.decisions.finish(leader, loop, 'Discard')
        return { loopId: loop.id, state: 'discarded' }
      },
    }),
  )
}

const gitMessage = (error: unknown) => {
  const failure = error as { stderr?: string; message?: string }
  return (failure.stderr || failure.message || String(error)).trim()
}
const ancestor = async (repo: string, from: string, to: string) => {
  try {
    await git(repo, 'merge-base', '--is-ancestor', from, to)
    return true
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false
    throw error
  }
}
function changedPaths(status: string): string[] {
  const records = status.split('\0'),
    paths: string[] = []
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (!record) continue
    paths.push(record.slice(3))
    if (/[RC]/u.test(record.slice(0, 2))) paths.push(records[++index])
  }
  return paths.filter(path => path && path !== '.symphonai' && !path.startsWith('.symphonai/'))
}

export function registerMergeWork(ctx: Context) {
  ctx.tools.register(
    defineTool({
      name: 'merge_work',
      description: "Merge a finished loop's branch into the person's current branch. Call it only when the person asks to merge.",
      parameters: { branch: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const leader = exec.agent
        if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') throw new Error('Only the Leader merges finished work.')
        return mergeWork(ctx, leader.id, args.branch, exec.signal)
      },
    }),
  )
}

export async function mergeWork(ctx: Context, session: string, branch: string, signal?: AbortSignal, loopId?: string) {
  const guidance =
    'Tell the person what is in the way and what they can do. Do not merge, rebase or resolve conflicts in their folder another way, and never choose whose changes to keep, unless they ask you to.'
  const refuse = (message: string) => new Error(message + ' ' + guidance)
  const gitFailure = (error: unknown) => refuse(`Not merged: ${gitMessage(error)}. Nothing changed.`)
  const board = ctx.symphonaiBoard,
    store = board.store
  const ready = () => {
    if (board.stops.isHeld(session) || signal?.aborted) throw new Error('Work is stopped. Resume work before merging.')
  }
  ready()
  const saved = await store.read(session)
  if (saved.stop?.active) throw new Error('Work is stopped. Resume work first.')
  const selected = saved.loops?.findLast(loop => loop.branch === branch && loop.state === 'kept' && (!loopId || loop.id === loopId))
  if (!selected) throw new Error("Only a finished loop's branch can be merged.")
  return board.stops.track(session, () =>
    serial(selected.repo, async () => {
      ready()
      const snapshot = await store.read(session)
      if (snapshot.stop?.active) throw new Error('Work is stopped. Resume work first.')
      const loop = snapshot.loops?.find(loop => loop.id === selected.id && loop.branch === branch && loop.state === 'kept')
      if (!loop) throw new Error("Only a finished loop's branch can be merged.")
      const repo = loop.repo,
        ref = `refs/heads/${loop.branch}`
      const run = (...args: string[]) => {
        ready()
        return git(repo, ...args)
      }
      const raw = (...args: string[]) => {
        ready()
        return gitOutput(repo, ...args)
      }
      if (loop.merged) {
        try {
          await run('show-ref', '--verify', '--quiet', ref)
        } catch (error) {
          if ((error as { code?: number }).code === 1) return `Already merged into ${loop.merged.into}; its branch was removed.`
          ready()
          throw gitFailure(error)
        }
      }
      const saveMerge = (into: string, commit: string) =>
        store.transact(session, current => ({
          data: {
            ...current,
            loops: current.loops?.map(value => (value.id === loop.id ? { ...value, merged: { into, commit, time: Date.now() } } : value)),
          },
          result: undefined,
        }))
      const removeBranch = async () => {
        try {
          await run('branch', '-d', '--', loop.branch)
        } catch (error) {
          return gitMessage(error)
        }
        await store.transact(session, current => ({
          data: {
            ...current,
            loops: current.loops?.map(value =>
              value.id === loop.id && value.merged ? { ...value, merged: { ...value.merged, branch_deleted: true } } : value,
            ),
          },
          result: undefined,
        }))
        return undefined
      }
      let current: string
      try {
        current = await run('symbolic-ref', '--short', 'HEAD')
      } catch {
        ready()
        throw refuse('Your folder is not on a branch. Switch to the branch you want the work in, then ask again.')
      }
      let alreadyMerged: boolean
      try {
        alreadyMerged = await ancestor(repo, ref, 'HEAD')
      } catch (error) {
        throw gitFailure(error)
      }
      if (alreadyMerged) {
        if (!loop.merged) await saveMerge(current, await run('rev-parse', 'HEAD'))
        const kept = await removeBranch()
        return kept
          ? `Already merged into ${current}. The branch was kept: ${kept}.`
          : `Already merged into ${current}; removed the branch.`
      }
      let tree: string
      try {
        tree = (await raw('merge-tree', '--write-tree', '--name-only', '-z', 'HEAD', ref)).split('\0')[0]
      } catch (error) {
        const failure = error as { code?: number; stdout?: string }
        const files = failure.stdout?.split('\0\0')[0].split('\0').slice(1).filter(Boolean) ?? []
        if (failure.code === 1 && files.length)
          throw refuse(
            `Not merged: ${files.join(', ')} conflict between ${current} and ${loop.branch}. Nothing changed. They can resolve it themselves and ask again, or ask you to merge it in their folder and say which version to keep.` +
              " If they say which version to keep, send an Implementer to merge the branch in the person's folder, keeping that version. Call merge_work again after the Implementer finishes." +
              ' If the person merged it themselves, call merge_work again to record the merge and remove the branch.',
          )
        throw gitFailure(error)
      }
      const changes = (
        await raw('diff', '--no-renames', '--name-only', '-z', 'HEAD', tree).catch(error => {
          ready()
          throw gitFailure(error)
        })
      )
        .split('\0')
        .filter(Boolean)
      const dirty = changedPaths(
        await raw('status', '--porcelain=v1', '-z', '--untracked-files=all').catch(error => {
          ready()
          throw gitFailure(error)
        }),
      )
      const overlap = dirty.filter(path =>
        changes.some(file => file === path || file.startsWith(path + '/') || path.startsWith(file + '/')),
      )
      if (overlap.length)
        throw refuse(
          `Not merged: your uncommitted changes touch ${[...new Set(overlap)].join(', ')}, which the merge would change. Commit or set them aside, then ask again. Nothing changed.`,
        )
      // Do not abort a merge the person already had in progress.
      let merging = false
      try {
        await run('rev-parse', '--quiet', '--verify', 'MERGE_HEAD')
        merging = true
      } catch {
        ready()
      }
      if (merging) throw refuse('Not merged: a merge is already in progress in your folder. Nothing changed.')
      const fastForward = await ancestor(repo, 'HEAD', ref).catch(error => {
        throw gitFailure(error)
      })
      const summary =
        snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === loop.plan_id)?.plan?.summary ?? loop.plan_id
      ready()
      try {
        if (fastForward) await git(repo, 'merge', '--ff-only', '--', ref)
        else await git(repo, 'merge', '--no-ff', '--no-edit', '-m', `Merge ${loop.branch}: ${summary}`, '--', ref)
      } catch (error) {
        let inProgress = false
        try {
          await git(repo, 'rev-parse', '--quiet', '--verify', 'MERGE_HEAD')
          inProgress = true
        } catch {
          /* A failed fast-forward has no merge to abort. */
        }
        if (inProgress) {
          try {
            await git(repo, 'merge', '--abort')
          } catch (abortError) {
            throw refuse(
              `Not merged: ${gitMessage(error)}. Git could not abort the merge: ${gitMessage(abortError)}. Check your folder before continuing.`,
            )
          }
        }
        throw gitFailure(error)
      }
      const commit = await git(repo, 'rev-parse', 'HEAD')
      try {
        await saveMerge(current, commit)
      } catch (error) {
        throw new Error(`Merged ${loop.branch} into ${current}, but the merge record could not be saved: ${gitMessage(error)}`)
      }
      const kept = await removeBranch(),
        result = `Merged ${loop.branch} into ${current} (${fastForward ? 'fast-forward' : `merge commit ${commit.slice(0, 7)}`})`
      return kept
        ? `${result}. The branch was kept: ${kept}. Your uncommitted changes are untouched.`
        : `${result} and removed the branch. Your uncommitted changes are untouched.`
    }),
  )
}
