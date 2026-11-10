import { z } from 'zod'
export const WORK_ROUTE = '/symphonai/work'
const text = z.string().trim().min(1).max(20000)
const optionalText = z.preprocess(value => typeof value === 'string' && value.trim() === '' ? undefined : value, text.optional())
const commonSpec = { description: z.string().trim().min(1).max(200), goal: text, context: optionalText, contract: optionalText, cwd: z.string().min(1).max(4096).optional() }
const list = z.array(text).max(256).refine(items => items.join('\n').length <= 20000, 'List exceeds 20,000 characters.')
export const specSchema = z.object({ ...commonSpec, edit: text, do_not_touch: optionalText, acceptance_criteria: list.min(1), checks: list.optional() })
const legacySpecSchema = z.object({ ...commonSpec, scope: text, acceptance_criteria: text, validation: optionalText })
const evidence = z.string().trim().min(1).max(2000).refine(value => !/[\r\n\u2028\u2029]/.test(value), 'Evidence must be one line.')
const criterion = z.object({ number: z.number().int(), met: z.boolean(), evidence })
const check = z.object({ number: z.number().int(), passed: z.boolean(), evidence })
const commonReport = { summary: text, changed_files: z.array(z.string().min(1).max(4096)).max(256), risks_and_notes: optionalText }
export const reportSchema = z.object({ ...commonReport, criteria: z.array(criterion).max(256), checks: z.array(check).max(256).optional() })
const numberedReportSchema = reportSchema.transform(report => ({ ...report, outcome: report.criteria.some(value => !value.met) || report.checks?.some(value => !value.passed) ? 'failed' as const : 'completed' as const }))
const legacyReportSchema = z.object({ ...commonReport, outcome: z.enum(['completed', 'failed']).default('completed'), validation: text, acceptance_criteria: text })
export const entrySchema = z.object({
  id: z.string().uuid(), spec_id: z.string().regex(/^S[1-9]\d{0,8}(?:F[1-9]\d{0,8})?$/).optional(), follows: z.string().max(32).optional(), spec: z.union([specSchema, legacySpecSchema]).optional(), follow_up: text.optional(),
  notes: z.array(z.object({ id: z.string().uuid(), text, error: z.string().max(1000).optional() })).max(256).optional(),
  report: z.union([numberedReportSchema, legacyReportSchema]).optional(), unformatted: z.string().max(20000).optional(), error: z.string().max(1000).optional(), stop_reason: z.string().max(100).optional(),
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
export type Spec = z.infer<typeof specSchema> | z.infer<typeof legacySpecSchema>
export type Report = z.infer<typeof numberedReportSchema> | z.infer<typeof legacyReportSchema>
export type Entry = z.infer<typeof entrySchema>
export type WorkAgent = z.infer<typeof fileSchema>['agents'][number]
export type BoardSnapshot = z.infer<typeof fileSchema> & { error?: string }
export function criteriaFor(spec: Spec): string[] { return typeof spec.acceptance_criteria === 'string' ? [spec.acceptance_criteria] : spec.acceptance_criteria }
export function checksFor(spec: Spec): string[] { return 'edit' in spec ? spec.checks ?? [] : spec.validation ? [spec.validation] : [] }
export function completeReport(raw: unknown, spec: Spec): z.infer<typeof numberedReportSchema> {
  const input = raw as { criteria?: unknown; checks?: unknown }
  const exact = (name: string, value: unknown, count: number) => {
    const items = Array.isArray(value) ? value as { number?: number }[] : undefined
    const expected = Array.from({ length: count }, (_, index) => index + 1)
    if (items?.length !== count && !(value === undefined && count === 0)
      || new Set(items?.map(item => item?.number)).size !== count
      || items?.some(item => !expected.includes(item?.number ?? NaN))) throw new Error(`${name}: expected exactly ${expected.join(', ') || 'no entries'} (one result per number).`)
  }
  exact('criteria', input.criteria, criteriaFor(spec).length)
  exact('checks', input.checks, checksFor(spec).length)
  const parsed = reportSchema.parse(raw)
  return numberedReportSchema.parse({ ...parsed, criteria: [...parsed.criteria].sort((a, b) => a.number - b.number), ...(parsed.checks ? { checks: [...parsed.checks].sort((a, b) => a.number - b.number) } : {}) })
}
const numbered = (items: readonly string[]) => items.map((item, index) => `${index + 1}. ${item}`).join('\n')
export function prompt(spec: Spec, reused = false): string {
  const scope = 'edit' in spec ? `Edit only: ${spec.edit}${spec.do_not_touch ? `\nDo not touch: ${spec.do_not_touch}` : ''}` : spec.scope
  const sections = [['Goal', spec.goal], ['Scope', scope], ['Context', spec.context], ['Contract', spec.contract],
    ['Acceptance criteria', numbered(criteriaFor(spec))], ['Checks', numbered(checksFor(spec))]]
  return (reused ? 'This is a new spec. Your earlier work in this conversation is context only.\n\n' : '') + sections.filter(([, body]) => body).map(([title, body]) => `## ${title}\n${body}`).join('\n\n')
}
export function reportText(report: Report): string {
  const results = 'criteria' in report
    ? `## Acceptance criteria\n\n${report.criteria.map(item => `${item.number}. ${item.met ? '✓' : '✗'} ${item.evidence}`).join('\n')}${report.checks?.length ? `\n\n## Checks\n\n${report.checks.map(item => `${item.number}. ${item.passed ? '✓' : '✗'} ${item.evidence}`).join('\n')}` : ''}`
    : `## Acceptance criteria\n\n${report.acceptance_criteria}\n\n## Validation\n\n${report.validation}`
  return `## Outcome\n\n${report.outcome}\n\n${results}\n\n## Summary\n\n${report.summary}\n\n## Changed files\n\n${report.changed_files.length ? report.changed_files.map(file => `- ${file}`).join('\n') : 'None.'}${report.risks_and_notes ? `\n\n## Risks and notes\n\n${report.risks_and_notes}` : ''}`
}

/** Called only inside the store's serialized transaction; old entries stay id-less. */
export function nextSpecId(agents: readonly WorkAgent[], follows: string): string {
  const ids = agents.flatMap(agent => agent.entries.flatMap(entry => entry.spec_id ? [entry.spec_id] : []))
  if (follows !== 'new' && !ids.includes(follows)) throw new Error(`Unknown spec ${follows}. Use new or one of the spec ids: ${ids.join(', ') || 'none'}.`)
  const base = follows === 'new' ? undefined : follows.split('F')[0]
  if (base) return `${base}F${1 + Math.max(0, ...ids.filter(id => id.startsWith(`${base}F`)).map(id => Number(id.split('F')[1])))}`
  return `S${1 + Math.max(0, ...ids.map(id => Number(id.slice(1).split('F')[0])))}`
}
