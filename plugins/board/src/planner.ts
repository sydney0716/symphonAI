import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { validateSizes } from './limits.js'
import { recordDelivery } from './messages.js'
import { planInputSchema, nextPlanId, planText, type Entry } from './work.js'
import type {} from './index.js'
const latestPlanning = (entries: readonly Entry[]) => entries.findLast(entry => entry.planning && !entry.error)
const field = (required = false) => ({ type: 'string' as const, ...(required ? { required: true as const } : {}) })
const strings = (required = false) => ({ type: 'array' as const, ...(required ? { required: true as const } : {}), items: { type: 'string' as const } })
export function registerPlans(ctx: Context): void {
  const turns = new WeakMap<Agent['session'], { nudged: boolean; concluded: boolean }>()
  ctx.on('session/event', (session, event) => { if (event.type === 'turn/start') turns.set(session, { nudged: false, concluded: false }) })
  ctx.tools.guard(exec => { if (exec.agent && turns.get(exec.agent.session)?.concluded) return 'submit_plan has ended this turn. Wait for the next planning request.' })
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    if (signal.aborted || turns.get(agent.session)?.concluded || turns.get(agent.session)?.nudged) return
    const root = ctx.symphonaiBoard.root(agent)
    const snapshot = await ctx.symphonaiBoard.store.read(root.id)
    const entry = latestPlanning(snapshot.agents.find(value => value.id === agent.id)?.entries ?? [])
    if (signal.aborted || !entry || entry.plan || turns.get(agent.session)?.concluded || turns.get(agent.session)?.nudged) return
    turns.set(agent.session, { nudged: true, concluded: false })
    agent.steer({ id: randomUUID() as Parameters<Agent['steer']>[0]['id'], role: 'user', source: { kind: 'symphonai-report-nudge' }, content: [{ type: 'text', text: 'Call submit_plan now with the full draft specs and their dependencies.' }] })
  })
  ctx.tools.register(defineTool({
    name: 'submit_plan', description: 'Save a summary and complete draft Implementer specs, deliver the plan to the Leader and end your turn. Drafts start no work and require the person’s approval. Keep descriptions short and name what each draft builds; put shared contracts once in shared.',
    parameters: { summary: field(true), assumptions: {...strings(),description:'Key assumptions about what the person did not say; they can correct these when approving.'}, shared: { ...field(), description: 'Shared layout/interfaces used by every draft, stored once. Do not repeat this in drafts.' }, drafts: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
      description: field(true), goal: field(true), edit: field(true), acceptance_criteria: strings(true), checks: strings(), no_checks: field(), context: field(), contract: field(), do_not_touch: field(), cwd: field(), agent_id: field(),
      after: { type: 'array', items: { type: 'integer' }, description: 'Optional draft numbers this depends on. Omit or use [] for independent work. No self-dependency or cycles.' },
    } } } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent || ctx.agentPresets.composedPreset(agent.ctx) !== 'planner') throw new Error('submit_plan is available only to Planners.')
      const root = ctx.symphonaiBoard.root(agent)
      validateSizes(args)
      const plan = planInputSchema.parse(args)
      const saved = await ctx.symphonaiBoard.store.mutate(root.id, agents => {
        const entry = latestPlanning(agents.find(value => value.id === agent.id)?.entries ?? [])
        if (!entry) throw new Error('No planning request exists for this Planner.')
        if (entry.plan) throw new Error('This request already has a plan. Wait for the next planning request.')
        const completed = { ...entry, plan_id: nextPlanId(agents), plan }
        return { agents: agents.map(value => value.id === agent.id ? { ...value, entries: value.entries.map(value => value.id === entry.id ? completed : value) } : value), result: completed }
      })
      const deliveredText = planText(saved)
      let delivered = false
      try { if(ctx.symphonaiBoard.stops.isHeld(root.id))await ctx.symphonaiBoard.stops.keep(root.id,deliveredText);else await ctx.subagents.sendMessage(agent, root.id as Agent['id'], [{ type: 'text', text: deliveredText }], { signal: exec.signal }); delivered = !ctx.symphonaiBoard.stops.isHeld(root.id); if(delivered)await recordDelivery(ctx.symphonaiBoard.store, root.id, agent.id, saved.id, 'plan', deliveredText) } catch { if(ctx.symphonaiBoard.stops.isHeld(root.id))await ctx.symphonaiBoard.stops.keep(root.id,deliveredText); /* Keep the saved plan and conclude. */ }
      turns.set(agent.session, { nudged: true, concluded: true }); exec.concludeTurn()
      return { entryId: saved.id, planId: saved.plan_id!, saved: true, delivered, ...(ctx.symphonaiBoard.stops.isHeld(root.id)?{held:true}:delivered ? {} : { error: 'Plan saved, but delivery to the Leader failed. Your turn is ending.' }) }
    },
  }))
}

