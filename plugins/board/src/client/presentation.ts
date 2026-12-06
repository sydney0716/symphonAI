import { workCardLabel } from '../work-card.js'
import type { Card } from './lanes.js'
export { agentName, roadmapWorkState } from '../mobile/protocol.js'

export function cardWarning({ entry, queue, phaseRun }: Card): string {
  return [entry?.error, queue?.state === 'blocked' ? queue.reason : undefined, phaseRun?.reason, ...phaseRun?.warnings ?? []]
    .filter(Boolean).join('\n')
}
export function workStateColor(state: string) {
  if (state === 'Problem') return 'var(--dsw-alias-state-error-primary)'
  if (state === 'Question') return 'var(--dsw-alias-state-warn-label)'
  if (state === 'Planned') return 'var(--dsw-alias-label-secondary)'
  if (state === 'Done') return 'var(--dsw-alias-state-success-primary)'
}

export const agentStateLabel = {
  ...workCardLabel, completed: 'Done', failed: 'Problem',
} as const
