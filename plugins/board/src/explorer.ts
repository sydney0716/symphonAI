import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { validateSizes } from './limits.js'
import { leanAnswer, recordDelivery } from './messages.js'
import { answerSchema, answerText, type Entry } from './work.js'
import type {} from './index.js'

const latestQuestion = (entries: readonly Entry[]) => entries.findLast(entry => entry.question !== undefined && entry.error === undefined)
export function registerAnswers(ctx: Context): void {
  const turns = new WeakMap<Agent['session'], { nudged: boolean; concluded: boolean }>()
  ctx.on('session/event', (session, event) => { if (event.type === 'turn/start') turns.set(session, { nudged: false, concluded: false }) })
  ctx.tools.guard(exec => {
    if (exec.agent && turns.get(exec.agent.session)?.concluded) return 'submit_answer has ended this turn. Wait for the next question.'
  })
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    if (signal.aborted || turns.get(agent.session)?.concluded || turns.get(agent.session)?.nudged) return
    const root = ctx.symphonaiBoard.root(agent)
    const saved = await ctx.symphonaiBoard.store.read(root.id)
    const entry = latestQuestion(saved.agents.find(value => value.id === agent.id)?.entries ?? [])
    if (signal.aborted || !entry || entry.answer || turns.get(agent.session)?.concluded || turns.get(agent.session)?.nudged) return
    turns.set(agent.session, { nudged: true, concluded: false })
    agent.steer({ id: randomUUID() as Parameters<Agent['steer']>[0]['id'], role: 'user', source: { kind: 'symphonai-report-nudge' },
      content: [{ type: 'text', text: 'Call submit_answer now. If you could not answer the question, explain what you found and what remains uncertain.' }] })
  })
  ctx.tools.register(defineTool({
    name: 'submit_answer', description: 'Save your answer to the latest question, deliver it to the Leader, and end your turn.',
    parameters: { answer: { type: 'string', required: true, description: 'At most 4000 characters. Lead with the answer.' }, references: { type: 'array', items: { type: 'string' }, description: 'Optional references, each one path:line on a single line.' } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent || ctx.agentPresets.composedPreset(agent.ctx) !== 'explorer') throw new Error('submit_answer is available only to Explorers.')
      const root = ctx.symphonaiBoard.root(agent)
      validateSizes(args)
      const answer = answerSchema.parse(args)
      const saved = await ctx.symphonaiBoard.store.mutate(root.id, agents => {
        const entry = latestQuestion(agents.find(value => value.id === agent.id)?.entries ?? [])
        if (!entry?.question_id) throw new Error('No question exists for this Explorer.')
        if (entry.answer) throw new Error('This question already has an answer. Wait for the next question.')
        return { agents: agents.map(value => value.id === agent.id ? { ...value, entries: value.entries.map(value => value.id === entry.id ? { ...value, answer } : value) } : value), result: entry }
      })
      const deliveredText = leanAnswer(saved.question_id!, answer)
      let delivered = false
      try {
        if(ctx.symphonaiBoard.stops.isHeld(root.id))await ctx.symphonaiBoard.stops.keep(root.id,deliveredText);else await ctx.subagents.sendMessage(agent, root.id as Agent['id'], [{ type: 'text', text: deliveredText }], { signal: exec.signal })
        delivered = !ctx.symphonaiBoard.stops.isHeld(root.id)
        if(delivered)await recordDelivery(ctx.symphonaiBoard.store, root.id, agent.id, saved.id, 'answer', deliveredText)
      } catch { if(ctx.symphonaiBoard.stops.isHeld(root.id))await ctx.symphonaiBoard.stops.keep(root.id,deliveredText); /* Keep the saved answer and conclude, as for submit_report. */ }
      turns.set(agent.session, { nudged: true, concluded: true })
      exec.concludeTurn()
      return { entryId: saved.id, questionId: saved.question_id!, saved: true, delivered, ...(ctx.symphonaiBoard.stops.isHeld(root.id)?{held:true}:delivered ? {} : { error: 'Answer saved, but delivery to the Leader failed. Your turn is ending.' }) }
    },
  }))
}
