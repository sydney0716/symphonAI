import type { Entry, WorkAgent } from '../work.js'
export function agentName(agent: WorkAgent, index: number): string { return `${agent.role === 'reviewer' ? 'Reviewer' : agent.role === 'explorer' ? 'Explorer' : 'Implementer'} ${agent.number ?? index + 1}${agent.model ? ` · ${agent.model.name}` : ''}` }
export function entryStatus(entry: Entry | undefined, running: boolean): 'running' | 'completed' | 'failed' | 'no report' | 'no answer' | 'no review' {
  if (entry?.error || (entry?.stop_reason !== undefined && entry.stop_reason !== 'completed') || entry?.report?.outcome === 'failed' || entry?.findings?.some(finding => finding.severity === 'must_fix')) return 'failed'
  if (entry?.report || entry?.answer || entry?.findings !== undefined) return 'completed'
  if (running && entry?.stop_reason === undefined) return 'running'
  return entry?.review ? 'no review' : entry?.question ? 'no answer' : 'no report'
}
