import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { runCheck, type CheckShell } from './check-runner.js'
import { phaseFinishNotice, phaseName, phaseTargetParameters, selectPhaseRun } from './roadmap.js'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkStore } from './store.js'
import { CHECK_TIMEOUT_MS, checksFor, type PhaseRun, type Entry, type BoardSnapshot } from './work.js'
import { git, gitOutput, serial, exists } from './git.js'
import { reviewPending, reviewRound } from './reviews.js'
import { shorten } from './limits.js'
import { completedCompaction } from './compaction.js'
import type {} from './index.js'
const failedChecks = (phaseRun: PhaseRun) => (phaseRun.final_checks ?? []).filter(check => !check.passed)
const failedCheckText = (phaseRun: PhaseRun) =>
  shorten(failedChecks(phaseRun).map(check => `${check.spec_id} · ${check.command}${check.output ? ` (${check.output.trim()})` : ''}`).join('; '), 1000)
const missingFix = (phaseRun: PhaseRun, work: Entry[]) => failedChecks(phaseRun).some(check => !work.some(entry => entry.spec && entry.follows === check.spec_id))

const checkGit = promisify(execFile)
export async function checkTree(workdir: string, signal: AbortSignal) {
  let scratch: string | undefined
  const git = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
    (await checkGit('git', args, { cwd, env, signal, timeout: 15000 })).stdout.replace(/\n$/u, '')
  try {
    const cwd_prefix = await git(workdir, ['rev-parse', '--show-prefix'])
    const root = await git(workdir, ['rev-parse', '--show-toplevel'])
    const index = await git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
    scratch = await mkdtemp(join(tmpdir(), 'symphonai-check-'))
    const GIT_INDEX_FILE = join(scratch, 'index')
    await copyFile(index, GIT_INDEX_FILE).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
    const env = { ...process.env, GIT_INDEX_FILE }
    await git(root, ['add', '-A'], env)
    const tree = await git(root, ['write-tree'], env)
    return { tree, cwd_prefix }
  } catch {
    return undefined
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}

export function createPhaseCheckAgent(ctx: Context, parentSession: Agent['id'], cwd: string, signal?: AbortSignal) {
  return ctx.agents.create({
    sessionId: `phaseRun-check-${randomUUID()}` as Agent['id'],
    meta: { cwd, agentPreset: 'implementer', parentSession, origin: 'subagent', delegationDepth: 1 },
    signal,
    setup: async scope => { await ctx.agentPresets.mount(scope, 'implementer') },
  })
}

function runPhaseCommand(ctx: Context, agent: Agent, command: string, workdir: string, cancellation: AbortSignal, timeoutMs: number) {
  const shell = ctx.get('shell') as CheckShell
  const environment = ctx.get('shellEnv') as { collect(exec: unknown): unknown }
  const policy = ctx.get('sandboxPolicy') as { resolve(request: { session: Agent['session'] }): unknown } | undefined
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([cancellation, deadline])
  return runCheck(shell, {
    command, workdir, timeoutMs, signal,
    dshEnv: environment.collect({ agent, signal, name: 'symphonai_final_check' }),
    ...(shell.sandboxMode === undefined ? {} : { sandboxPolicy: policy?.resolve({ session: agent.session }) }),
  }, 500).then(check => ({ ...check, timedOut: deadline.aborted || check.result?.timedOut === true }))
}

export async function runPhaseSetup(ctx: Context, agent: Agent, command: string, workdir: string, signal: AbortSignal) {
  try {
    const { result, output, timedOut } = await runPhaseCommand(ctx, agent, command, workdir, signal, 120000)
    if (result?.exitCode === 0 && !timedOut && !result.aborted) return undefined
    return output.trimEnd() || (timedOut ? 'Setup timed out.' : result?.aborted ? 'Setup was cancelled.' :
      result?.exitCode == null ? 'Setup could not execute.' : `Setup exited with code ${result.exitCode}.`)
  } catch {
    return 'Setup could not execute.'
  }
}

export function createDecisions(ctx: Context, store: WorkStore) {
  const checkAgents = new Set<string>(),
    checkFinished = new Map<string, { promise: Promise<void>; resolve: () => void }>()
  const checkControllers = new Map<string, AbortController>()
  const lifetime = new AbortController(),
    active = new Map<string, Promise<void>>(),
    checking = new Set<string>(),
    announced = new Map<string, string>()
  const update = async (root: string, id: string, change: (phaseRun: PhaseRun) => PhaseRun) =>
    store.transact(root, current => ({
      data: { ...current, phaseRuns: current.phaseRuns?.map(phaseRun => (phaseRun.id === id ? change(phaseRun) : phaseRun)) },
      result: undefined,
    }))
  const notify = (leader: Agent, text: string) =>
    leader.steer({
      id: randomUUID() as Parameters<Agent['steer']>[0]['id'],
      role: 'user',
      source: { kind: 'symphonai-queue' },
      content: [{ type: 'text', text }],
    })
  const announce = (leader: Agent, phaseRun: PhaseRun, text: string) => {
    const key = `${leader.id}:${phaseRun.id}`
    if (announced.get(key) === text) return
    announced.set(key, text)
    notify(leader, text)
  }
  const entries = (snapshot: BoardSnapshot, phaseRun: PhaseRun) =>
    snapshot.agents.flatMap(agent => agent.entries).filter(entry => entry.batch_id === phaseRun.batch_id)
  const waitingForReview = (snapshot: BoardSnapshot, phaseRun: PhaseRun) =>
    reviewPending(snapshot, phaseRun.batch_id, ctx.symphonaiBoard.roles.settings().reviewer.limit)
  const removeQueue = async (root: string, phaseRun: PhaseRun) =>
    store.transact(root, current => ({
      data: {
        ...current,
        queue: current.queue?.map(item =>
          item.entry.batch_id === phaseRun.batch_id && (item.state === 'queued' || item.state === 'held')
            ? { ...item, state: 'removed' as const, reason: 'Phase work stopped.' }
            : item,
        ),
      },
      result: undefined,
    }))
  const finish = async (leader: Agent, phaseRun: PhaseRun, decision: 'Keep' | 'Discard') => {
    await update(leader.id, phaseRun.id, value => ({ ...value, decision, decision_pending: true }))
    await removeQueue(leader.id, phaseRun)
    const snapshot = await store.read(leader.id),
      work = entries(snapshot, phaseRun)
    phaseRun = snapshot.phaseRuns?.find(value => value.id === phaseRun.id) ?? phaseRun
    let commits = 0
    try {
      commits = (await git(phaseRun.repo, 'log', `${phaseRun.base}..${phaseRun.branch}`, '--format=%s')).split('\n').filter(Boolean).length
    } catch {
      if (decision === 'Keep') throw new Error('The phase branch is missing; cannot keep it.')
    }
    await serial(phaseRun.repo, async () => {
      const paths = new Set([...work.flatMap(entry => (entry.worktree ? [entry.worktree] : [])), phaseRun.integration_path])
      for (const path of paths) if (await exists(path)) await git(phaseRun.repo, 'worktree', 'remove', '--force', path)
      const branches = new Set(work.flatMap(entry => (entry.work_branch ? [entry.work_branch] : [])))
      if (decision === 'Discard') branches.add(phaseRun.branch)
      for (const branch of branches) {
        let present = true
        try {
          await git(phaseRun.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + branch)
        } catch {
          present = false
        }
        if (present) await git(phaseRun.repo, 'branch', '-D', '--', branch)
      }
    })
    await update(leader.id, phaseRun.id, value => ({
      ...value,
      state: decision === 'Discard' ? 'discarded' : value.cancel_requested ? 'cancelled' : 'kept',
      decision,
      decision_pending: false,
      question_id: undefined,
      finished_at: Date.now(),
    }))
    await store.mutate(leader.id, agents => ({
      agents: agents.map(agent => ({
        ...agent,
        entries: agent.entries.map(entry => (entry.batch_id === phaseRun.batch_id && entry.worktree ? { ...entry, worktree_removed: true } : entry)),
      })),
      result: undefined,
    }))
    const name = await phaseName(phaseRun.phase, phaseRun.branch)
    if (decision === 'Keep' && !phaseRun.cancel_requested && (phaseRun.final_checks ?? []).every(check => check.passed)) {
      const phaseNotice = phaseRun.phase ? await phaseFinishNotice(ctx, leader.id, phaseRun.branch, phaseRun.phase).catch(() => '') : ''

      notify(
        leader,
        `${name} is ready to merge on branch ${phaseRun.branch}: ${commits} commits, final checks ${
          phaseRun.final_checks?.filter(check => check.passed).length ?? 0
        }/${phaseRun.final_checks?.length ?? 0} passed. The work is on that branch; the person's own branch is unchanged. Offer to merge it with merge_work when they ask.${phaseNotice}`,
      )
    } else {
      notify(
        leader,
        `${name} ${decision === 'Discard' ? 'discarded' : phaseRun.cancel_requested ? 'cancelled' : 'kept on ' + phaseRun.branch}: ${commits} commits, final checks ${phaseRun.final_checks?.filter(check => check.passed).length ?? 0}/${phaseRun.final_checks?.length ?? 0} passed.`,
      )
    }
  }
  const finalChecks = async (leader: Agent, phaseRun: PhaseRun) => {
    if (ctx.symphonaiBoard.stops.isHeld(leader.id)) {
      await update(leader.id, phaseRun.id, value => ({ ...value, state: 'paused', paused_from: 'checking' }))
      return
    }
    const key = `${leader.id}:${phaseRun.id}`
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
      await update(leader.id, phaseRun.id, value => ({ ...value, state: 'checking' }))
      const snapshot = await store.read(leader.id),
        plan = snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === phaseRun.plan_id)?.plan
      const work = entries(snapshot, phaseRun)
        .filter(entry => entry.spec)
        .sort((a, b) => {
          const order = (entry: Entry) =>
            entry.draft_id
              ? Number(entry.draft_id.split('.')[1])
              : (plan?.drafts.findIndex(draft => draft.sent_as === entry.spec_id?.split('F')[0]) ?? 999)
          return order(a) - order(b)
        })
      const owner = snapshot.agents.find(owner => owner.entries.some(entry => entry.batch_id === phaseRun.batch_id && entry.spec))
      checkAgent = owner ? ctx.agents.get(owner.id as Agent['id']) : undefined
      if (!checkAgent) {
        const handle = await createPhaseCheckAgent(ctx, leader.id, phaseRun.integration_path)
        checkAgent = handle.agent
        disposeCheck = handle.dispose
      }
      checkAgents.add(checkAgent.id)
      try {
        oldDirectory = await ctx.symphonaiBoard.phaseRuns.directory().ensure(checkAgent)
      } catch {
        /* The completed spec tree may already be retired. */
      }
      ctx.symphonaiBoard.phaseRuns.workspaces.set(checkAgent.id, phaseRun.integration_path)
      await ctx.symphonaiBoard.phaseRuns.directory().set(checkAgent, phaseRun.integration_path)
      const records: NonNullable<PhaseRun['final_checks']> = []
      const signal = AbortSignal.any([lifetime.signal, controller.signal])
      if (signal.aborted || ctx.symphonaiBoard.stops.isHeld(leader.id)) return
      const setupFailure = plan?.setup && await runPhaseSetup(ctx, checkAgent, plan.setup, phaseRun.integration_path, signal)
      if (signal.aborted) return
      const latest = new Map<string, string>()
      const reportTrees = new Map<string, Set<string>>()
      for (const entry of work) {
        for (const check of entry.check_results ?? []) {
          if (!check.passed || !check.tree || !check.tree_stable || check.cwd_prefix !== '') continue
          const trees = reportTrees.get(check.command) ?? new Set<string>()
          trees.add(check.tree)
          reportTrees.set(check.command, trees)
        }
      }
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
          const shared = records.find(record => record.command === command)
          if (shared) {
            records.push({ ...shared, spec_id })
            continue
          }
          if (setupFailure) {
            records.push({ spec_id, command, exit_code: null, passed: false, output: setupFailure })
            continue
          }
          const checkedTrees = reportTrees.get(command)
          if (checkedTrees) {
            const branchTree = await git(phaseRun.repo, 'rev-parse', `refs/heads/${phaseRun.branch}^{tree}`).catch(() => undefined)
            if (branchTree && checkedTrees.has(branchTree)) {
              const current = await checkTree(phaseRun.integration_path, signal)
              if (current?.tree === branchTree && current.cwd_prefix === '') {
                if (signal.aborted || ctx.symphonaiBoard.stops.isHeld(leader.id)) return
                records.push({ spec_id, command, exit_code: 0, passed: true, output: 'Reused the passed check from the report on this Git tree.' })
                continue
              }
            }
          }
          let output = '', exit_code: number | null = null
          try {
            const check = await runPhaseCommand(ctx, checkAgent, command, phaseRun.integration_path, signal, CHECK_TIMEOUT_MS)
            output = check.timedOut ? 'Final check reached its 10-minute limit.\n' + check.output.slice(-450) : check.output
            if (!check.result) throw new Error('Final check execution failed.')
            if (!check.timedOut && !check.result.aborted) exit_code = check.result.exitCode
          } catch {
            output = output || 'Final check could not execute.'
          }
          if (lifetime.signal.aborted || controller.signal.aborted) return
          records.push({ spec_id, command, exit_code, passed: exit_code === 0, output })
        }
      }
      if (!records.length && setupFailure && plan?.setup) {
        records.push({ spec_id: work[0]?.spec_id ?? phaseRun.plan_id, command: plan.setup, exit_code: null, passed: false, output: setupFailure })
      }
      if (!controller.signal.aborted && !ctx.symphonaiBoard.stops.isHeld(leader.id)) {
        const result = { ...phaseRun, final_checks: records }
        const failed = failedChecks(result)
        const reason = setupFailure
          ? `Setup failed before final checks: ${shorten(setupFailure, 500)}`
          : failed.some(check => check.exit_code === null)
          ? `Final checks could not run: ${failedCheckText(result)}`
          : failed.length && failedChecks(phaseRun).length
            ? `Final checks still fail after follow-up work: ${failedCheckText(result)}. Ask the person what to change before continuing.`
            : undefined
        await update(leader.id, phaseRun.id, value => value.cancel_requested ? value : {
          ...value, final_checks: records, reason, question_id: undefined,
          state: reason ? 'needs_attention' : failed.length ? 'running' : 'awaiting_decision',
        })
      }
    } catch {
      if (!controller.signal.aborted && !lifetime.signal.aborted)
        await update(leader.id, phaseRun.id, value => ({
          ...value,
          state: 'needs_attention',
          reason: 'Final checks could not start in the integration worktree.',
        }))
    } finally {
      try {
        if (checkAgent) {
          if (disposeCheck) await disposeCheck()
          else if (oldDirectory && (await exists(oldDirectory))) await ctx.symphonaiBoard.phaseRuns.directory().set(checkAgent, oldDirectory)
        }
      } finally {
        if (checkAgent) {
          checkAgents.delete(checkAgent.id)
          if (oldDirectory) ctx.symphonaiBoard.phaseRuns.workspaces.set(checkAgent.id, oldDirectory)
          else ctx.symphonaiBoard.phaseRuns.workspaces.delete(checkAgent.id)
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
    let name = 'Phase work'
    const run = async () => {
      const snapshot = await store.read(leader.id)
      const phaseRun = snapshot.phaseRuns?.find(phaseRun => phaseRun.id === id)
      if (!phaseRun) return
      name = await phaseName(phaseRun.phase, phaseRun.branch)
      if (phaseRun.cancel_requested) {
        if (!completeCancellation) return
        await update(leader.id, id, value => ({ ...value, state: 'cancelled', question_id: undefined, finished_at: Date.now() }))
        announced.delete(key)
        notify(leader, `${name} stopped. Retained branch ${phaseRun.branch} and its worktrees.`)
        return
      }
      if (lifetime.signal.aborted || ctx.symphonaiBoard.stops.isHeld(leader.id)) return
      const work = entries(snapshot, phaseRun)
      if (phaseRun.state === 'awaiting_decision') {
        const failed = failedChecks(phaseRun)
        if (!failed.length) {
          if (waitingForReview(snapshot, phaseRun) || !done(snapshot, phaseRun)) {
            await update(leader.id, id, value => ({ ...value, state: 'running', question_id: undefined }))
            ctx.symphonaiBoard.reviews.schedule(leader.id)
            return
          }
          await finish(leader, phaseRun, 'Keep')
          announced.delete(key)
          return
        }
        const cannotRun = failed.some(check => check.exit_code === null)
        const reason = cannotRun ? `Final checks could not run: ${failedCheckText(phaseRun)}` : undefined
        await update(leader.id, id, value => ({ ...value, state: cannotRun ? 'needs_attention' : 'running', reason, question_id: undefined }))
        if (reason) announce(leader, phaseRun, `${name} needs attention. ${reason}`)
        else announce(leader, phaseRun, `${name} final checks failed: ${failedCheckText(phaseRun)}. Send follow-up specs for the failing checks in this phase, using the listed spec ids as follows.`)
        return
      }
      if (phaseRun.state === 'running' && missingFix(phaseRun, work)) {
        announce(leader, phaseRun, `${name} final checks failed: ${failedCheckText(phaseRun)}. Send follow-up specs for the failing checks in this phase, using the listed spec ids as follows.`)
        return
      }
      if (phaseRun.state !== 'needs_attention') return
      if (phaseRun.question_id) await update(leader.id, id, value => ({ ...value, question_id: undefined }))
      const parent = work.find(entry => entry.spec_id === phaseRun.conflict_spec)
      if (parent?.spec && phaseRun.conflict_files?.length) {
        const resolving = work.filter(entry => entry.resolving)
        const queued = snapshot.queue?.filter(item => item.entry.batch_id === phaseRun.batch_id && item.entry.resolving) ?? []
        if (queued.some(item => ['queued', 'held'].includes(item.state) && item.args.follows === parent.spec_id) ||
            resolving.some(entry => entry.follows === parent.spec_id && !entry.report && !entry.error && !entry.stop_reason)) return
        if (!resolving.length && !queued.length) {
          const tip = await git(phaseRun.repo, 'rev-parse', phaseRun.branch)
          const checks = checksFor(parent.spec)
          await ctx.symphonaiBoard.queue.enqueuePlan(
            leader,
            [{
              follows: parent.spec_id,
              goal: `Rebase your branch onto ${tip} and resolve the conflicts in ${phaseRun.conflict_files.join(', ')}, keeping both changes’ intent.`,
              ...(checks.length ? { checks } : { no_checks: ('no_checks' in parent.spec && parent.spec.no_checks) || 'No checks in parent spec.' }),
              acceptance_criteria: parent.spec.acceptance_criteria,
            }],
            { batch_id: phaseRun.batch_id, original_batch: phaseRun.original_batch, resolving: true },
          )
          return
        }
      }
      announce(leader, phaseRun, `${name} needs attention. ${phaseRun.reason ?? 'Review the retained work.'} Tell the person what happened in one or two lines.`)
    }
    const pending = run().catch(error => {
      if (!lifetime.signal.aborted) {
        const message = shorten(error instanceof Error ? error.message : String(error), 500)
        const text = `${name} could not continue. ${message} Tell the person what happened in one or two lines.`
        if (announced.get(key) !== text) {
          announced.set(key, text)
          notify(leader, text)
        }
      }
    }).finally(() => active.delete(key))
    active.set(key, pending)
    return pending
  }
  const done = (snapshot: BoardSnapshot, phaseRun: PhaseRun) => {
    if (snapshot.queue?.some(item => item.state === 'queued' && item.entry.batch_id === phaseRun.batch_id))
      return false
    const work = entries(snapshot, phaseRun)
    if (!work.some(entry => entry.spec) || missingFix(phaseRun, work)) return false
    if (
      snapshot.queue?.some(
        item =>
          item.entry.batch_id === phaseRun.batch_id &&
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
        agent => agent.entries.some(entry => entry.batch_id === phaseRun.batch_id) && ctx.agents.get(agent.id as Agent['id'])?.status === 'running',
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
    if (!leader || ctx.symphonaiBoard.stops.isHeld(root) || ctx.symphonaiBoard.phaseRuns.recovery.isRecovering(root)) return
    const snapshot = await store.read(root)
    for (const phaseRun of snapshot.phaseRuns ?? []) {
      if (phaseRun.cancel_requested || !['running', 'awaiting_decision', 'needs_attention'].includes(phaseRun.state)) continue
      if (phaseRun.state === 'running') {
        const { last, mustFix } = reviewRound(entries(snapshot, phaseRun))
        const passed = phaseRun.final_checks !== undefined && !failedChecks(phaseRun).length
        if (passed && last?.review?.round === 1 && mustFix) {
          await update(root, phaseRun.id, value => ({ ...value, final_checks: undefined }))
          ctx.symphonaiBoard.reviews.schedule(root)
        } else if (done(snapshot, phaseRun) && ((!passed && !last) || !waitingForReview(snapshot, phaseRun))) {
          if (passed) await update(root, phaseRun.id, value => ({ ...value, state: 'awaiting_decision' }))
          else {
            await finalChecks(leader, phaseRun)
            ctx.symphonaiBoard.reviews.schedule(root)
          }
        }
      }
      await advance(leader, phaseRun.id)
    }
  }
  const pendingCompaction = new Set<string>()
  const compacting = new Set<string>()
  const scheduleCompaction = (root: string) => {
    if (!pendingCompaction.has(root) || compacting.has(root) || lifetime.signal.aborted) return
    const leader = ctx.agents.get(root as Agent['id'])
    if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') return
    pendingCompaction.delete(root)
    compacting.add(root)
    void (async () => {
      const { phaseRuns } = await store.read(root)
      const merged = phaseRuns?.flatMap(phase => phase.merged ? [phase.merged.time] : []) ?? []
      if (merged.length < 2) return
      await leader.whenIdle()
      if (lifetime.signal.aborted) return
      if (ctx.agents.get(leader.id) !== leader) {
        pendingCompaction.add(root)
        return
      }
      const since = leader.session.snapshotEvents().findLast(completedCompaction)?.time ?? -Infinity
      if (merged.filter(time => time > since).length < 2) return
      const compaction = ctx.agentPresets.serviceFor(leader, 'compaction' as keyof Context & string) as {
        compactNow(agent: Agent, signal: AbortSignal): Promise<unknown>
      } | undefined
      await compaction?.compactNow(leader, lifetime.signal)
    })().catch(() => {}).finally(() => {
      compacting.delete(root)
      scheduleCompaction(root)
    })
  }
  ctx.on('agent/created', ({ agent }) => {
    scheduleCompaction(agent.id)
    return undefined
  })
  ctx.effect(() => () => lifetime.abort())
  return {
    afterMerge(root: string) {
      pendingCompaction.add(root)
      scheduleCompaction(root)
    },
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
export function registerPhaseRunDecisions(ctx: Context) {
  ctx.tools.register(
    defineTool({
      name: 'discard_work',
      description: 'Remove the branch and worktrees of Phase N. For Other work, give its branch name. Call only when asked to discard the work.',
      parameters: phaseTargetParameters,
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const leader = exec.agent
        if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader')
          throw new Error('Only the Leader discards phase work.')
        const board = ctx.symphonaiBoard
        const { run: selected, name } = await selectPhaseRun(await board.store.read(leader.id), args)
        if (selected.merged) throw new Error('This work has already been merged.')
        if (selected.state === 'discarded') return { phase: name, state: 'discarded' }
        await board.phaseRuns.recovery.cancel(leader, selected.id)
        await board.phaseRuns.decisions.dismiss(leader.id, selected.id)
        const phaseRun = (await board.store.read(leader.id)).phaseRuns!.find(value => value.id === selected.id)!
        if (phaseRun.merged) throw new Error('This work has already been merged.')
        await board.phaseRuns.decisions.finish(leader, phaseRun, 'Discard')
        return { phase: name, state: 'discarded' }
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
      description: "Merge a finished Phase N into the person's current branch. For Other work, give its branch name. Call only when asked to merge.",
      parameters: phaseTargetParameters,
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const leader = exec.agent
        if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') throw new Error('Only the Leader merges finished work.')
        const { run: selected } = await selectPhaseRun(await ctx.symphonaiBoard.store.read(leader.id), args)
        return mergeWork(ctx, leader.id, selected.branch, exec.signal, selected.id)
      },
    }),
  )
}

export async function mergeWork(ctx: Context, session: string, branch: string, signal?: AbortSignal, phaseRunId?: string) {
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
  const selected = saved.phaseRuns?.findLast(phaseRun => phaseRun.branch === branch && phaseRun.state === 'kept' && (!phaseRunId || phaseRun.id === phaseRunId))
  if (!selected) throw new Error("Only a finished branch can be merged.")
  const name = await phaseName(selected.phase, selected.branch)
  return board.stops.track(session, () =>
    serial(selected.repo, async () => {
      ready()
      const snapshot = await store.read(session)
      if (snapshot.stop?.active) throw new Error('Work is stopped. Resume work first.')
      const phaseRun = snapshot.phaseRuns?.find(phaseRun => phaseRun.id === selected.id && phaseRun.branch === branch && phaseRun.state === 'kept')
      if (!phaseRun) throw new Error("Only a finished branch can be merged.")
      const repo = phaseRun.repo,
        ref = `refs/heads/${phaseRun.branch}`
      const run = (...args: string[]) => {
        ready()
        return git(repo, ...args)
      }
      const raw = (...args: string[]) => {
        ready()
        return gitOutput(repo, ...args)
      }
      if (phaseRun.merged) {
        try {
          await run('show-ref', '--verify', '--quiet', ref)
        } catch (error) {
          if ((error as { code?: number }).code === 1) return `${name} is already merged into ${phaseRun.merged.into}; its branch was removed.`
          ready()
          throw gitFailure(error)
        }
      }
      const saveMerge = async (into: string, commit: string) => {
        await store.transact(session, current => ({
          data: {
            ...current,
            phaseRuns: current.phaseRuns?.map(value => value.id === phaseRun.id
              ? { ...value, merged: { into, commit, time: value.merged?.time ?? Date.now() } } : value),
          },
          result: undefined,
        }))
        if (!phaseRun.merged) board.phaseRuns.decisions.afterMerge(session)
      }
      const removeBranch = async () => {
        try {
          await run('branch', '-d', '--', phaseRun.branch)
        } catch (error) {
          return gitMessage(error)
        }
        await store.transact(session, current => ({
          data: {
            ...current,
            phaseRuns: current.phaseRuns?.map(value =>
              value.id === phaseRun.id && value.merged ? { ...value, merged: { ...value.merged, branch_deleted: true } } : value,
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
        if (!phaseRun.merged) await saveMerge(current, await run('rev-parse', 'HEAD'))
        const kept = await removeBranch()
        return kept
          ? `${name} is already merged into ${current}. The branch was kept: ${kept}.`
          : `${name} is already merged into ${current}; removed the branch.`
      }
      let tree: string
      try {
        tree = (await raw('merge-tree', '--write-tree', '--name-only', '-z', 'HEAD', ref)).split('\0')[0]
      } catch (error) {
        const failure = error as { code?: number; stdout?: string }
        const files = failure.stdout?.split('\0\0')[0].split('\0').slice(1).filter(Boolean) ?? []
        if (failure.code === 1 && files.length)
          throw refuse(
            `Not merged: ${files.join(', ')} conflict between ${current} and ${phaseRun.branch}. Nothing changed. They can resolve it themselves and ask again, or ask you to merge it in their folder and say which version to keep.` +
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
        snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === phaseRun.plan_id)?.plan?.summary ?? phaseRun.plan_id
      ready()
      try {
        if (fastForward) await git(repo, 'merge', '--ff-only', '--', ref)
        else await git(repo, 'merge', '--no-ff', '--no-edit', '-m', `Merge ${phaseRun.branch}: ${summary}`, '--', ref)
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
        throw new Error(`Merged ${name} into ${current}, but the merge record could not be saved: ${gitMessage(error)}`)
      }
      const kept = await removeBranch(),
        result = `Merged ${name} into ${current} (${fastForward ? 'fast-forward' : `merge commit ${commit.slice(0, 7)}`})`
      return kept
        ? `${result}. The branch was kept: ${kept}. Your uncommitted changes are untouched.`
        : `${result} and removed the branch. Your uncommitted changes are untouched.`
    }),
  )
}
