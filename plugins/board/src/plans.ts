import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WorkStore } from './store.js'
import { z } from 'zod'
import { isPhaseSpec, planInputSchema, specSchema, type Entry, type WorkAgent } from './work.js'

const { summary, verification, setup, assumptions } = planInputSchema.shape
export const proposedPlanSchema = z.strictObject({
  summary, verification, setup, assumptions,
  drafts: z.array(specSchema).min(1).max(256),
})

export function isLegacyPlan(plan: NonNullable<Entry['plan']>) {
  return plan.outcome !== undefined || plan.shared !== undefined || plan.drafts.some(draft => draft.after !== undefined || draft.agent_id !== undefined)
}

export function resolveDraft(agents: readonly WorkAgent[], id: string, running: (id: string) => boolean, allowWaiting = false, reserved?: string) {
  const match = /^(P[1-9]\d{0,8})\.([1-9]\d{0,2})$/.exec(id)
  if (!match) throw new Error('draft must name a plan draft, for example P1.2.')
  const entry = agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === match[1])
  const draft = entry?.plan?.drafts[Number(match[2]) - 1]
  if (!entry?.plan || !draft) throw new Error(`Unknown draft ${id}.`)
  if (entry.plan.decision?.state !== 'approved') throw new Error(`Plan ${entry.plan_id} is not approved by the person.`)
  if (draft.sent_as && draft.sent_as !== reserved) throw new Error(`Draft ${id} was already sent as ${draft.sent_as}; continue it with follows instead.`)
  let wait_reason: string | undefined
  for (const number of draft.after ?? []) {
    const dependency = entry.plan.drafts[number - 1]!
    const owner = agents.find(agent => agent.entries.some(entry => entry.spec_id === dependency.sent_as && entry.spec_id !== undefined))
    const latest = owner?.entries.findLast(entry => entry.spec_id === dependency.sent_as || (dependency.sent_as !== undefined && entry.spec_id?.startsWith(`${dependency.sent_as}F`)))
    if (!dependency.sent_as || !owner || !latest?.report || latest.report.outcome !== 'completed' || isPhaseSpec(latest) && latest.integration !== 'done' || latest.error || (latest.stop_reason && latest.stop_reason !== 'completed') || (running(owner.id) && owner.entries.at(-1)?.id === latest.id)) { if (!allowWaiting) throw new Error(`Draft ${id} depends on ${entry.plan_id}.${number}; send and complete it first.`); wait_reason ??= `for ${entry.plan_id}.${number} to complete` }
  }
  return { planEntry: entry, draft, wait_reason, number: Number(match[2]) }
}
export function createPlanService(ctx: Context, store: WorkStore) {
  return { async resolve(root: string, id: string, reserved?: string) {
    const snapshot = await store.read(root)
    const { draft, wait_reason } = resolveDraft(snapshot.agents, id, id => ctx.agents.get(id as Agent['id'])?.status === 'running', true, reserved)
    return { ...draft, wait_reason }
  } }
}
