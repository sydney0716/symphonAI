import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { WorkStore } from './store.js'
import { isPhaseSpec, phaseRunFor, type QueueItem } from './work.js'
import type {} from './index.js'

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    'symphonai-queue': { kind: 'symphonai-queue' }
  }
}
export function createQueue(ctx: Context, store: WorkStore) {
  const forced = new Map<
      string,
      {
        batch_id: string
        original_batch: string
        resolving?: boolean
        continuing?: boolean
        immediate?: boolean
        stopSensitive?: boolean
      }
    >(),
    paused = new Set<string>(),
    held = new Set<string>()
  const calls = new Map<string, QueueItem>(),
    timers = new Map<string, ReturnType<typeof setTimeout>>(),
    draining = new Set<string>(),
    dirty = new Set<string>(),
    lifetime = new AbortController()
  const notify = (leader: Agent, text: string) =>
    leader.steer({
      id: randomUUID() as Parameters<Agent['steer']>[0]['id'],
      role: 'user',
      source: { kind: 'symphonai-queue' },
      content: [{ type: 'text', text }],
    })
  const schedule = (root: string, external = false) => {
    if (lifetime.signal.aborted || paused.has(root) || held.has(root) || ctx.symphonaiBoard.stops.isHeld(root)) return
    if (draining.has(root)) {
      if (external) dirty.add(root)
      return
    }
    if (timers.has(root)) return
    timers.set(
      root,
      setTimeout(() => {
        timers.delete(root)
        draining.add(root)
        void drain(root)
          .catch(() => ctx.logger.warn('Queue delivery could not complete.'))
          .finally(() => {
            draining.delete(root)
            if (dirty.delete(root)) schedule(root)
            ctx.emit('symphonai/work-settled', root)
          })
      }, 0),
    )
  }
  const drain = async (root: string) => {
    if (ctx.symphonaiBoard.stops.isHeld(root)) return
    const leader = ctx.agents.get(root as Agent['id'])
    if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') return
    const snapshot = await store.read(root)
    for (const item of (snapshot.queue ?? []).filter(item => item.state === 'queued').sort((a, b) => a.queued_at - b.queued_at)) {
      if (lifetime.signal.aborted || held.has(root) || ctx.symphonaiBoard.stops.isHeld(root)) return
      const phaseRun = phaseRunFor(await store.read(root), item.entry)
      if (isPhaseSpec(item.entry)) {
        if (phaseRun?.state !== 'running' && !(phaseRun?.state === 'needs_attention' && item.entry.resolving)) continue
      }
      if ((await store.read(root)).queue?.find(value => value.id === item.id)?.state !== 'queued') continue
      const id = randomUUID()
      calls.set(id, item)
      try {
        const result = (
          await ctx.tools.execute({
            agent: leader,
            signal: lifetime.signal,
            calls: [{ type: 'tool-call', id: id as ToolExecution['callId'], name: 'agent', arguments: JSON.stringify(item.args) }],
          })
        ).results[0]?.result
        if ((!result || result.isError) && !ctx.symphonaiBoard.stops.isHeld(root)) {
          const failure = result?.isError
            ? result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join(' ').trim().slice(0, 300)
            : undefined
          const reason = failure || 'Delivery failed; inspect the saved work.'
          await store.transact(root, current => ({
            data: {
              ...current,
              queue: current.queue?.map(value =>
                value.id === item.id && value.state === 'queued'
                  ? { ...value, state: 'blocked' as const, reason }
                  : value,
              ),
            },
            result: undefined,
          }))
          if (phaseRun)
            await ctx.symphonaiBoard.phaseRuns.decisions.update(root, phaseRun.id, phaseRun => ({
              ...phaseRun,
              state: 'needs_attention',
              reason: `${item.work_id} ${reason}`,
              conflict_spec: item.work_id,
            }))
          notify(leader, `${item.work_id} blocked: ${reason}`)
        }
      } finally {
        calls.delete(id)
      }
    }
  }
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'running' && agent.session.header.parentSession) schedule(agent.session.header.parentSession, true)
  })
  ctx.on('tools/execute', async (exec, next) => {
    const parent = exec.name === 'submit_report' ? exec.agent?.session.header.parentSession : undefined
    try {
      return await next()
    } finally {
      if (parent) schedule(parent, true)
      if (exec.agent && exec.name === 'agent' && !calls.has(exec.callId)) schedule(exec.agent.id, true)
    }
  })
  ctx.effect(() => () => {
    lifetime.abort()
    for (const timer of timers.values()) clearTimeout(timer)
  })
  return {
    isPending: (root: string) => timers.has(root) || draining.has(root),
    hold: (root: string) => held.add(root),
    release: (root: string) => {
      held.delete(root)
      schedule(root, true)
    },
    schedule,
    forced: (id: string) => forced.get(id),
    async enqueuePlan(
      leader: Agent,
      args: Record<string, unknown>[],
      context: {
        batch_id: string
        original_batch: string
        resolving?: boolean
        continuing?: boolean
        immediate?: boolean
        stopSensitive?: boolean
      },
    ) {
      paused.add(leader.id)
      try {
        for (const value of args) {
          if (context.stopSensitive && ctx.symphonaiBoard.stops.isHeld(leader.id)) throw new Error('Work is stopped.')
          const id = randomUUID()
          forced.set(id, context)
          try {
            const result = (
              await ctx.tools.execute({
                agent: leader,
                signal: lifetime.signal,
                calls: [{ type: 'tool-call', id: id as ToolExecution['callId'], name: 'agent', arguments: JSON.stringify(value) }],
              })
            ).results[0]?.result
            if (!result || result.isError) throw new Error('Could not queue every phase draft.')
          } finally {
            forced.delete(id)
          }
        }
      } finally {
        paused.delete(leader.id)
        schedule(leader.id)
      }
    },
    current: (id: string) => calls.get(id),
  }
}
