import { phaseFromPlan, planningPhase, projectSetup, roadmap } from './roadmap.js'
import { askWithPanel } from './decide.js'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readableToolInput, validateSizes } from './limits.js'
import { planInputSchema, nextPlanId, type Entry } from './work.js'
import { batchFor } from './reviews.js'
import type {} from './index.js'
const field = (required = false) => ({ type: 'string' as const, ...(required ? { required: true as const } : {}) })
const strings = (required = false) => ({ type: 'array' as const, ...(required ? { required: true as const } : {}), items: { type: 'string' as const } })
// Public rc.5 services, supplied by the profile rather than a new dependency.
interface Answer { answers: { id: string; selected: string[]; custom?: string }[] }
interface Questions {
  ask(request: { agent: Agent; signal: AbortSignal; questions: { id: string; question: string; detail: string; options: { label: string; description?: string }[] }[] }): Promise<Answer>
}
interface PlanMode { get(agent: Agent): { active: boolean; pending?: boolean }; set(agent: Agent, active: boolean): unknown }
const inline = (value: string) => value.replace(/\s+/gu, ' ').trim()
/** The full person-facing document; execution-only fields stay in the panel. */
export function planDocument(entry: Entry, where: string): string {
  const plan = entry.plan!
  return `**${inline(plan.summary)}**\n\n${plan.outcome ? inline(plan.outcome) + '\n\n' : ''}` +
    `**Steps**\n${plan.drafts.map((draft, index) => `${index + 1}. ${inline(draft.description)}${draft.after?.length ? ` *(after ${draft.after.join(', ')})*` : ''}`).join('\n')}\n\n` +
    (plan.drafts.filter(draft => !draft.after?.length).length >= 2 ? 'Steps without "after" run at the same time.\n\n' : '') +
    (plan.setup ? `**Setup**\n\n${plan.setup.split('\n').map(line => '    ' + line).join('\n')}\n\n` : '') +
    (plan.verification ? `**How it will be checked:** ${inline(plan.verification)}\n\n` : '') +
    (plan.assumptions?.length ? `**Assumptions:** ${plan.assumptions.map(inline).join('; ')}\n\n` : '') + where
}
export function registerProposals(ctx: Context): void {
  // Re-entering the same in-flight call cannot save/show/start its plan twice.
  const active = new Map<string, Promise<{ planId: string; state: string; next: string; execution?: string; note?: string }>>()
  ctx.tools.register(readableToolInput(defineTool({
    name: 'propose_plan', description: 'Save your plan and show it in a popup. Wait for approval or a request for changes before starting work.',
    parameters: {
      summary: { ...field(true), description: 'The plan\'s title: one short sentence naming what will be built, such as "A small Node web app with login, a dashboard and a JSON API".' },
      outcome: { ...field(true), description: 'One or two sentences on what the person will have when this is done, in their terms.' },
      verification: { ...field(true), description: 'One or two sentences on how the finished work is checked end to end, such as starting the app and logging in.' },
      setup: { ...field(), description: 'One shell command to install dependencies in each fresh worktree, such as npm ci. On approval this becomes the project setup. Omit to reuse the saved setup.' },
      assumptions: { ...strings(), items: { type: 'string', description: 'One short phrase, such as "Plain Node.js, no dependencies".' } },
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
      const run = async (): Promise<{ planId: string; state: string; next: string; execution?: string; note?: string }> => {
        const questions = ctx.get('userQuestions') as Questions | undefined
        if (!questions) throw new Error('The question service is unavailable, so the plan cannot be shown. Try again later.')
        validateSizes(args)
        const input = planInputSchema.parse(args), store = ctx.symphonaiBoard.store
        const plan = { ...input, setup: input.setup ?? await projectSetup(ctx, leader.id) }
        const phase = await planningPhase(ctx, leader.id)
        let approvedPhase = phase
        const entry = await store.mutate(leader.id, agents => {
          const entry: Entry = { phase, id: randomUUID(), plan_id: nextPlanId(agents), planning: { goal: plan.summary }, batch_id: batchFor(leader), plan }
          const owner = agents.find(agent => agent.id === leader.id)
          return { agents: owner ? agents.map(agent => agent.id === leader.id ? { ...agent, entries: [...agent.entries, entry] } : agent) : [...agents, { id: leader.id, role: 'leader' as const, label: 'Leader', entries: [entry] }], result: entry }
        })
        const execution = await ctx.symphonaiBoard.phaseRuns.preview(leader, entry), id = randomUUID()
        const save = (decision: NonNullable<NonNullable<Entry['plan']>['decision']>) => store.transact(leader.id, current => {
          const link = decision.state === 'approved' ? approvedPhase : phase
          return {
            data: {
              ...current,
              phase: decision.state === 'approved' && !phase ? link : current.phase,
              agents: current.agents.map(agent => ({
                ...agent, entries: agent.entries.map(value => value.id === entry.id ? { ...value, phase: link, plan: { ...value.plan!, decision } } : value),
              })),
            },
            result: decision,
          }
        })
        const revise = async (note?: string, selected: string[] = []) => {
          await save({ state: 'revise', question_id: id, selected, ...(note ? { note } : {}) })
          return { planId: entry.plan_id!, state: 'keep planning', ...(note ? { note } : {}), next: note
            ? 'Revise the plan to address the note, asking the person only if the note leaves a decision open, then call propose_plan with the complete revised plan.'
            : 'The person did not say what to change. Ask them in one short sentence, then wait.' }
        }
        try {
          const question = { id, question: 'Start this plan?', detail: planDocument(entry, execution.detail), options: [{ label: 'Start the work' }, { label: 'Keep planning', description: 'Type what to change.' }] }
          const result = await askWithPanel(leader.id, entry.plan_id!, question, true, ctx.symphonaiBoard.stops.questionSignal(), signal => questions.ask({ agent: leader, signal, questions: [question] }))
          if (ctx.symphonaiBoard.stops.isHeld(leader.id)) throw new Error('Work is stopped; the plan remains unapproved.')
          const answer = result.answers[0]
          if (result.answers.length === 0) return revise()
          if (result.answers.length !== 1 || answer?.id !== id) throw new Error('No explicit approval was received; the plan remains unapproved.')
          const note = answer.custom?.trim()
          if (note) return revise(note, answer.selected)
          if (answer.custom !== undefined || answer.selected.length === 0 || (answer.selected.length === 1 && answer.selected[0] === 'Keep planning')) return revise(undefined, answer.selected)
          if (answer.selected.length !== 1 || answer.selected[0] !== 'Start the work') throw new Error('No explicit approval was received; the plan remains unapproved.')
          approvedPhase ??= await phaseFromPlan(ctx, leader.id, entry.id, plan)
          await save({ state: 'approved', question_id: id, selected: ['Start the work'] })
          if (input.setup !== undefined) await roadmap(ctx, leader.id, { action: 'setup', setup: input.setup })
        } catch (error) {
          // rc.5 closes generic cards with ASK_CANCELLED; a stop must not become a revision.
          if (ctx.symphonaiBoard.stops.isHeld(leader.id) || (error as { code?: string } | null)?.code !== 'ASK_CANCELLED') throw error
          return revise()
        }
        mode.set(leader, false)
        const started = await ctx.symphonaiBoard.phaseRuns.start(leader, { ...entry, phase: approvedPhase, plan: { ...plan, decision: { state: 'approved', question_id: id, selected: ['Start the work'] } } })
        return { planId: entry.plan_id!, state: 'approved', execution: started, next: execution.info ? 'Approved. The phase runs the drafts; do not send them with the agent tool.' : `Approved. There is no git commit: send each draft now with the agent tool (draft: ${entry.plan_id}.<n>, follows: new), starting drafts only after the drafts they depend on have finished.` }
      }
      let pending = active.get(key)
      if (!pending) { pending = run(); active.set(key, pending) }
      try { return await pending } finally { if (active.get(key) === pending) active.delete(key) }
    },
  })))
}
