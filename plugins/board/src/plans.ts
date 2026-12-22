import type { WorkStore } from './store.js'
import { z } from 'zod'
import { planFields, specSchema, type WorkAgent } from './work.js'

export const proposedPlanSchema = z.strictObject({
  ...planFields,
  drafts: z.array(specSchema).min(1).max(256),
})

export function resolveDraft(agents: readonly WorkAgent[], id: string, reserved?: string) {
  const match = /^(P[1-9]\d{0,8})\.([1-9]\d{0,2})$/.exec(id)
  if (!match) throw new Error('draft must name a plan draft, for example P1.2.')
  const entry = agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === match[1])
  const draft = entry?.plan?.drafts[Number(match[2]) - 1]
  if (!entry?.plan || !draft) throw new Error(`Unknown draft ${id}.`)
  if (entry.plan.decision?.state !== 'approved') throw new Error(`Plan ${entry.plan_id} is not approved by the person.`)
  if (draft.sent_as && draft.sent_as !== reserved) throw new Error(`Draft ${id} was already sent as ${draft.sent_as}; continue it with follows instead.`)
  return { planEntry: entry, draft, number: Number(match[2]) }
}
export function createPlanService(store: WorkStore) {
  return { async resolve(root: string, id: string, reserved?: string) {
    return resolveDraft((await store.read(root)).agents, id, reserved).draft
  } }
}
