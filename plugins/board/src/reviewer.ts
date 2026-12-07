import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readableToolInput } from './limits.js'
import { leanReview, recordDelivery } from './messages.js'
import { findingsSchema, sortFindings, type Entry } from './work.js'
import type {} from './index.js'
const latestReview = (entries: readonly Entry[]) => entries.findLast(entry => entry.review && !entry.error)
export function registerReviews(ctx: Context): void {
  const turns = new WeakMap<Agent['session'], { nudged: boolean; concluded: boolean }>()
  ctx.on('session/event', (session, event) => { if (event.type === 'turn/start') turns.set(session, { nudged: false, concluded: false }) })
  ctx.tools.guard(exec => { if (exec.agent && turns.get(exec.agent.session)?.concluded) return 'submit_review has ended this turn. Wait for the next review.' })
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    if (signal.aborted || turns.get(agent.session)?.concluded || turns.get(agent.session)?.nudged) return
    const root = ctx.symphonaiBoard.root(agent)
    const snapshot = await ctx.symphonaiBoard.store.read(root.id)
    const entry = latestReview(snapshot.agents.find(value => value.id === agent.id)?.entries ?? [])
    if (signal.aborted || !entry || entry.findings !== undefined || turns.get(agent.session)?.concluded || turns.get(agent.session)?.nudged) return
    turns.set(agent.session, { nudged: true, concluded: false })
    agent.steer({ id: randomUUID() as Parameters<Agent['steer']>[0]['id'], role: 'user', source: { kind: 'symphonai-report-nudge' }, content: [{ type: 'text', text: 'Call submit_review now. Report specific findings with evidence; an empty list means no findings.' }] })
  })
  ctx.tools.register(readableToolInput(defineTool({
    name: 'submit_review', description: 'Save findings for the latest review, deliver must-fix findings first to the Leader and end your turn. An empty list means no findings.',
    parameters: { findings: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
      spec_id: { type: 'string', required: true }, severity: { type: 'string', enum: ['must_fix', 'suggestion'], required: true }, finding: { type: 'string', required: true }, evidence: { type: 'string', required: true, description: 'Short evidence, with path:line where it helps.' },
    } } } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent || ctx.agentPresets.composedPreset(agent.ctx) !== 'reviewer') throw new Error('submit_review is available only to Reviewers.')
      const root = ctx.symphonaiBoard.root(agent)
      const findings = sortFindings(findingsSchema.parse(args.findings))
      const saved = await ctx.symphonaiBoard.store.mutate(root.id, agents => {
        const entry = latestReview(agents.find(value => value.id === agent.id)?.entries ?? [])
        if (!entry?.review_id) throw new Error('No review exists for this Reviewer.')
        if (entry.findings !== undefined) throw new Error('This review already has findings. Wait for the next review.')
        if (findings.some(finding => !entry.review!.spec_ids.includes(finding.spec_id))) throw new Error('Each finding must name one of the reviewed spec ids.')
        const completed = { ...entry, findings, ...(entry.review!.round === 2 && findings.some(finding => finding.severity === 'must_fix') ? { cap_notice: true } : {}) }
        return { agents: agents.map(value => value.id === agent.id ? { ...value, entries: value.entries.map(value => value.id === entry.id ? completed : value) } : value), result: completed }
      })
      const deliveredText = leanReview(saved)
      let delivered = false
      try {
        if (ctx.symphonaiBoard.stops.isHeld(root.id)) await ctx.symphonaiBoard.stops.keep(root.id, deliveredText)
        else
          await ctx.subagents.sendMessage(agent, root.id as Agent['id'], [{ type: 'text', text: deliveredText }], { signal: exec.signal })
        delivered = !ctx.symphonaiBoard.stops.isHeld(root.id)
        if (delivered) await recordDelivery(ctx.symphonaiBoard.store, root.id, agent.id, saved.id, 'review', deliveredText)
      } catch {
        if (ctx.symphonaiBoard.stops.isHeld(root.id))
          await ctx.symphonaiBoard.stops.keep(root.id, deliveredText) /* Preserve the review and conclude, as for reports. */
      }
      turns.set(agent.session, { nudged: true, concluded: true })
      exec.concludeTurn()
      return { entryId: saved.id, reviewId: saved.review_id!, saved: true, delivered, round: saved.review!.round, ...(ctx.symphonaiBoard.stops.isHeld(root.id)?{held:true}:delivered ? {} : { error: 'Review saved, but delivery to the Leader failed. Your turn is ending.' }) }
    },
  }), ['findings']))
}
