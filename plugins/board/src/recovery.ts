import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkStore } from './store.js'
import { checksFor, isPhaseSpec, phaseRunFor, type PhaseRun } from './work.js'
import { exists, git, serial } from './git.js'
import type {} from './index.js'
import { phaseName, phaseTargetParameters, selectPhaseRun } from './roadmap.js'

/** Recovery runs after public agent publication, with queue admission held. */
export function createRecovery(ctx: Context, store: WorkStore) {
  const lifetime = new AbortController(),
    seen = new Set<string>(),
    recovering = new Set<string>(),
    pending = new Map<string, Promise<void>>()
  const notify = (leader: Agent, text: string) =>
    leader.steer({
      id: randomUUID() as Parameters<Agent['steer']>[0]['id'],
      role: 'user',
      source: { kind: 'symphonai-queue' },
      content: [{ type: 'text', text }],
    })
  const discover = async (root: string, phaseRuns: PhaseRun[]) => {
    const owned = new Set<string>()
    let files: string[] = []
    try {
      files = await readdir(store.directory)
    } catch {}
    for (const file of files.filter(file => /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}\.json$/.test(file))) {
      const snapshot = await store.read(file.slice(0, -5))
      for (const phaseRun of snapshot.phaseRuns ?? [])
        if (!['kept', 'discarded', 'cancelled'].includes(phaseRun.state)) owned.add(phaseRun.integration_path)
      for (const agent of snapshot.agents)
        for (const entry of agent.entries) if (entry.worktree && !entry.worktree_removed) owned.add(entry.worktree)
    }
    for (const repo of new Set(phaseRuns.map(phaseRun => phaseRun.repo))) {
      let folders: string[] = []
      const base = join(repo, '.symphonai', 'worktrees')
      try {
        folders = await readdir(base)
      } catch {}
      const unknown = folders.map(folder => join(base, folder)).filter(path => !owned.has(path))
      await store.transact(root, current => ({
        data: { ...current, phaseRuns: current.phaseRuns?.map(phaseRun => (phaseRun.repo === repo ? { ...phaseRun, unknown_worktrees: unknown } : phaseRun)) },
        result: undefined,
      }))
      await serial(repo, async () => {
        const paths = (await git(repo, 'worktree', 'list', '--porcelain'))
          .split('\n')
          .filter(line => line.startsWith('worktree '))
          .map(line => line.slice(9))
        if ((await Promise.all(paths.map(exists))).some(present => !present)) await git(repo, 'worktree', 'prune', '--expire', 'now')
      })
    }
  }
  const recover = async (leader: Agent, mode: 'restart' | 'stop' = 'restart') => {
    if (ctx.symphonaiBoard.stops.isHeld(leader.id)) return
    if (seen.has(leader.id)) return
    seen.add(leader.id)
    recovering.add(leader.id)
    ctx.symphonaiBoard.queue.hold(leader.id)
    try {
      const initial = await store.read(leader.id),
        phaseRuns = initial.phaseRuns ?? []
      await discover(leader.id, phaseRuns)
      for (const phaseRun of phaseRuns.filter(phaseRun => ['running', 'checking', 'awaiting_decision', 'needs_attention'].includes(phaseRun.state))) {
        if (phaseRun.creation_pending || phaseRun.initial_queued === false) {
          const plan = initial.agents.flatMap(owner => owner.entries).find(entry => entry.plan_id === phaseRun.plan_id)
          if (plan) await ctx.symphonaiBoard.phaseRuns.start(leader, plan)
        }
        const decisions = ctx.symphonaiBoard.phaseRuns.decisions
        await decisions.update(leader.id, phaseRun.id, value => ({ ...value, resumed: true, question_id: undefined }))
        if (phaseRun.decision_pending && phaseRun.decision) {
          await decisions.finish(leader, phaseRun, phaseRun.decision)
          continue
        }
        const continued: string[] = []
        if (phaseRun.state === 'running') {
          for (const entry of initial.agents
            .flatMap(owner => owner.entries)
            .filter(entry => entry.batch_id === phaseRun.batch_id && entry.integrating))
            await ctx.symphonaiBoard.phaseRuns.complete(leader.id, entry.id)
          for (const owner of initial.agents) {
            const entry = owner.entries.at(-1)
            if (entry?.batch_id !== phaseRun.batch_id || !entry.spec) continue
            if (entry.worktree && !entry.worktree_removed && !(await exists(entry.worktree))) {
              await store.mutate(leader.id, agents => ({
                agents: agents.map(agent =>
                  agent.id === owner.id
                    ? {
                        ...agent,
                        entries: agent.entries.map(value =>
                          value.id === entry.id ? { ...value, error: 'worktree missing after restart', stop_reason: 'failed' } : value,
                        ),
                      }
                    : agent,
                ),
                result: undefined,
              }))
              await decisions.update(leader.id, phaseRun.id, value => ({
                ...value,
                state: 'needs_attention',
                reason: 'worktree missing after restart',
                conflict_spec: entry.spec_id,
                conflict_files: [],
              }))
              continue
            }
            if (entry.report) {
              if (entry.report.outcome === 'completed' && entry.integration !== 'done')
                await ctx.symphonaiBoard.phaseRuns.complete(leader.id, entry.id)
              continue
            }
            if (ctx.agents.get(owner.id as Agent['id'])?.status === 'running') continue
            const queued = (await store.read(leader.id)).queue?.some(
              item => item.state === 'queued' && item.args.follows === entry.spec_id && item.entry.continuing,
            )
            if (!queued) {
              const checks = checksFor(entry.spec)
              await ctx.symphonaiBoard.queue.enqueuePlan(
                leader,
                [
                  {
                    follows: entry.spec_id,
                    goal: `Continue ${entry.spec_id}. The app restarted during your work; check what is already done in this directory, finish the spec and report.`,
                    acceptance_criteria: entry.spec.acceptance_criteria,
                    ...(checks.length
                      ? { checks }
                      : { no_checks: 'no_checks' in entry.spec ? entry.spec.no_checks : 'No checks in parent spec.' }),
                  },
                ],
                { batch_id: phaseRun.batch_id, original_batch: phaseRun.original_batch, continuing: true, immediate: true },
              )
            }
            continued.push(entry.spec_id!)
          }
        }
        const current = (await store.read(leader.id)).phaseRuns!.find(value => value.id === phaseRun.id)!
        if (current.state === 'checking') {
          await decisions.finalChecks(leader, current)
          void decisions.ask(leader, phaseRun.id)
        } else if (['awaiting_decision', 'needs_attention'].includes(current.state)) void decisions.ask(leader, phaseRun.id)
        const count =
          (await store.read(leader.id)).queue?.filter(item => item.state === 'queued' && item.entry.batch_id === phaseRun.batch_id).length ?? 0
        if (mode === 'restart')
          notify(
            leader,
            `${await phaseName(phaseRun.phase, phaseRun.branch)} resumed after restart: ${continued.length ? continued.join(', ') + ' continuing, ' : ''}${count} queued.`,
          )
      }
      // Standalone phase-04 specs also reserve an owner while their queue survives.
      for (const owner of initial.agents) {
        const entry = owner.entries.at(-1)
        if (!entry || ctx.agents.get(owner.id as Agent['id'])?.status === 'running') continue
        if (entry.spec && !isPhaseSpec(entry) && !entry.report) {
          if (
            (await store.read(leader.id)).queue?.some(
              item => item.state === 'queued' && item.args.follows === entry.spec_id && item.entry.continuing,
            )
          )
            continue
          const checks = checksFor(entry.spec),
            batch = entry.batch_id ?? `initial:${leader.id}`
          await ctx.symphonaiBoard.queue.enqueuePlan(
            leader,
            [
              {
                follows: entry.spec_id,
                goal: `Continue ${entry.spec_id}. The app restarted during your work; check what is already done in this directory, finish the spec and report.`,
                acceptance_criteria: entry.spec.acceptance_criteria,
                ...(checks.length
                  ? { checks }
                  : { no_checks: 'no_checks' in entry.spec ? entry.spec.no_checks : 'No checks in parent spec.' }),
              },
            ],
            { batch_id: batch, original_batch: entry.request_source ?? batch, continuing: true, immediate: true },
          )
        }
        if (entry.review && isPhaseSpec(entry) && entry.findings === undefined) {
          const phaseRun = phaseRunFor(await store.read(leader.id), entry)
          if (phaseRun?.state !== 'running') continue
          await store.mutate(leader.id, agents => ({
            agents: agents.map(agent =>
              agent.id === owner.id
                ? { ...agent, entries: agent.entries.map(value => (value.id === entry.id ? { ...value, continuing: true } : value)) }
                : agent,
            ),
            result: undefined,
          }))
          const child = ctx.agents.get(owner.id as Agent['id'])
          if (child) await ctx.symphonaiBoard.phaseRuns.directory().set(child, phaseRun.integration_path)
          await ctx.subagents.sendMessage(
            leader,
            owner.id as Agent['id'],
            [
              {
                type: 'text',
                text: `Continue ${entry.review_id}. The app restarted during your review; inspect the saved request and phase diff, finish the review and submit findings.`,
              },
            ],
            { signal: lifetime.signal },
          )
        }
      }
    } catch {
      seen.delete(leader.id)
      ctx.logger.warn('Conversation recovery could not complete; queue remains held for a retry.')
      throw new Error('Conversation recovery could not complete.')
    } finally {
      recovering.delete(leader.id)
    }
    ctx.symphonaiBoard.queue.release(leader.id)
    ctx.symphonaiBoard.reviews.schedule(leader.id)
    ctx.symphonaiBoard.phaseRuns.schedule(leader.id)
  }
  const schedule = (leader: Agent) => {
    if (ctx.symphonaiBoard.stops.isHeld(leader.id)) return
    if (seen.has(leader.id) || pending.has(leader.id)) return
    recovering.add(leader.id)
    ctx.symphonaiBoard.queue.hold(leader.id)
    const promise = new Promise<void>(resolve => setTimeout(resolve, 0))
      .then(() => recover(leader))
      .finally(() => {
        pending.delete(leader.id)
        ctx.emit('symphonai/work-settled', leader.id)
      })
    pending.set(leader.id, promise)
    void promise.catch(() => {})
  }
  const cancel = async (leader: Agent, id: string) => {
    const phaseRun = (await store.read(leader.id)).phaseRuns?.find(value => value.id === id)
    if (!phaseRun) throw new Error('Phase work is unavailable.')
    if (['kept', 'discarded', 'cancelled'].includes(phaseRun.state)) return
    const decisions = ctx.symphonaiBoard.phaseRuns.decisions
    await decisions.update(leader.id, id, value => ({ ...value, cancel_requested: true, state: 'awaiting_decision' }))
    await decisions.removeQueue(leader.id, phaseRun)
    await decisions.dismiss(leader.id, id)
    const snapshot = await store.read(leader.id),
      agents = snapshot.agents
        .filter(owner => owner.entries.at(-1)?.batch_id === phaseRun.batch_id)
        .map(owner => ctx.agents.get(owner.id as Agent['id']))
        .filter((agent): agent is Agent => agent !== undefined && agent.status === 'running')
    for (const agent of agents) ctx.subagents.interrupt(agent.id, { kind: 'ancestor', agent: leader })
    // interrupt issues cancellation synchronously; wait for actual idle before deleting any tree.
    if (agents.some(agent => agent.status === 'running'))
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          dispose()
          reject(new Error('Cancellation requested; agents have not stopped yet. Retry cancel_phase after they settle.'))
        }, 30000)
        const dispose = ctx.on('agent/status', () => {
          if (agents.every(agent => agent.status !== 'running')) {
            clearTimeout(timer)
            dispose()
            resolve()
          }
        })
        if (agents.every(agent => agent.status !== 'running')) {
          clearTimeout(timer)
          dispose()
          resolve()
        }
      })
    await decisions.ask(leader, id)
  }
  ctx.on('agent/created', ({ agent }) => {
    if (ctx.agentPresets.composedPreset(agent.ctx) === 'leader') schedule(agent)
    return undefined
  })
  ctx.effect(() => () => lifetime.abort())
  return {
    schedule,
    recover,
    async resume(leader: Agent) {
      seen.delete(leader.id)
      await recover(leader, 'stop')
    },
    cancel,
    isRecovering: (root: string) => recovering.has(root),
    settled: (root: string) => pending.get(root) ?? Promise.resolve(),
  }
}
export function registerCancellation(ctx: Context) {
  ctx.tools.register(
    defineTool({
      name: 'cancel_phase',
      description: 'Stop Phase N and its queued work, then ask whether to keep what is done. For Other work, give its branch name.',
      parameters: phaseTargetParameters,
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (!exec.agent || ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'leader') throw new Error('Only the Leader cancels phase work.')
        const board = ctx.symphonaiBoard
        const { run: selected, name } = await selectPhaseRun(await board.store.read(exec.agent.id), args)
        await board.phaseRuns.recovery.cancel(exec.agent, selected.id)
        return {
          phase: name,
          state: (await board.store.read(exec.agent.id)).phaseRuns?.find(run => run.id === selected.id)?.state ?? 'unavailable',
        }
      },
    }),
  )
}
