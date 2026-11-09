import { z } from 'zod'
export const WORK_ROUTE = '/symphonai/work'
const text = z.string().trim().min(1).max(20000)
const optionalText = z.preprocess(value => typeof value === 'string' && value.trim() === '' ? undefined : value, text.optional())
export const specSchema = z.object({
  description: z.string().trim().min(1).max(200),
  goal: text, scope: text, acceptance_criteria: text,
  context: optionalText, contract: optionalText, validation: optionalText, cwd: z.string().min(1).max(4096).optional(),
})
export const reportSchema = z.object({ outcome: z.enum(['completed', 'failed']), summary: text, changed_files: z.array(z.string().min(1).max(4096)).max(256), validation: text, acceptance_criteria: text, risks_and_notes: optionalText })
export const entrySchema = z.object({
  id: z.string().uuid(), spec_id: z.string().regex(/^S[1-9]\d{0,8}(?:F[1-9]\d{0,8})?$/).optional(), follows: z.string().max(32).optional(), spec: specSchema.optional(), follow_up: text.optional(),
  notes: z.array(z.object({ id: z.string().uuid(), text, error: z.string().max(1000).optional() })).max(256).optional(),
  report: reportSchema.extend({ outcome: z.enum(['completed', 'failed']).default('completed') }).optional(), unformatted: z.string().max(20000).optional(), error: z.string().max(1000).optional(), stop_reason: z.string().max(100).optional(),
}).refine(value => (value.spec === undefined) !== (value.follow_up === undefined), 'Entry needs a spec or follow-up.')
export const fileSchema = z.object({ version: z.literal(1), agents: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/), label: z.string().max(200), number: z.number().int().min(1).max(256).optional(), entries: z.array(entrySchema).max(256) })).max(256) }).superRefine((value, context) => {
  const agents = new Set<string>(), entries = new Set<string>(), specs = new Set<string>()
  for (const agent of value.agents) {
    if (agents.has(agent.id)) context.addIssue({ code: 'custom', message: 'Duplicate agent id.' })
    agents.add(agent.id)
    for (const entry of agent.entries) {
      if (entries.has(entry.id)) context.addIssue({ code: 'custom', message: 'Duplicate entry id.' })
      entries.add(entry.id)
      if (entry.spec_id !== undefined) {
        if (specs.has(entry.spec_id)) context.addIssue({ code: 'custom', message: 'Duplicate spec id.' })
        specs.add(entry.spec_id)
      }
    }
  }
})
export type Spec = z.infer<typeof specSchema>
export type Report = z.infer<typeof reportSchema>
export type Entry = z.infer<typeof entrySchema>
export type WorkAgent = z.infer<typeof fileSchema>['agents'][number]
export type BoardSnapshot = z.infer<typeof fileSchema> & { error?: string }
export const sections = [['goal', 'Goal'], ['scope', 'Scope'], ['context', 'Context'], ['contract', 'Contract'], ['acceptance_criteria', 'Acceptance criteria'], ['validation', 'Validation']] as const
export function prompt(spec: Spec, reused = false): string {
  return (reused ? 'This is a new spec. Your earlier work in this conversation is context only.\n\n' : '') + sections.filter(([key]) => spec[key]).map(([key, title]) => `## ${title}\n\n${spec[key]}`).join('\n\n') + '\n\nFinish by calling submit_report with the required report sections; it ends your turn.'
}

export function reportText(report: Report): string {
  return `## Outcome\n\n${report.outcome}\n\n## Summary\n\n${report.summary}\n\n## Changed files\n\n${report.changed_files.length ? report.changed_files.map(file => `- ${file}`).join('\n') : 'None.'}\n\n## Validation\n\n${report.validation}\n\n## Acceptance criteria\n\n${report.acceptance_criteria}${report.risks_and_notes ? `\n\n## Risks and notes\n\n${report.risks_and_notes}` : ''}`
}

/** Called only inside the store's serialized transaction; old entries stay id-less. */
export function nextSpecId(agents: readonly WorkAgent[], follows: string): string {
  const ids = agents.flatMap(agent => agent.entries.flatMap(entry => entry.spec_id ? [entry.spec_id] : []))
  if (follows !== 'new' && !ids.includes(follows)) throw new Error(`Unknown spec ${follows}. Use new or one of the spec ids: ${ids.join(', ') || 'none'}.`)
  const base = follows === 'new' ? undefined : follows.split('F')[0]
  if (base) return `${base}F${1 + Math.max(0, ...ids.filter(id => id.startsWith(`${base}F`)).map(id => Number(id.split('F')[1])))}`
  return `S${1 + Math.max(0, ...ids.map(id => Number(id.slice(1).split('F')[0])))}`
}
