import { reportChecksRunning, type Entry, type WorkAgent } from './work.js'
import { roleDefaults, slotNumber, type Role } from './roles.js'

export function workRoster(root: string, saved: readonly WorkAgent[], catalog: readonly {
  id: string; mode: string; label?: string; createdAt: number
}[]) {
  const agents = new Map(saved.filter(agent => agent.id !== root && agent.role !== 'leader').map(agent => [agent.id, agent]))
  const children = new Map(catalog.filter(child => child.mode === 'continuable' && /^(Implementer|Reviewer)\b/u.test(child.label ?? ''))
    .sort((a, b) => a.createdAt - b.createdAt).map(child => [child.id, child]))
  const count = { implementer: 0, reviewer: 0 }
  return [...new Set([...agents.keys(), ...children.keys()])].map(id => {
    const agent = agents.get(id)
    const child = children.get(id)
    const label = agent?.label ?? child?.label
    const role: Role = agent?.role === 'reviewer' || (agent?.role === undefined && /^Reviewer\b/u.test(label ?? '')) ? 'reviewer' : 'implementer'
    const number = slotNumber({ number: agent?.number, label }, count[role]++)
    return { id, role, number, replaced: Boolean(agent?.replaced_by), entry: agent?.entries.at(-1), createdAt: child?.createdAt }
  })
}

export function visibleSlots<T extends { role: Role; number: number; replaced: boolean; working: boolean }>(
  roster: readonly T[], limits?: Record<Role, number>,
) {
  const defaults = roleDefaults()
  const slots = new Map<string, T>()
  for (const agent of roster) {
    if (agent.replaced || !agent.working && agent.number > (limits?.[agent.role] ?? defaults[agent.role].limit)) continue
    const key = `${agent.role}:${agent.number}`
    if (agent.working || !slots.get(key)?.working) slots.set(key, agent)
  }
  return [...slots.values()].sort((a, b) => a.role.localeCompare(b.role) || a.number - b.number)
}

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