// Public user-questions face at dsh-v0.2.2-rc.2; structural to avoid adding
// a runtime dependency for a service supplied by the Web profile.
interface Answer { answers: { id: string; selected: string[]; custom?: string }[] }
interface Questions {
  ask(request: { agent: Agent; signal: AbortSignal; questions: { id: string; question: string; detail?: string; options?: { label: string; description?: string }[]; intent?: { kind: 'plan-review'; approve: string; callId?: import('@deepseek-ai/dsh-tools').ToolExecution['callId'] } }[] }): Promise<Answer>
}
export function registerApprovals(ctx: Context): void {
  const active = new Map<string, Promise<NonNullable<NonNullable<Entry['plan']>['decision']>>>()
  ctx.tools.register(defineTool({
    name: 'request_approval', description: 'Ask the person to Approve, Revise with a note, or Cancel a saved plan. Only their answer to this plugin question can approve it.',
    parameters: { plan_id: field(true) },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const leader = exec.agent
      if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') throw new Error('Only the Leader requests plan approval.')
      const root = ctx.symphonaiBoard.root(leader)
      if (typeof args.plan_id !== 'string') throw new Error('plan_id is required.')
      const planId = args.plan_id
      const key = `${root.id}:${planId}`
      const store = ctx.symphonaiBoard.store
      const run = async () => {
        const snapshot = await store.read(root.id)
        const entry = snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === args.plan_id)
        if (!entry?.plan) throw new Error('Unknown plan id.')
        if (entry.plan.decision) return entry.plan.decision
        const questions = ctx.get('userQuestions') as Questions | undefined
        if (!questions) throw new Error('The user-questions service is unavailable; the plan remains unapproved.')
        const execution = await ctx.symphonaiBoard.loops.preview(leader, entry)
        const id = randomUUID()
        const result = await questions.ask({ agent: leader, signal: ctx.symphonaiBoard.stops.questionSignal(), questions: [{ id, question: `Approve plan ${entry.plan_id}?`, detail: execution.detail + '\n\n' + planText(entry), intent: { kind: 'plan-review', approve: 'Approve' }, options: [{ label: 'Approve' }, { label: 'Revise', description: 'Provide a note about what should change.' }, { label: 'Cancel' }] }] })
        const answer = result.answers[0]
        if (result.answers.length !== 1 || answer?.id !== id) throw new Error('No matching person answer was received; the plan remains unapproved.')
        const choice = answer.custom?.trim() ? 'Revise' : answer.selected.length === 1 ? answer.selected[0] : undefined
        if (!['Approve', 'Revise', 'Cancel'].includes(choice ?? '') || (choice === 'Approve' && answer.custom !== undefined)) throw new Error('No explicit approval was received; the plan remains unapproved.')
        let decision: NonNullable<NonNullable<Entry['plan']>['decision']> = { state: choice === 'Approve' ? 'approved' : choice === 'Cancel' ? 'cancelled' : 'revise', question_id: id, selected: [...answer.selected], ...(answer.custom?.trim() ? { note: answer.custom.trim() } : {}) }
        const save = async () => store.mutate(root.id, agents => {
          const current = agents.flatMap(agent => agent.entries).find(value => value.id === entry.id)
          if (!current?.plan || (current.plan.decision && current.plan.decision.question_id !== id)) throw new Error('This plan already has a person’s decision or is unavailable. Reload its saved state.')
          return { agents: agents.map(agent => ({ ...agent, entries: agent.entries.map(value => value.id === entry.id ? { ...value, plan: { ...value.plan!, decision } } : value) })), result: decision }
        })
        await save() // Revise closes the old draft immediately, even if note collection is cancelled.
        if (choice === 'Revise' && !decision.note) {
          const noteId = randomUUID()
          const noteAnswer = await questions.ask({ agent: leader, signal: ctx.symphonaiBoard.stops.questionSignal(), questions: [{ id: noteId, question: `What should change in plan ${entry.plan_id}?`, detail: 'Describe the revision for the Planner. The old plan is not approved.' }] })
          const note = noteAnswer.answers.length === 1 && noteAnswer.answers[0]?.id === noteId ? noteAnswer.answers[0].custom?.trim() : undefined
          if(note){validateSizes({note});decision = { ...decision, note }; await save()}
        }
        return decision
      }
      let pending = active.get(key)
      if (!pending) { pending = run(); active.set(key, pending) }
      try {
        const decision = await pending
        const entry = (await store.read(root.id)).agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === planId)!
        if (decision.state === 'approved' || decision.state === 'cancelled') (ctx.agentPresets.serviceFor(leader, 'planMode' as string & keyof Context) as { set(agent: Agent, active: boolean): unknown }).set(leader, false)
        const execution = decision.state === 'approved' ? await ctx.symphonaiBoard.loops.start(leader, entry) : undefined
        return { planId, ...decision, ...(execution ? { execution } : {}), ...(decision.state === 'revise' ? { next: decision.note ? `Start a new Planner turn with follows: ${args.plan_id}, including the revision note. The revised plan needs fresh approval.` : 'Revision requested without a note. Keep this plan unapproved; use the person’s existing request for any revised plan.' } : {}) }
      } finally { if (active.get(key) === pending) active.delete(key) }
    },
  }))
}
