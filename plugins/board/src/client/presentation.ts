import type { Entry, WorkAgent } from '../work.js'
import type { Card } from './lanes.js'

export function cardWarning({ entry, queue, loop }: Card): string {
  return [entry?.error, queue?.state === 'blocked' ? queue.reason : undefined, loop?.reason, ...loop?.warnings ?? []]
    .filter(Boolean).join('\n')
}
export function agentName(agent: WorkAgent, index: number): string { return `${agent.role === 'planner' ? 'Planner' : agent.role === 'reviewer' ? 'Reviewer' : agent.role === 'explorer' ? 'Explorer' : 'Implementer'} ${agent.number ?? index + 1}` }
export function entryStatus(entry: Entry | undefined, running: boolean): 'stopped' | 'running' | 'completed' | 'failed' | 'no report' | 'no answer' | 'no review' | 'no plan' {
  if(entry?.stopped&&!entry.report)return 'stopped'
  if (entry?.error || (entry?.stop_reason !== undefined && entry.stop_reason !== 'completed') || entry?.report?.outcome === 'failed' || entry?.findings?.some(finding => finding.severity === 'must_fix')) return 'failed'
  if (entry?.plan || entry?.report || entry?.answer || entry?.findings !== undefined) return 'completed'
  if (running && entry?.stop_reason === undefined) return 'running'
  return entry?.planning ? 'no plan' : entry?.review ? 'no review' : entry?.question ? 'no answer' : 'no report'
}

export function workStateColor(state: string) {
  if (state === 'Problem' || state === 'Error') return 'var(--dsw-alias-state-error-primary)'
  if (state === 'Question') return 'var(--dsw-alias-state-warn-label)'
}
