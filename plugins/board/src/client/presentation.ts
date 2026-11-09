import type { Entry, WorkAgent } from '../work.js'
export interface SpecRowData { entryId: string; subagentId: string; label: string; description: string; callId?: string }
export function specRowData(meta: unknown): SpecRowData | undefined {
  const value = (meta as { symphonaiSpec?: Partial<SpecRowData> } | null)?.symphonaiSpec
  return value && ['entryId', 'subagentId', 'label', 'description'].every(key => typeof value[key as keyof SpecRowData] === 'string') ? value as SpecRowData : undefined
}
export function agentName(agent: WorkAgent, index: number): string { return `Implementer ${agent.number ?? index + 1}` }
export function entryStatus(entry: Entry | undefined, running: boolean): 'running' | 'completed' | 'failed' | 'no report' {
  if (entry?.error || (entry?.stop_reason !== undefined && entry.stop_reason !== 'completed') || entry?.report?.outcome === 'failed') return 'failed'
  if (entry?.report) return 'completed'
  if (running && entry?.stop_reason === undefined) return 'running'
  return 'no report'
}
