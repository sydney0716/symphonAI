import { runCheck, type CheckShell } from './check-runner.js'
import { phaseFinishNotice } from './roadmap.js'
import { askWithPanel } from './decide.js'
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
interface Questions {
  ask(request: {
    agent: Agent
    signal: AbortSignal
    questions: { id: string; question: string; detail: string; options: { label: string; description?: string }[] }[]
  }): Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>
}
// Keep Markdown blocks intact; the cap removes whole items, never slices the document.
const markdownText = (value: string) =>
  value
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[\\`*_[\]<>]/gu, '\\$&')
const codeSpan = (value: string) => {
  const text = shorten(value, 100),
    fence = '`'.repeat(1 + Math.max(0, ...[...text.matchAll(/`+/gu)].map(match => match[0].length)))
  return `${fence} ${text} ${fence}`
}
function decisionDetail(loop: Loop, summary: string, commits: string[], files: string[], attention: boolean): string {
  const checks = loop.final_checks ?? [],
    failed = checks.filter(check => !check.passed)
  const shownCommits = commits.slice(0, 10),
    shownFiles = files.slice(0, 10),
    shownFailed = failed.map(check => `- ✗ ${codeSpan(check.command)}`)
  const commitBlock = () =>
    commits.length
      ? `**Commits**\n${shownCommits
          .map(subject => `- ${markdownText(subject)}`)
          .concat(commits.length > shownCommits.length ? [`- and ${commits.length - shownCommits.length} more`] : [])
          .join('\n')}`
      : ''
  const fileBlock = () =>
    files.length
      ? `**Files:** ${shownFiles.concat(files.length > shownFiles.length ? [`and ${files.length - shownFiles.length} more`] : []).join(', ')}`
      : ''
  const checkBlock = () =>
    checks.length
      ? `**Final checks:** ${checks.filter(check => check.passed).length} of ${checks.length} passed.${shownFailed.length || failed.length > shownFailed.length
          ? '\n' + shownFailed.concat(failed.length > shownFailed.length
            ? [`- and ${failed.length - shownFailed.length} more failed checks`]
            : []).join('\n')
          : ''}`
      : 'No final checks ran.'
  const render = () =>
    [
      attention ? markdownText(shorten(loop.reason ?? 'Loop needs attention.', 500)) : `**${markdownText(shorten(summary, 180))}**`,
      commitBlock(),
      fileBlock(),
      ...(attention
        ? []
        : [checkBlock(), `Branched from ${markdownText(loop.base.slice(0, 7))}. Your own branch and uncommitted changes are untouched.`]),
    ]
      .filter(Boolean)
      .join('\n\n')
  let detail = render()
  while (detail.length > 1500) {
    const groups = [
      { items: shownCommits, size: commitBlock().length },
      { items: shownFiles, size: fileBlock().length },
      ...(attention ? [] : [{ items: shownFailed, size: checkBlock().length }]),
    ]
    const largest = groups.filter(group => group.items.length).sort((a, b) => b.size - a.size)[0]
    if (!largest) break
    largest.items.pop()
    detail = render()
  }
  return detail
}
export function createDecisions(ctx: Context, store: WorkStore) {
  const checkAgents = new Set<string>(),
    checkFinished = new Map<string, { promise: Promise<void>; resolve: () => void }>()
  const questionControllers = new Map<string, AbortController>(),
    checkControllers = new Map<string, AbortController>()
  const lifetime = new AbortController(),
    active = new Map<string, Promise<void>>(),
    checking = new Set<string>(),
    asked = new Set<string>()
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
        if (present) await git(loop.repo, 'branch', '-D', branch)
      }
    })
    await update(leader.id, loop.id, value => ({
      ...value,
      state: value.cancel_requested ? 'cancelled' : decision === 'Keep' ? 'kept' : 'discarded',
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
        `${loop.id} finished on ${loop.branch}: ${commits} commits, final checks ${
          loop.final_checks?.filter(check => check.passed).length ?? 0
        }/${loop.final_checks?.length ?? 0} passed. The work is on that branch; the person's own branch is unchanged. Offer to merge it with merge_work when they ask.${phaseNotice}`,
      )
    } else {
      notify(
        leader,
        `${loop.id} ${loop.cancel_requested ? 'cancelled, ' : ''}${decision === 'Keep' ? 'kept on ' + loop.branch : 'discarded'}: ${commits} commits, final checks ${loop.final_checks?.filter(check => check.passed).length ?? 0}/${loop.final_checks?.length ?? 0} passed.`,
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
      await update(leader.id, loop.id, value => ({ ...value, state: 'checking', final_checks: [] }))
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
      for (const entry of work)
        for (const command of checksFor(entry.spec!)) {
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
            exit_code = check.result.exitCode
            passed = exit_code === 0 && !check.result.timedOut && !check.result.aborted
          } catch {
            output = output || 'Final check could not execute.'
          }
          if (lifetime.signal.aborted || controller.signal.aborted) return
          records.push({ spec_id: entry.spec_id!, command, exit_code, passed, output })
          await update(leader.id, loop.id, value => ({ ...value, final_checks: [...records] }))
        }
      if (!controller.signal.aborted && !ctx.symphonaiBoard.stops.isHeld(leader.id))
        await update(leader.id, loop.id, value => ({ ...value, state: 'awaiting_decision' }))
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
  const ask = async (leader: Agent, id: string): Promise<void> => {
    const key = `${leader.id}:${id}`,
      prior = active.get(key)
    if (prior) return prior
    asked.add(key)
    const run = async () => {
      const snapshot = await store.read(leader.id),
        loop = snapshot.loops?.find(loop => loop.id === id)
      if (!loop || !['awaiting_decision', 'needs_attention'].includes(loop.state)) return
      // Recovery and normal completion both enter here. Cancelled work always asks.
      if (loop.state === 'awaiting_decision' && !loop.cancel_requested && (loop.final_checks ?? []).every(check => check.passed)) {
        if (!ctx.symphonaiBoard.stops.isHeld(leader.id)) await finish(leader, loop, 'Keep')
        return
      }
      const attention = loop.state === 'needs_attention',
        questions = ctx.get('userQuestions') as Questions | undefined
      if (!questions) return
      const controller = new AbortController()
      questionControllers.set(key, controller)
      const questionId = randomUUID()
      await update(leader.id, id, value => ({ ...value, question_id: questionId }))
      try {
        const summary =
          snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === loop.plan_id)?.plan?.summary ?? loop.plan_id
        const range = `${loop.base}..${loop.branch}`
        const commits = (await git(loop.repo, 'log', range, '--reverse', '--format=%s')).split('\n').filter(Boolean)
        const added = new Set(
          (await git(loop.repo, 'diff', '--no-renames', '--diff-filter=A', '--name-only', '-z', range)).split('\0').filter(Boolean),
        )
        const files = (await git(loop.repo, 'diff', '--no-renames', '--numstat', '-z', range))
          .split('\0')
          .filter(Boolean)
          .map(record => {
            const [plus, minus, ...path] = record.split('\t'),
              name = path.join('\t')
            const lines = [...(Number(plus) ? [`+${plus}`] : []), ...(Number(minus) ? [`−${minus}`] : [])].join(' ')
            const counts =
              plus === '-' || minus === '-' ? 'binary' : [...(added.has(name) ? ['new'] : []), lines].filter(Boolean).join(', ')
            return `${markdownText(name)} (${counts})`
          })
        const detail = decisionDetail(loop, summary, commits, files, attention)
        const question = {
          id: questionId,
          question: attention ? `The work on branch ${loop.branch} needs attention. What next?` : `Keep the work on branch ${loop.branch}?`,
          detail,
          options: attention
            ? [{ label: 'Resolve' }, { label: 'Keep what is done' }, { label: 'Discard' }]
            : [
                { label: 'Keep', description: 'The branch stays for you to merge or open a pull request. Worktrees are removed.' },
                { label: 'Discard', description: 'Delete the branch and all its worktrees.' },
              ],
        }
        const result = await askWithPanel(leader.id, id, question, false, AbortSignal.any([lifetime.signal, controller.signal]), signal =>
          questions.ask({ agent: leader, signal, questions: [question] }),
        )
        if (controller.signal.aborted || lifetime.signal.aborted) return
        const answer = result.answers[0]
        if (result.answers.length !== 1 || answer?.id !== questionId || answer.custom !== undefined || answer.selected.length !== 1) return
        const choice = answer.selected[0]
        if (choice === 'Discard' || (!attention && choice === 'Keep')) await finish(leader, loop, choice as 'Keep' | 'Discard')
        else if (attention && choice === 'Keep what is done') {
          await removeQueue(leader.id, id)
          await finalChecks(leader, loop)
          return 'again'
        } else if (attention && choice === 'Resolve') {
          const parent = entries(snapshot, id).findLast(entry => entry.spec_id === loop.conflict_spec)
          if (!parent?.spec) {
            notify(leader, `${id} cannot resolve automatically: no conflicting spec is available.`)
            return
          }
          const tip = await git(loop.repo, 'rev-parse', loop.branch)
          await ctx.symphonaiBoard.queue.enqueuePlan(
            leader,
            [
              {
                follows: parent.spec_id,
                goal: `Rebase your branch onto ${tip} and resolve the conflicts in ${loop.conflict_files?.join(', ') ?? 'the worktree'}, keeping both changes’ intent.`,
                checks: checksFor(parent.spec),
                ...(checksFor(parent.spec).length
                  ? {}
                  : { checks: undefined, no_checks: 'no_checks' in parent.spec ? parent.spec.no_checks : 'No checks in parent spec.' }),
                acceptance_criteria: parent.spec.acceptance_criteria,
              },
            ],
            { loop_id: id, batch_id: loop.batch_id, original_batch: loop.original_batch, resolving: true },
          )
        }
      } catch {
        if (!lifetime.signal.aborted) ctx.logger.warn('Loop question remains unanswered.')
      } finally {
        questionControllers.delete(key)
        await update(leader.id, id, value => ({ ...value, question_id: undefined }))
      }
    }
    const pending = run()
      .then(value => {
        if (value === 'again')
          setTimeout(() => {
            void ask(leader, id)
          }, 0)
      })
      .finally(() => active.delete(key))
    active.set(key, pending)
    return pending
  }
  const done = (snapshot: BoardSnapshot, loop: Loop) => {
    if (snapshot.queue?.some(item => item.state === 'queued' && item.entry.loop_id === loop.id) || reviewPending(snapshot, loop.batch_id))
      return false
    const work = entries(snapshot, loop.id)
    if (!work.some(entry => entry.spec)) return false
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
    for (const loop of (await store.read(root)).loops ?? []) {
      if (loop.state === 'needs_attention') {
        if (!active.has(`${root}:${loop.id}`) && !asked.has(`${root}:${loop.id}`)) void ask(leader, loop.id)
        continue
      }
      if (loop.state === 'running') asked.delete(`${root}:${loop.id}`)
      if (loop.state === 'running' && done(await store.read(root), loop)) {
        await finalChecks(leader, loop)
        void ask(leader, loop.id)
      }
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
    ask,
    finalChecks,
    finish,
    removeQueue,
    update,
    async dismiss(root: string, id: string) {
      const key = `${root}:${id}`
      questionControllers.get(key)?.abort()
      checkControllers.get(key)?.abort()
      await active.get(key)
      await checkFinished.get(key)?.promise
    },
  }
}
export function registerLoopDecisions(ctx: Context) {
  ctx.tools.register(
    defineTool({
      name: 'loop_decision',
      description: 'Ask the person the open question for a loop again. This tool never decides.',
      parameters: { loop_id: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (!exec.agent || ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'leader')
          throw new Error('Only the Leader asks loop decisions.')
        const loop = (await ctx.symphonaiBoard.store.read(exec.agent.id)).loops?.find(loop => loop.id === args.loop_id)
        if (!loop) throw new Error('Unknown loop id.')
        await ctx.symphonaiBoard.loops.decisions.ask(exec.agent, loop.id)
        return {
          loopId: loop.id,
          state: (await ctx.symphonaiBoard.store.read(exec.agent.id)).loops?.find(value => value.id === loop.id)?.state ?? loop.state,
        }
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
