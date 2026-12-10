import { reportChecksRunning, type Entry } from './work.js'

export const workAgentLabel = (label?: string) => /^(Implementer|Reviewer)\b/u.test(label ?? '')

export const entryId = (entry: Entry) => entry.spec_id ?? entry.review_id ?? entry.plan_id ?? entry.id
export const entryTitle = (entry: Entry) => entry.plan?.summary ?? entry.planning?.goal ?? entry.spec?.description ?? (entry.review ? 'Review ' + entry.review.spec_ids.join(', ') : 'Work')

export function entryStatus(entry: Entry | undefined, running: boolean): 'stopped' | 'running' | 'completed' | 'failed' | 'no report' | 'no answer' | 'no review' | 'no plan' {
  if(entry?.stopped&&!entry.report)return 'stopped'
  if (reportChecksRunning(entry, running)) return 'running'
  if (entry?.error || (entry?.stop_reason !== undefined && entry.stop_reason !== 'completed') || entry?.report?.outcome === 'failed' || entry?.findings?.some(finding => finding.severity === 'must_fix')) return 'failed'
  if (entry?.plan || entry?.report || entry?.findings !== undefined) return 'completed'
  if (running && entry?.stop_reason === undefined) return 'running'
  return entry?.planning ? 'no plan' : entry?.review ? 'no review' : 'no report'
}

export const workCardLabel = {
  idle: 'Idle', running: 'Running', waiting: 'Question', completed: 'Finished', failed: 'Failed',
} as const

export function workCard(entry: Entry | undefined, running: boolean, waiting: boolean) {
  const result = entryStatus(entry, running)
  const state: keyof typeof workCardLabel = reportChecksRunning(entry, running) ? 'running' : waiting ? 'waiting' : running ? 'running'
    : result === 'completed' || result === 'failed' ? result : 'idle'
  const checks = entry?.check_results ?? entry?.report?.checks
  const failed = checks?.filter(check => !check.passed).length
  const label = (state === 'completed' || state === 'failed') && failed
    ? `${failed} of ${checks!.length} checks failed` : workCardLabel[state]
  const work = entry && state !== 'idle' ? { id: entryId(entry), title: entryTitle(entry) } : undefined
  return { state, label, work }
}
