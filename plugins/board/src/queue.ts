import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { WorkStore } from './store.js'
import { isPhaseSpec, phaseRunFor, type BoardSnapshot, type QueueItem } from './work.js'
import type {} from './index.js'

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    'symphonai-queue': { kind: 'symphonai-queue' }
  }
}
export function createQueue(ctx: Context, store: WorkStore) {
  const reporting = new Map<string, number>()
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
  const reconcile = (snapshot: BoardSnapshot) => {
    const entries = snapshot.agents.flatMap(agent => agent.entries)
    const changes = new Map<string, QueueItem>()
    const blocked = new Set<string>()
    const lines: string[] = []
    for (const item of snapshot.queue ?? []) {
      const draftId = item.entry.draft_id
      if (!draftId || (item.state !== 'queued' && item.state !== 'blocked')) continue
      const [planId, number] = draftId.split('.')
      const plan = entries.find(entry => entry.plan_id === planId)?.plan
      const draft = plan?.drafts[Number(number) - 1]
      if (!plan || !draft?.after?.length) continue
      const dependencies = draft.after.map(number => {
        const id = `${planId}.${number}`
        const sentAs = plan.drafts[number - 1]?.sent_as
        const latest = sentAs
          ? entries
              .filter(entry => entry.spec_id === sentAs || entry.spec_id?.startsWith(sentAs + 'F'))
              .sort((a, b) => Number(a.spec_id!.split('F')[1] ?? 0) - Number(b.spec_id!.split('F')[1] ?? 0))
              .at(-1)
          : undefined
        const failed = Boolean(
          latest &&
            (latest.error ||
              (latest.stop_reason && latest.stop_reason !== 'completed') ||
              (latest.report && latest.report.outcome !== 'completed')),
        )
        const complete = !failed && latest?.report?.outcome === 'completed' && (!isPhaseSpec(item.entry) || latest.integration === 'done')
        return { id, failed, complete }
      })
      if (item.state === 'queued') {
        const failed = dependencies.find(dependency => dependency.failed)
        if (!failed) continue
        const reason = failed.id + ' did not complete.'
        changes.set(item.id, { ...item, state: 'blocked', reason })
        blocked.add(item.work_id)
        lines.push(`${draftId} (${item.work_id}) blocked: ${reason}`)
        continue
      }
      const fixed = dependencies.find(dependency => item.reason === dependency.id + ' did not complete.')
      if (!fixed || !dependencies.every(dependency => dependency.complete)) continue
      // A manually resent draft already has its own reservation or delivery.
      if (draft.sent_as && draft.sent_as !== item.work_id) continue
      changes.set(item.id, { ...item, state: 'queued', reason: '' })
      lines.push(`${draftId} (${item.work_id}) unblocked: ${fixed.id} completed after its fix.`)
    }
    return { changes, blocked, lines }
  }
  const blockFailed = async (root: string) => {
    if (ctx.symphonaiBoard.stops.isHeld(root)) return []
    if (!reconcile(await store.read(root)).changes.size) return []
    return store.transact(root, current => {
      if (ctx.symphonaiBoard.stops.isHeld(root)) return { data: current, result: [] }
      const { changes, blocked, lines } = reconcile(current)
      return {
        data: {
          ...current,
          queue: current.queue?.map(item => changes.get(item.id) ?? item),
          agents: blocked.size
            ? current.agents.map(agent => ({
                ...agent,
                entries: agent.entries.map(entry =>
                  entry.plan
                    ? {
                        ...entry,
                        plan: {
                          ...entry.plan,
                          drafts: entry.plan.drafts.map(draft =>
                            draft.sent_as && blocked.has(draft.sent_as) ? { ...draft, sent_as: undefined } : draft,
                          ),
                        },
                      }
                    : entry,
                ),
              }))
            : current.agents,
        },
        result: lines,
      }
    })
  }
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
    const lines = reporting.get(root) ? [] : await blockFailed(root)
    if (lines.length) notify(leader, lines.join('\n'))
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
          await store.transact(root, current => ({
            data: {
              ...current,
              queue: current.queue?.map(value =>
                value.id === item.id && value.state === 'queued'
                  ? { ...value, state: 'blocked' as const, reason: 'Delivery failed; inspect the saved work.' }
                  : value,
              ),
            },
            result: undefined,
          }))
          if (phaseRun)
            await ctx.symphonaiBoard.phaseRuns.decisions.update(root, phaseRun.id, phaseRun => ({
              ...phaseRun,
              state: 'needs_attention',
              reason: `${item.work_id} queue delivery failed; inspect its saved work.`,
              conflict_spec: item.work_id,
            }))
          notify(leader, `${item.work_id} blocked: queue delivery failed. Read its saved work.`)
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
    if (parent) reporting.set(parent, (reporting.get(parent) ?? 0) + 1)
    try {
      return await next()
    } finally {
      if (parent) {
        reporting.set(parent, (reporting.get(parent) ?? 1) - 1)
        schedule(parent, true)
      }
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
    blockFailed,
  }
}
