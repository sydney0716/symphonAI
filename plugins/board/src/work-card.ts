import type { Entry } from './work.js'

export const entryId = (entry: Entry) => entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id ?? entry.id
export const entryTitle = (entry: Entry) => entry.plan?.summary ?? entry.planning?.goal ?? entry.spec?.description ?? entry.question?.question ?? (entry.review ? 'Review ' + entry.review.spec_ids.join(', ') : entry.follow_up ?? 'Work')

export function entryStatus(entry: Entry | undefined, running: boolean): 'stopped' | 'running' | 'completed' | 'failed' | 'no report' | 'no answer' | 'no review' | 'no plan' {
  if(entry?.stopped&&!entry.report)return 'stopped'
  if (entry?.error || (entry?.stop_reason !== undefined && entry.stop_reason !== 'completed') || entry?.report?.outcome === 'failed' || entry?.findings?.some(finding => finding.severity === 'must_fix')) return 'failed'
  if (entry?.plan || entry?.report || entry?.answer || entry?.findings !== undefined) return 'completed'
  if (running && entry?.stop_reason === undefined) return 'running'
  return entry?.planning ? 'no plan' : entry?.review ? 'no review' : entry?.question ? 'no answer' : 'no report'
}

export const workCardLabel = {
  idle: 'Idle', running: 'Running', waiting: 'Question', completed: 'Finished', failed: 'Failed',
} as const

export function workCard(entry: Entry | undefined, running: boolean, waiting: boolean) {
  const result = entryStatus(entry, false)
  const state: keyof typeof workCardLabel = waiting ? 'waiting' : running ? 'running'
    : result === 'completed' || result === 'failed' ? result : 'idle'
  const checks = entry?.check_results ?? (entry?.report && 'checks' in entry.report ? entry.report.checks : undefined)
  const failed = checks?.filter(check => !check.passed).length
  const label = (state === 'completed' || state === 'failed') && failed
    ? `${failed} of ${checks!.length} checks failed` : workCardLabel[state]
  const work = entry && state !== 'idle' ? { id: entryId(entry), title: entryTitle(entry) } : undefined
  return { state, label, work }
}
