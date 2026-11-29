import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkStore } from './store.js'
import { checksFor, type Loop } from './work.js'
import { exists, git, serial } from './git.js'
import type {} from './index.js'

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
  const discover = async (root: string, loops: Loop[]) => {
    const owned = new Set<string>()
    let files: string[] = []
    try {
      files = await readdir(store.directory)
    } catch {}
    for (const file of files.filter(file => /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}\.json$/.test(file))) {
      const snapshot = await store.read(file.slice(0, -5))
      for (const loop of snapshot.loops ?? [])
        if (!['kept', 'discarded', 'cancelled'].includes(loop.state)) owned.add(loop.integration_path)
      for (const agent of snapshot.agents)
        for (const entry of agent.entries) if (entry.worktree && !entry.worktree_removed) owned.add(entry.worktree)
    }
    for (const repo of new Set(loops.map(loop => loop.repo))) {
      let folders: string[] = []
      const base = join(repo, '.symphonai', 'worktrees')
      try {
        folders = await readdir(base)
      } catch {}
      const unknown = folders.map(folder => join(base, folder)).filter(path => !owned.has(path))
      await store.transact(root, current => ({
        data: { ...current, loops: current.loops?.map(loop => (loop.repo === repo ? { ...loop, unknown_worktrees: unknown } : loop)) },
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
        loops = initial.loops ?? []
      await discover(leader.id, loops)
      for (const loop of loops.filter(loop => ['running', 'checking', 'awaiting_decision', 'needs_attention'].includes(loop.state))) {
        if (loop.creation_pending || loop.initial_queued === false) {
          const plan = initial.agents.flatMap(owner => owner.entries).find(entry => entry.plan_id === loop.plan_id)
          if (plan) await ctx.symphonaiBoard.loops.start(leader, plan)
        }
        const decisions = ctx.symphonaiBoard.loops.decisions
        await decisions.update(leader.id, loop.id, value => ({ ...value, resumed: true, question_id: undefined }))
        if (loop.decision_pending && loop.decision) {
          await decisions.finish(leader, loop, loop.decision)
          continue
        }
        const continued: string[] = []
        if (loop.state === 'running') {
          for (const entry of initial.agents
            .flatMap(owner => owner.entries)
            .filter(entry => entry.loop_id === loop.id && entry.integrating))
            await ctx.symphonaiBoard.loops.complete(leader.id, entry.id)
          for (const owner of initial.agents) {
            const entry = owner.entries.at(-1)
            if (entry?.loop_id !== loop.id || !entry.spec) continue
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
              await decisions.update(leader.id, loop.id, value => ({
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
                await ctx.symphonaiBoard.loops.complete(leader.id, entry.id)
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
                { loop_id: loop.id, batch_id: loop.batch_id, original_batch: loop.original_batch, continuing: true, immediate: true },
              )
            }
            continued.push(entry.spec_id!)
          }
        }
        const current = (await store.read(leader.id)).loops!.find(value => value.id === loop.id)!
        if (current.state === 'checking') {
          await decisions.finalChecks(leader, current)
          void decisions.ask(leader, loop.id)
        } else if (['awaiting_decision', 'needs_attention'].includes(current.state)) void decisions.ask(leader, loop.id)
        const count =
          (await store.read(leader.id)).queue?.filter(item => item.state === 'queued' && item.entry.loop_id === loop.id).length ?? 0
        if (mode === 'restart')
          notify(
            leader,
            `${loop.id} resumed after restart: ${continued.length ? continued.join(', ') + ' continuing, ' : ''}${count} queued.`,
          )
      }
      // Standalone phase-04 specs also reserve an owner while their queue survives.
      for (const owner of initial.agents) {
        const entry = owner.entries.at(-1)
        if (!entry || ctx.agents.get(owner.id as Agent['id'])?.status === 'running') continue
        if (entry.spec && !entry.loop_id && !entry.report) {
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
        if (entry.review && entry.loop_id && entry.findings === undefined) {
          const loop = (await store.read(leader.id)).loops?.find(loop => loop.id === entry.loop_id)
          if (loop?.state !== 'running') continue
          await store.mutate(leader.id, agents => ({
            agents: agents.map(agent =>
              agent.id === owner.id
                ? { ...agent, entries: agent.entries.map(value => (value.id === entry.id ? { ...value, continuing: true } : value)) }
                : agent,
            ),
            result: undefined,
          }))
          const child = ctx.agents.get(owner.id as Agent['id'])
          if (child) await ctx.symphonaiBoard.loops.directory().set(child, loop.integration_path)
          await ctx.subagents.sendMessage(
            leader,
            owner.id as Agent['id'],
            [
              {
                type: 'text',
                text: `Continue ${entry.review_id}. The app restarted during your review; inspect the saved request and loop diff, finish the review and submit findings.`,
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
    ctx.symphonaiBoard.loops.schedule(leader.id)
  }
  const schedule = (leader: Agent) => {
    if (ctx.symphonaiBoard.stops.isHeld(leader.id)) return
    if (seen.has(leader.id) || pending.has(leader.id)) return
    recovering.add(leader.id)
    ctx.symphonaiBoard.queue.hold(leader.id)
    const promise = new Promise<void>(resolve => setTimeout(resolve, 0))
      .then(() => recover(leader))
      .finally(() => pending.delete(leader.id))
    pending.set(leader.id, promise)
    void promise.catch(() => {})
  }
  const cancel = async (leader: Agent, id: string) => {
    const loop = (await store.read(leader.id)).loops?.find(value => value.id === id)
    if (!loop) throw new Error('Unknown loop id.')
    if (['kept', 'discarded', 'cancelled'].includes(loop.state)) return
    const decisions = ctx.symphonaiBoard.loops.decisions
    await decisions.update(leader.id, id, value => ({ ...value, cancel_requested: true, state: 'awaiting_decision' }))
    await decisions.removeQueue(leader.id, id)
    await decisions.dismiss(leader.id, id)
    const snapshot = await store.read(leader.id),
      agents = snapshot.agents
        .filter(owner => owner.entries.at(-1)?.loop_id === id)
        .map(owner => ctx.agents.get(owner.id as Agent['id']))
        .filter((agent): agent is Agent => agent !== undefined && agent.status === 'running')
    for (const agent of agents) ctx.subagents.interrupt(agent.id, { kind: 'ancestor', agent: leader })
    // interrupt issues cancellation synchronously; wait for actual idle before deleting any tree.
    if (agents.some(agent => agent.status === 'running'))
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          dispose()
          reject(new Error('Loop cancellation requested; agents have not stopped yet. Retry cancel_loop after they settle.'))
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
      name: 'cancel_loop',
      description: 'Stop a loop and its queued work, then ask the person whether to keep what is done.',
      parameters: { loop_id: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (!exec.agent || ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'leader') throw new Error('Only the Leader cancels loops.')
        await ctx.symphonaiBoard.loops.recovery.cancel(exec.agent, args.loop_id)
        return {
          loopId: args.loop_id,
          state: (await ctx.symphonaiBoard.store.read(exec.agent.id)).loops?.find(loop => loop.id === args.loop_id)?.state ?? 'unavailable',
        }
      },
    }),
  )
}
