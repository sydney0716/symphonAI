import {directChildren} from './children.js'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from './index.js'
import type { WorkStore } from './store.js'
import type { BoardSnapshot, Entry } from './work.js'

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap { 'symphonai-review': { kind: 'symphonai-review' } }
}
export function batchFor(agent: Agent): string {
  const human = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')
  return human?.type === 'user/message' ? human.data.id : `initial:${agent.id}`
}
export function reviewRound(entries: Entry[]) {
  const work = entries.filter(entry => entry.spec_id)
  const specs = work.filter(entry => entry.report)
  const reviews = entries.filter(entry => entry.review).sort((a, b) => a.review!.round - b.review!.round)
  const last = reviews.at(-1)
  const fresh = specs.filter(entry => !last?.review?.spec_ids.includes(entry.spec_id!))
  const mustFix = last?.findings?.some(finding => finding.severity === 'must_fix')
  const fixes = fresh.filter(entry => entry.follows && last?.review?.spec_ids.includes(entry.follows))
  const eligible = reviews.length < 2 && !reviews.some(entry => entry.review!.automatic) && fresh.length > 0 &&
    work.every(entry => entry.report || work.some(next => next.follows === entry.spec_id))
  return { specs, reviews, last, mustFix, fixes, eligible }
}

export function reviewPending(snapshot: BoardSnapshot, batch: string, limit: number): boolean {
  if (snapshot.queue?.some(item => item.state === 'queued' && item.entry.batch_id === batch)) return true
  const { reviews, last, mustFix, fixes, eligible } = reviewRound(snapshot.agents.flatMap(agent => agent.entries).filter(entry => entry.batch_id === batch))
  if (last && !last.error && !last.stop_reason && last.findings === undefined) return true
  if (reviews.length >= 2) return false
  if (mustFix && last?.findings?.some(finding =>
    finding.severity === 'must_fix' && !fixes.some(entry =>
      entry.follows === finding.spec_id && entry.report?.outcome === 'completed' && entry.integration === 'done',
    ),
  )) return true
  return limit > 0 && eligible
}

/** Host-owned coordinator: observes every child, including non-resident scopes. */
export function createReviewCoordinator(ctx: Context, store: WorkStore) {
  const automatic = new Map<string, string>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const checking = new Set<string>(), dirty = new Set<string>()
  const executing = new Map<string, Set<ToolExecution['token']>>()
  const lifetime = new AbortController()
  const notify = (leader: Agent, text: string) => leader.steer({ id: randomUUID() as Parameters<Agent['steer']>[0]['id'], role: 'user', source: { kind: 'symphonai-review' }, content: [{ type: 'text', text }] })
  const check = async (root: string) => {
    if (ctx.symphonaiBoard.stops.isHeld(root) || ctx.symphonaiBoard.phaseRuns.recovery.isRecovering(root) || executing.get(root)?.size || lifetime.signal.aborted) return
    const leader = ctx.agents.get(root as Agent['id'])
    if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') return
    const children = await directChildren(ctx,leader.id,lifetime.signal)
    if (children.some(child => ctx.agents.get(child.id)?.status === 'running')) return
    const snapshot = await store.read(root)
    if (snapshot.error) return
    const entries = snapshot.agents.flatMap(agent => agent.entries)
    const batches = [...new Set(entries.flatMap(entry => entry.batch_id ? [entry.batch_id] : []))]
    for (const batch of batches) {
      if (snapshot.queue?.some(item => item.state === 'queued' && item.entry.batch_id === batch)) continue
      const phaseRun = snapshot.phaseRuns?.find(phaseRun => phaseRun.batch_id === batch)
      if (phaseRun && (phaseRun.state !== 'running' || phaseRun.cancel_requested || phaseRun.initial_queued === false)) continue
      const { specs, last, eligible } = reviewRound(entries.filter(entry => entry.batch_id === batch))
      if (!eligible || (last && !last.error && !last.stop_reason && last.findings === undefined)) continue
      if (phaseRun && (
        (phaseRun.final_checks === undefined && specs.every(entry => entry.integration === 'done')) ||
        phaseRun.final_checks?.some(record => !record.passed)
      )) continue
      if (ctx.symphonaiBoard.roles.settings().reviewer.limit === 0) return
      const callId = randomUUID()
      automatic.set(callId, batch)
      try {
        const result = await ctx.tools.execute({ agent: leader, signal: lifetime.signal, calls: [{ type: 'tool-call', id: callId as ToolExecution['callId'], name: 'agent', arguments: JSON.stringify({ role: 'reviewer', follows: 'new', spec_ids: specs.map(entry => entry.spec_id!), context: 'Automatic review of the completed work. Check the result against the person’s request first, then against the specs.' }) }] })
        const outcome = result.results[0]?.result
        if (outcome?.isError && outcome.error.message.includes('already been reviewed')) return
        if (!outcome || outcome.isError) notify(leader, 'The automatic review could not start. Tell the person the work is awaiting review.')
        else notify(leader, 'An automatic Reviewer has started for the completed work. Wait for its findings before the final summary.')
      } finally { automatic.delete(callId) }
      return // One reviewer at a time; the next settlement checks other batches.
    }
  }
  const schedule = (root: string) => {
    if (lifetime.signal.aborted) return
    if (checking.has(root)) { dirty.add(root); return }
    if (timers.has(root)) return
    timers.set(root, setTimeout(() => {
      timers.delete(root); checking.add(root)
      void check(root).catch(() => { if (!lifetime.signal.aborted) ctx.logger.warn('Could not evaluate automatic review readiness.') }).finally(() => {
        checking.delete(root)
        if (dirty.delete(root)) schedule(root)
        ctx.emit('symphonai/work-settled', root)
      })
    }, 0))
  }
  ctx.on('tools/execute', async (exec, next) => {
    if (!exec.agent || exec.name !== 'agent' || ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'leader') return next()
    const root = exec.agent.id
    const active = executing.get(root) ?? new Set<ToolExecution['token']>()
    executing.set(root, active); active.add(exec.token)
    try { return await next() } finally { active.delete(exec.token); if (!active.size) executing.delete(root); schedule(root) }
  })
  ctx.on('agent/status', ({ agent }) => {
    const parent = agent.session.header.parentSession
    if (parent) schedule(parent)
    else if (ctx.agentPresets.composedPreset(agent.ctx) === 'leader') schedule(agent.id)
  })
  ctx.on('agent/created', ({ agent }) => { if (ctx.agentPresets.composedPreset(agent.ctx) === 'leader') schedule(agent.id); return undefined })
  ctx.effect(() => () => { lifetime.abort(); for (const timer of timers.values()) clearTimeout(timer); timers.clear() })
  return {
    schedule,
    isPending: (root: string) => timers.has(root) || checking.has(root) || executing.has(root),
    automaticBatch: (exec: Pick<ToolExecution, 'callId'>) => automatic.get(exec.callId),
  }
}
