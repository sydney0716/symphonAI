import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { fullSpec, fullReport, recordDelivery } from './messages.js'
import { prompt, workAgents } from './work.js'
import type {} from './index.js'
export function registerReads(ctx: Context): void {
  for (const name of ['read_spec', 'read_report'] as const) ctx.tools.register(defineTool({
    name, description: `Read full saved ${name === 'read_spec' ? 'work, draft or shared plan' : 'report, answer, findings or plan'} by S/Q/R/P id, including P1.2. Reads only this Leader's work store. Implementers and Explorers can read only their own ids.`,
    parameters: { id: { type: 'string', required: true } }, isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('Read tools require a work agent.')
      const root = ctx.symphonaiBoard.root(exec.agent)
      const snapshot = await ctx.symphonaiBoard.store.read(root.id)
      const draftMatch = /^(P[1-9]\d{0,8})\.([1-9]\d{0,2})$/.exec(args.id)
      const owner = workAgents(snapshot).find(agent => agent.entries.some(entry => (entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id) === (draftMatch?.[1] ?? args.id) || (!draftMatch && entry.id === args.id)))
      const entry = owner?.entries.find(entry => (entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id) === (draftMatch?.[1] ?? args.id) || (!draftMatch && entry.id === args.id))
      if (!entry) throw new Error('Unknown work id.')
      const measured = async (text: string, agentId = owner!.id, entryId = entry.id) => {
        try { await recordDelivery(ctx.symphonaiBoard.store, root.id, agentId, entryId, 'read', text) } catch { /* Reading must succeed even when measurement cannot be saved. */ }
        return text
      }
      const preset = ctx.agentPresets.composedPreset(exec.agent.ctx)
      const restricted = preset === 'implementer' || preset === 'explorer'
      if (draftMatch) {
        const draft = entry.plan?.drafts[Number(draftMatch[2]) - 1]
        if (!draft) throw new Error('Unknown draft id.')
        const sentOwner = draft.sent_as ? snapshot.agents.find(agent => agent.entries.some(entry => entry.spec_id === draft.sent_as)) : undefined
        if (restricted && sentOwner?.id !== exec.agent.id) throw new Error('You can read only your own conversation’s work ids.')
        const sent = sentOwner?.entries.find(entry => entry.spec_id === draft.sent_as)
        if (name === 'read_report') return sent ? measured(fullReport(sent), sentOwner!.id, sent.id) : measured('Draft has not been sent; no report yet.')
        return measured(`${entry.plan?.shared ? `## Shared (${entry.plan_id})\n${entry.plan.shared}\n\n` : ''}${prompt(draft, args.id).replace(/^Spec /, 'Draft ')}\nAfter: ${draft.after?.join(', ') || 'none'}${draft.cwd ? `\nDirectory: ${draft.cwd}` : ''}${draft.agent_id ? `\nAgent: ${draft.agent_id}` : ''}`)
      }
      if (restricted && owner?.id !== exec.agent.id) throw new Error('You can read only your own conversation’s work ids.')
      return measured(name === 'read_spec' ? fullSpec(entry, snapshot.agents) + (entry.notes?.length ? `\n\n## Notes\n${entry.notes.map(note => `${note.id}: ${note.text}${note.error ? ` (${note.error})` : ''}`).join('\n\n')}` : '') : fullReport(entry))
    },
  }))
}
