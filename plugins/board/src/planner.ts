import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { validateSizes } from './limits.js'
import { planInputSchema, nextPlanId, type Entry } from './work.js'
import { batchFor } from './reviews.js'
import type {} from './index.js'
const field = (required = false) => ({ type: 'string' as const, ...(required ? { required: true as const } : {}) })
const strings = (required = false) => ({ type: 'array' as const, ...(required ? { required: true as const } : {}), items: { type: 'string' as const } })
// Public rc.2 services, supplied by the profile rather than a new dependency.
interface Answer { answers: { id: string; selected: string[]; custom?: string }[] }
interface Questions {
  ask(request: { agent: Agent; signal: AbortSignal; questions: { id: string; question: string; detail: string; options: { label: string }[]; intent: { kind: 'plan-review'; approve: string } }[] }): Promise<Answer>
}
interface PlanMode { get(agent: Agent): { active: boolean; pending?: boolean }; set(agent: Agent, active: boolean): unknown }
const inline = (value: string) => value.replace(/\s+/gu, ' ').trim()
/** The full person-facing document; execution-only fields stay in the panel. */
export function planDocument(entry: Entry, where: string): string {
  const plan = entry.plan!
  return `# ${inline(plan.summary)}\n\n${where}\n\n` +
    (plan.assumptions?.length ? `**Assumptions**\n${plan.assumptions.map(value => `- ${inline(value)}`).join('\n')}\n\n` : '') +
    `**Steps**\n${plan.drafts.map((draft, index) => `${index + 1}. **${inline(draft.description)}**: ${inline(draft.goal)}${draft.after?.length ? ` *(after ${draft.after.map(number => `step ${number}`).join(', ')})*` : ''}`).join('\n')}`
}
export function registerProposals(ctx: Context): void {
  // Re-entering the same in-flight call cannot save/show/start its plan twice.
  const active = new Map<string, Promise<{ planId: string; state: string; next: string; execution?: string }>>()
  ctx.tools.register(defineTool({
    name: 'propose_plan', description: 'Save your plan and show it on the person’s plan review card. Wait for approval or a request for changes before starting work.',
    parameters: {
      summary: { ...field(true), description: 'The plan\'s title: one short sentence naming what will be built, such as "A small Node web app with login, a dashboard and a JSON API".' },
      assumptions: { ...strings(), items: { type: 'string', description: 'One short phrase, such as "Plain Node.js, no dependencies".' } },
      shared: { ...field(), description: 'Shared layout/interfaces used by every draft, stored once.' },
      drafts: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        description: { ...field(true), description: 'A few words naming what it builds; the person sees it as a step title.' }, goal: field(true), edit: field(true), acceptance_criteria: strings(true), checks: strings(), no_checks: field(), context: field(), contract: field(), do_not_touch: field(), cwd: field(), agent_id: field(),
        after: { type: 'array', items: { type: 'integer' }, description: 'Optional draft numbers this depends on. No self-dependency or cycles.' },
      } } },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const leader = exec.agent
      if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') throw new Error('Only the Leader proposes plans.')
      const mode = ctx.agentPresets.serviceFor(leader, 'planMode' as string & keyof Context) as PlanMode
      const selected = mode.get(leader)
      if (!(selected.pending ?? selected.active)) throw new Error('Plans are proposed only in plan mode, which the person turns on with /plan. Send specs with the agent tool.')
      const key = `${leader.id}:${exec.callId}`
      const run = async (): Promise<{ planId: string; state: string; next: string; execution?: string }> => {
        const questions = ctx.get('userQuestions') as Questions | undefined
        if (!questions) throw new Error('The question service is unavailable, so the plan cannot be shown. Try again later.')
        validateSizes(args)
        const plan = planInputSchema.parse(args), store = ctx.symphonaiBoard.store
        const entry = await store.mutate(leader.id, agents => {
          const entry: Entry = { id: randomUUID(), plan_id: nextPlanId(agents), planning: { goal: plan.summary }, batch_id: batchFor(leader), plan }
          const owner = agents.find(agent => agent.id === leader.id)
          return { agents: owner ? agents.map(agent => agent.id === leader.id ? { ...agent, entries: [...agent.entries, entry] } : agent) : [...agents, { id: leader.id, role: 'leader' as const, label: 'Leader', entries: [entry] }], result: entry }
        })
        const execution = await ctx.symphonaiBoard.loops.preview(leader, entry), id = randomUUID()
        const save = (decision: NonNullable<NonNullable<Entry['plan']>['decision']>) => store.mutate(leader.id, agents => ({
          agents: agents.map(agent => ({ ...agent, entries: agent.entries.map(value => value.id === entry.id ? { ...value, plan: { ...value.plan!, decision } } : value) })), result: decision,
        }))
        try {
          const result = await questions.ask({ agent: leader, signal: ctx.symphonaiBoard.stops.questionSignal(), questions: [{ id, question: `Approve plan ${entry.plan_id}?`, detail: planDocument(entry, execution.detail), intent: { kind: 'plan-review', approve: 'Approve' }, options: [{ label: 'Approve' }] }] })
          if (ctx.symphonaiBoard.stops.isHeld(leader.id)) throw new Error('Work is stopped; the plan remains unapproved.')
          const answer = result.answers[0]
          if (result.answers.length !== 1 || answer?.id !== id || answer.custom !== undefined || answer.selected.length !== 1 || answer.selected[0] !== 'Approve') throw new Error('No explicit approval was received; the plan remains unapproved.')
          await save({ state: 'approved', question_id: id, selected: ['Approve'] })
        } catch (error) {
          // rc.2 restores the wire-preserved UserQuestionError.code in ask().
          // A stop may reject the same wait; it must not become a revision.
          if (ctx.symphonaiBoard.stops.isHeld(leader.id) || (error as { code?: string } | null)?.code !== 'ASK_CANCELLED') throw error
          await save({ state: 'revise', question_id: id, selected: [] })
          return { planId: entry.plan_id!, state: 'changes requested', next: 'The person will say what to change in their next message. Then propose a revised plan.' }
        }
        mode.set(leader, false)
        const started = await ctx.symphonaiBoard.loops.start(leader, { ...entry, plan: { ...plan, decision: { state: 'approved', question_id: id, selected: ['Approve'] } } })
        return { planId: entry.plan_id!, state: 'approved', execution: started, next: execution.info ? 'Approved. The loop runs the drafts; do not send them with the agent tool.' : `Approved. There is no git commit, so no loop runs: send each draft now with the agent tool (draft: ${entry.plan_id}.<n>, follows: new), starting drafts only after the drafts they depend on have finished.` }
      }
      let pending = active.get(key)
      if (!pending) { pending = run(); active.set(key, pending) }
      try { return await pending } finally { if (active.get(key) === pending) active.delete(key) }
    },
  }))
}
