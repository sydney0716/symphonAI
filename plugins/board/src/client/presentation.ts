import type { Entry, WorkAgent } from '../work.js'
export function agentName(agent: WorkAgent, index: number): string { return `${agent.role === 'explorer' ? 'Explorer' : 'Implementer'} ${agent.number ?? index + 1}${agent.model ? ` · ${agent.model.name}` : ''}` }
export function entryStatus(entry: Entry | undefined, running: boolean): 'running' | 'completed' | 'failed' | 'no report' | 'no answer' {
  if (entry?.error || (entry?.stop_reason !== undefined && entry.stop_reason !== 'completed') || entry?.report?.outcome === 'failed') return 'failed'
  if (entry?.report || entry?.answer) return 'completed'
  if (running && entry?.stop_reason === undefined) return 'running'
  return entry?.question ? 'no answer' : 'no report'
}
