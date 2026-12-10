import { z } from 'zod'
import { runCheck, type CheckShell } from './check-runner.js'
import { validateSizes, shorten } from './limits.js'
export const WORK_ROUTE = '/symphonai/work'
export const REQUEST_LIMIT = 20000
export const quoteRequest = (request: string) => `## Request\n> ${request.replace(/\n/g, '\n> ')}`
const text = z.string().trim().min(1).max(20000)
export const setupCommandSchema = text
const optionalText = z.preprocess(value => typeof value === 'string' && value.trim() === '' ? undefined : value, text.optional())
const commonSpec = { description: text, goal: text, context: optionalText, contract: optionalText, cwd: z.string().min(1).max(4096).optional() }
const list = z.array(text).max(256).refine(items => items.join('\n').length <= 20000, 'List exceeds 20,000 characters.')
const scopeError = 'edit must name the files or folders this spec may change; mark new files, for example primes.py (new).'
const checksError = 'Give checks, or a no_checks reason when verification cannot be run.'
const savedSpecSchema = z.object({ ...commonSpec, edit: z.string().trim().max(20000), do_not_touch: optionalText, acceptance_criteria: list.min(1), checks: list.optional(), no_checks: z.string().optional() })
export const specSchema = savedSpecSchema.extend({
  edit: text,
  checks: list.optional(),
  no_checks: optionalText,
}).refine(value => Boolean(value.checks?.length || value.no_checks), checksError)
export function parseSpec(raw: unknown, parent?: Spec): z.infer<typeof specSchema> {
  validateSizes(raw)
  if (parent && raw && typeof raw === 'object') raw = { description: parent.description, edit: 'edit' in parent ? parent.edit : parent.scope, do_not_touch: 'edit' in parent ? parent.do_not_touch : undefined, context: parent.context, ...raw }
  const value = raw as { edit?: unknown; checks?: unknown; no_checks?: unknown }
  if (typeof value.edit !== 'string' || !value.edit.trim()) throw new Error(scopeError)
  const result = specSchema.safeParse(raw)
  if (!result.success) {
    if (result.error.issues.some(issue => issue.path[0] === 'edit')) throw new Error(scopeError)
    if (result.error.issues.some(issue => issue.path.length === 0 || issue.path[0] === 'checks' || issue.path[0] === 'no_checks')) throw new Error(checksError)
    throw result.error
  }
  return result.data
}
export const draftSchema = specSchema.and(z.object({ after: z.array(z.number().int().min(1).max(256)).max(256).transform(values => [...new Set(values)]).optional(), agent_id: z.string().min(1).max(200).optional() }))
export const planInputSchema = z.object({ summary: text, outcome: text, verification: text, setup: setupCommandSchema.optional(), assumptions: list.optional(), drafts: z.array(draftSchema).min(1).max(256) }).superRefine((plan, ctx) => {
  for (const [index, draft] of plan.drafts.entries()) {
    const after = draft.after ?? []
    if (after.some(number => number > plan.drafts.length || number === index + 1)) ctx.addIssue({ code: 'custom', message: `Draft ${index + 1} has invalid dependencies.` })
  }
  const visiting = new Set<number>(), visited = new Set<number>()
  const visit = (number: number): boolean => {
    if (visiting.has(number)) return false
    if (visited.has(number)) return true
    visiting.add(number)
    for (const dependency of plan.drafts[number - 1]?.after ?? []) if (!visit(dependency)) return false
    visiting.delete(number); visited.add(number); return true
  }
  if (plan.drafts.some((_, index) => !visit(index + 1))) ctx.addIssue({ code: 'custom', message: 'Draft dependencies must not contain a cycle.' })
})
const decisionSchema = z.object({ state: z.enum(['approved', 'revise', 'cancelled']), question_id: z.string(), selected: z.array(z.string()), note: z.string().max(20000).optional() })
const savedPlanSchema = z.object({
  summary: text,
  outcome: optionalText,
  verification: optionalText,
  setup: setupCommandSchema.optional(),
  shared: optionalText,
  assumptions: list.optional(),
  drafts: z
    .array(
      savedSpecSchema.extend({
        after: z.array(z.number().int()).optional(),
        agent_id: z.string().optional(),
        sent_as: z.string().optional(),
      }),
    )
    .min(1)
    .max(256),
  decision: decisionSchema.optional(),
})
export const planningSchema = z.object({ goal: text, context: optionalText })
const legacySpecSchema = z.object({ ...commonSpec, scope: z.string().trim().max(20000), acceptance_criteria: text, validation: optionalText })
const evidence = text
export const questionSchema = z.object({ question: text, context: optionalText })
export const answerSchema = z.object({ answer: text, references: list.optional() })
export const reviewRequestSchema = z.object({ spec_ids: list.min(1).refine(ids => ids.every(id => /^S[1-9]\d{0,8}(?:F[1-9]\d{0,8})?$/.test(id)), 'Give spec ids to review.').transform(ids => [...new Set(ids)]), context: optionalText })
export const findingsSchema = z.array(z.object({ spec_id: z.string(), severity: z.enum(['must_fix', 'suggestion']), finding: text, evidence })).max(256)
export const sortFindings = <T extends { severity: 'must_fix' | 'suggestion' }>(findings: readonly T[]): T[] => [...findings].sort((a, b) => Number(b.severity === 'must_fix') - Number(a.severity === 'must_fix'))
const criterion = z.object({ number: z.number().int(), met: z.boolean(), evidence })
const check = z.object({ number: z.number().int(), passed: z.boolean(), evidence })
const commonReport = { summary: text, changed_files: z.array(z.string().min(1).max(4096)).max(256), risks_and_notes: optionalText }
export const reportSchema = z.object({ ...commonReport, criteria: z.array(criterion).max(256) })
const claimedReportSchema = reportSchema.extend({ checks: z.array(check).max(256).optional() })
export const systemCheckSchema = z.object({ number: z.number().int(), source: z.literal('system'), command: text, passed: z.boolean(), exit_code: z.number().int().nullable(), timed_out: z.boolean(), aborted: z.boolean(), output: z.string().max(4000) })
export type SystemCheck = z.infer<typeof systemCheckSchema>
const systemReportSchema = reportSchema.extend({ checks: z.array(systemCheckSchema) }).transform(report => ({ ...report, outcome: report.criteria.some(value => !value.met) || report.checks.some(value => !value.passed) ? 'failed' as const : 'completed' as const }))
const numberedReportSchema = claimedReportSchema.transform(report => ({ ...report, outcome: report.criteria.some(value => !value.met) || report.checks?.some(value => !value.passed) ? 'failed' as const : 'completed' as const }))
const legacyReportSchema = z.object({ ...commonReport, outcome: z.enum(['completed', 'failed']).default('completed'), validation: text, acceptance_criteria: text })
const phaseLinkSchema = z.object({ project: z.string(), key: z.number().int().positive(), title: z.string().optional(), gives: z.string().optional() })
export type PhaseLink = z.infer<typeof phaseLinkSchema>

function phaseRecord(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input
  const record = input as { phase?: { key?: unknown; id?: unknown }; goal?: { id?: unknown } }
  if (record.phase && record.phase.key === undefined && typeof record.phase.id === 'number') {
    return { ...record, phase: { ...record.phase, key: record.phase.id } }
  }
  const legacyId = record.goal?.id
  if (record.phase !== undefined || typeof legacyId !== 'string' || !/^G[1-9]\d*$/u.test(legacyId)) return input
  return { ...record, phase: { ...record.goal, key: Number(legacyId.slice(1)) } }
}
export const entrySchema = z.preprocess(
  phaseRecord,
  z
    .object({
      phase: phaseLinkSchema.optional(),
      created_at: z.number().optional(),
      id: z.string().uuid(),
      resolving: z.boolean().optional(),
      continuing: z.boolean().optional(),
      stopped: z.boolean().optional(),
      integrating: z.boolean().optional(),
      request_source: z.string().optional(),
      worktree: z.string().optional(),
      setup_result: z.object({ failure: z.string().max(500).optional() }).optional(),
      work_branch: z.string().optional(),
      worktree_removed: z.boolean().optional(),
      commit: z.string().optional(),
      integration: z.enum(['pending', 'done', 'conflict']).optional(),
      request: z.string().max(REQUEST_LIMIT).optional(),
      request_changed: z.boolean().optional(),
      own_fields: z.array(z.string()).optional(),
      deliveries: z.array(z.object({ kind: z.string(), characters: z.number().int().min(0) })).optional(),
      plan_id: z
        .string()
        .regex(/^P[1-9]\d{0,8}$/)
        .optional(),
      planning: planningSchema.optional(),
      plan: savedPlanSchema.optional(),
      draft_id: z.string().max(32).optional(),
      batch_id: z.string().max(256).optional(),
      review_id: z
        .string()
        .regex(/^R[1-9]\d{0,8}$/)
        .optional(),
      review: reviewRequestSchema.extend({ round: z.number().int().min(1).max(2), automatic: z.boolean() }).optional(),
      findings: findingsSchema.optional(),
      cap_notice: z.boolean().optional(),
      question_id: z
        .string()
        .regex(/^Q[1-9]\d{0,8}$/)
        .optional(),
      question: questionSchema.optional(),
      answer: answerSchema.optional(),
      spec_id: z
        .string()
        .regex(/^S[1-9]\d{0,8}(?:F[1-9]\d{0,8})?$/)
        .optional(),
      follows: z.string().max(32).optional(),
      spec: z.union([savedSpecSchema, legacySpecSchema]).optional(),
      follow_up: text.optional(),
      notes: z
        .array(z.object({ id: z.string().uuid(), text, error: z.string().max(1000).optional() }))
        .max(256)
        .optional(),
      check_results: z.array(systemCheckSchema).optional(),
      report: z.union([systemReportSchema, numberedReportSchema, legacyReportSchema]).optional(),
      unformatted: z.string().max(20000).optional(),
      error: z.string().max(1000).optional(),
      stop_reason: z.string().max(100).optional(),
    })
    .refine(
      value =>
        [value.spec, value.question, value.review, value.planning, value.follow_up].filter(item => item !== undefined).length === 1 &&
        (value.answer === undefined || value.question !== undefined) &&
        (value.findings === undefined || value.review !== undefined) &&
        (value.plan === undefined || value.planning !== undefined),
      'Entry needs exactly one spec, question or legacy follow-up; answers need a question.',
    ),
)

export const queueSchema = z.object({
  id: z.string().uuid(),
  work_id: z.string(),
  role: z.enum(['implementer', 'explorer', 'reviewer', 'planner']),
  entry: entrySchema,
  args: z.record(z.string(), z.unknown()),
  reason: z.string(),
  queued_at: z.number(),
  target_agent: z.string().optional(),
  state: z.enum(['queued', 'held', 'delivered', 'blocked', 'removed']),
})
export type QueueItem = z.infer<typeof queueSchema>
export const phaseRunSchema = z.preprocess(
  phaseRecord,
  z.object({
    phase: phaseLinkSchema.optional(),
    id: z.string(),
    finished_at: z.number().optional(),
    plan_id: z.string(),
    repo: z.string(),
    branch: z.string(),
    base: z.string(),
    integration_path: z.string(),
    batch_id: z.string(),
    original_batch: z.string(),
    state: z.enum(['running', 'needs_attention', 'checking', 'awaiting_decision', 'kept', 'discarded', 'cancelled', 'paused']),
    creation_pending: z.boolean().optional(),
    initial_queued: z.boolean().optional(),
    paused_from: z.enum(['running', 'checking']).optional(),
    decision_pending: z.boolean().optional(),
    cancel_requested: z.boolean().optional(),
    resumed: z.boolean().optional(),
    unknown_worktrees: z.array(z.string()).optional(),
    final_checks: z
      .array(
        z.object({
          spec_id: z.string(),
          command: z.string(),
          exit_code: z.number().nullable(),
          output: z.string().max(500),
          passed: z.boolean(),
        }),
      )
      .optional(),
    decision: z.enum(['Keep', 'Discard']).optional(),
    left: z.boolean().optional(),
    merged: z.object({ into: z.string(), commit: z.string(), time: z.number(), branch_deleted: z.boolean().optional() }).optional(),
    question_id: z.string().optional(),
    reason: z.string().optional(),
    conflict_spec: z.string().optional(),
    conflict_files: z.array(z.string()).optional(),
    warnings: z.array(z.string()).optional(),
  }),
)

export type PhaseRun = z.infer<typeof phaseRunSchema>

function convertWork(input: unknown): unknown {
  const record = phaseRecord(input)
  if (!record || typeof record !== 'object') return record
  const saved = record as Record<string, unknown>
  const stop = saved.stop as { loops?: { id: string; state: string }[] } | undefined
  const legacy = Array.isArray(saved.loops) ? saved.loops : undefined
  if (!legacy && !Array.isArray(stop?.loops)) {
    const { phases } = saved
    return phases && typeof phases === 'object' && !Array.isArray(phases)
      ? { ...saved, phaseRuns: Object.values(phases) } : record
  }
  const byId = new Map<string, PhaseRun>()
  const byKey = new Map<string, PhaseRun>()
  for (const raw of legacy ?? []) {
    const old = phaseRunSchema.parse(raw)
    if (!/^L[1-9]\d*$/u.test(old.id)) throw new Error('Invalid legacy branch record.')
    const id = `phase-${old.plan_id}`
    const phaseRun = { ...old, id, batch_id: `${old.original_batch}/${id}` }
    byId.set(old.id, phaseRun)
    byKey.set(phaseRun.phase ? String(phaseRun.phase.key) : id, phaseRun)
  }
  const entry = (value: unknown) => {
    if (!value || typeof value !== 'object') return value
    const { loop_id, ...rest } = value as Record<string, unknown>
    const phaseRun = typeof loop_id === 'string' ? byId.get(loop_id) : undefined
    return phaseRun ? { ...rest, phase: phaseRun.phase ?? rest.phase, batch_id: phaseRun.batch_id } : rest
  }
  const agents = Array.isArray(saved.agents) ? saved.agents.map(owner => ({ ...owner,
    entries: Array.isArray(owner?.entries) ? owner.entries.map(entry) : owner?.entries })) : saved.agents
  const queue = Array.isArray(saved.queue) ? saved.queue.map(item => ({ ...item, entry: entry(item?.entry) })) : saved.queue
  const phaseRuns = [...byKey.values()]
  return { ...saved, agents, queue, phaseRuns, stop: stop && { ...stop,
    phaseRuns: stop.loops?.flatMap(item => {
      const phaseRun = byId.get(item.id)
      return phaseRun ? [{ ...item, id: phaseRun.id }] : []
    }) ?? [],
  } }
}

export const fileSchema = z.preprocess(
  convertWork,
  z
    .object({
      phase: phaseLinkSchema.optional(),
      version: z.literal(1),
      preview: z
        .object({
          target: z.string().max(8192),
          request: z.string().uuid().optional(),
          source: z
            .discriminatedUnion('kind', [
              z.object({ kind: z.literal('file'), file: z.string().max(8192) }),
              z.object({ kind: z.literal('launch'), name: z.string().max(120) }),
            ])
            .optional(),
        })
        .optional(),
      stop: z
        .object({
          active: z.boolean(),
          time: z.number(),
          interrupted: z.array(z.string()),
          names: z.array(z.string()).optional(),
          agents: z.array(z.string()),
          queued: z.number(),
          phaseRuns: z.array(z.object({ id: z.string(), state: z.enum(['running', 'checking']) })),
          notice_due: z.boolean(),
        })
        .optional(),
      held_messages: z.array(z.object({ id: z.string(), time: z.number(), text: z.string() })).optional(),
      queue: z.array(queueSchema).optional(),
      phaseRuns: z.array(phaseRunSchema).optional(),
      agents: z
        .array(
          z.object({
            id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/),
            label: z.string().max(200),
            role: z.enum(['leader', 'implementer', 'explorer', 'reviewer', 'planner']).optional(),
            model: z.object({ provider: z.string(), model: z.string(), name: z.string(), providerName: z.string() }).optional(),
            number: z.number().int().min(1).max(256).optional(),
            entries: z.array(entrySchema).max(256),
          }),
        )
        .max(256),
    })
    .superRefine((value, context) => {
      const agents = new Set<string>(),
        entries = new Set<string>(),
        specs = new Set<string>()
      for (const agent of value.agents) {
        if (agents.has(agent.id)) context.addIssue({ code: 'custom', message: 'Duplicate agent id.' })
        agents.add(agent.id)
        for (const entry of agent.entries) {
          if (entries.has(entry.id)) context.addIssue({ code: 'custom', message: 'Duplicate entry id.' })
          entries.add(entry.id)
          const workId = entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id
          if (workId !== undefined) {
            if (specs.has(workId)) context.addIssue({ code: 'custom', message: 'Duplicate spec id.' })
            specs.add(workId)
          }
        }
      }
    }),
)
export type Spec = z.infer<typeof savedSpecSchema> | z.infer<typeof legacySpecSchema>
export type Report = z.infer<typeof systemReportSchema> | z.infer<typeof numberedReportSchema> | z.infer<typeof legacyReportSchema>
export type Entry = z.infer<typeof entrySchema>
export type WorkAgent = z.infer<typeof fileSchema>['agents'][number]
export type BoardSnapshot = z.infer<typeof fileSchema> & { error?: string }
export const isPhaseSpec = (entry?: Pick<Entry, 'batch_id'>) => /\/phase-P[1-9]\d*$/u.test(entry?.batch_id ?? '')
export function phaseRunFor(snapshot: BoardSnapshot, entry?: Pick<Entry, 'batch_id'>) {
  return entry?.batch_id ? snapshot.phaseRuns?.find(phaseRun => phaseRun.batch_id === entry.batch_id) : undefined
}
export function workAgents(snapshot: BoardSnapshot): WorkAgent[] { return [...snapshot.agents, ...(snapshot.queue ?? []).filter(item => item.state !== 'delivered').map(item => ({ id: item.target_agent ?? `waiting-${item.id}`, label: 'Waiting', role: item.role, entries: [item.entry] }))] }
export function criteriaFor(spec: Spec): string[] { return typeof spec.acceptance_criteria === 'string' ? [spec.acceptance_criteria] : spec.acceptance_criteria }
export function checksFor(spec: Spec): string[] { return 'edit' in spec ? spec.checks ?? [] : [] }
export function completeReport(raw: unknown, spec: Spec): z.infer<typeof reportSchema> {
  validateSizes(raw, true)
  const input = raw as { criteria?: unknown; checks?: unknown }
  const exact = (name: string, value: unknown, count: number) => {
    const items = Array.isArray(value) ? value as { number?: number }[] : undefined
    const expected = Array.from({ length: count }, (_, index) => index + 1)
    if (items?.length !== count && !(value === undefined && count === 0)
      || new Set(items?.map(item => item?.number)).size !== count
      || items?.some(item => !expected.includes(item?.number ?? NaN))) throw new Error(`${name}: expected exactly ${expected.join(', ') || 'no entries'} (one result per number).`)
  }
  exact('criteria', input.criteria, criteriaFor(spec).length)
  const parsed = reportSchema.parse(raw)
  return { ...parsed, criteria: [...parsed.criteria].sort((a, b) => a.number - b.number) }
}
export const numbered = (items: readonly string[]) => items.map((item, index) => `${index + 1}. ${item}`).join('\n')
export function specSections(spec: Spec) {
  const scope = 'edit' in spec ? `Edit only: ${spec.edit}${spec.do_not_touch ? `\nDo not touch: ${spec.do_not_touch}` : ''}` : spec.scope
  const fields = [['Goal', spec.goal], ['Scope', scope], ['Context', spec.context], ['Contract', spec.contract]]
  return { fields, criteria: criteriaFor(spec), checks: numbered(checksFor(spec)), notes: 'edit' in spec ? spec.no_checks : undefined }
}
export function prompt(spec: Spec, specId: string, reused = false, follows?: string): string {
  const { fields, criteria, checks, notes } = specSections(spec)
  const sections = [...fields, ['Acceptance criteria', numbered(criteria)], ['Check notes', checks && notes],
    ['Checks', checks || (notes ? `No checks: ${notes}` : '')]]
  const header = follows && follows !== 'new' ? `Follow-up to ${follows} (${specId}). Continue from your earlier work on ${follows}.` : reused ? `New spec ${specId}. Your earlier work is not part of it.` : `Spec ${specId}`
  return header + '\n\n' + sections.filter(([, body]) => body).map(([title, body]) => `## ${title}\n${body}`).join('\n\n')
}
export function withChecks(report: z.infer<typeof reportSchema>, checks: SystemCheck[]): z.infer<typeof systemReportSchema> { return systemReportSchema.parse({ ...report, checks }) }
export function checkText(item: SystemCheck): string {
  return `${item.number}. ${item.passed ? '✓' : '✗'} System: ${item.command}\n${item.timed_out ? 'Timeout' : item.aborted ? 'Cancelled' : `Exit code: ${item.exit_code ?? 'unavailable'}`}\n${item.output}`
}
export function reportText(report: Report): string {
  const results =
    'criteria' in report
      ? `## Acceptance criteria\n\n${report.criteria.map(item => `${item.number}. ${item.met ? '✓' : '✗'} ${item.evidence}`).join('\n')}${report.checks?.length
          ? `\n\n## Checks\n\n${report.checks.map(item => ('source' in item
            ? checkText(item)
            : `${item.number}. ${item.passed ? '✓' : '✗'} Agent-claimed: ${item.evidence}`)).join('\n\n')}`
          : '\n\nNo checks'}`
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

/** Questions always get the next Q id, including follow-ups. */
export function nextQuestionId(agents: readonly WorkAgent[]): string {
  const ids = agents.flatMap(agent => agent.entries.flatMap(entry => entry.question_id ? [Number(entry.question_id.slice(1))] : []))
  return `Q${1 + Math.max(0, ...ids)}`
}
export function questionPrompt(question: z.infer<typeof questionSchema>, id: string, follows: string): string {
  return `${follows === 'new' ? `Question ${id}` : `Follow-up to ${follows} (${id}). Continue from your earlier work on ${follows}.`}\n\n${question.question}${question.context ? `\n\n## Context\n${question.context}` : ''}`
}
export function answerText(id: string, answer: z.infer<typeof answerSchema>): string {
  return `## Answer to ${id}\n\n${answer.answer}${answer.references?.length ? `\n\n## References\n\n${answer.references.map(reference => `- ${reference}`).join('\n')}` : ''}`
}

export function nextReviewId(agents: readonly WorkAgent[]): string {
  return `R${1 + Math.max(0, ...agents.flatMap(agent => agent.entries.flatMap(entry => entry.review_id ? [Number(entry.review_id.slice(1))] : [])))}`
}
export const firstLine = shorten
export function reviewPrompt(entry: Entry, agents: readonly WorkAgent[]): string {
  const entries = agents.flatMap(agent => agent.entries)
  return `Review ${entry.review_id} · round ${entry.review!.round}/2\nCheck the result against the person’s request first, then against the specs. Treat a mismatch with the request as must_fix. Read each full spec with read_spec. The reports are included below.\n\n` + entry.review!.spec_ids.map(id => {
    const work = entries.find(entry => entry.spec_id === id)!
    const request = work.request ? quoteRequest(work.request) + '\n\n' : ''
    return `# ${id} · ${work.spec!.description}\n\n${request}${reportText(work.report!)}`
  }).join('\n\n') + (entry.review!.context ? `\n\nContext: ${firstLine(entry.review!.context)}` : '')
}
export const reviewCapGuidance = 'Tell the person each remaining must-fix finding in full, including its spec id and evidence. Put suggestions in the final summary.'

export function reviewText(entry: Entry): string {
  return (
    `## Review ${entry.review_id} · round ${entry.review!.round} of 2\n\n` +
    (entry.findings!.length
      ? sortFindings(entry.findings!)
          .map(finding => `### ${finding.severity} · ${finding.spec_id}\n${finding.finding}\nEvidence: ${finding.evidence}`)
          .join('\n\n')
      : 'No findings.') +
    (entry.findings!.some(finding => finding.severity === 'must_fix')
      ? entry.review!.round === 2
        ? `\n\nReview cap reached: this is the second review for this batch. Do not start another automatic review. ${reviewCapGuidance}`
        : '\n\nGroup the must_fix findings for each spec into one follow-up with follows set to that spec id. Put suggestions in the final summary.'
      : '\n\nPut any suggestions in the final summary.')
  )
}

export function nextPlanId(agents: readonly WorkAgent[]): string {
  return `P${1 + Math.max(0, ...agents.flatMap(agent => agent.entries.flatMap(entry => entry.plan_id ? [Number(entry.plan_id.slice(1))] : [])))}`
}
export function createCheckRunner(ctx: import('@deepseek-ai/cordis').Context) {
  const active = new Map<string, Promise<SystemCheck[]>>()
  const shutdown = new AbortController()
  ctx.effect(() => () => shutdown.abort())
  return (root: string, agent: import('@deepseek-ai/dsh-agent').Agent, entry: Entry, exec: import('@deepseek-ai/dsh-tools').ToolRunContext): Promise<SystemCheck[]> => {
    const key = `${root}:${entry.id}`
    const existing = active.get(key)
    if (existing) return existing
    const run = async () => {
      const store = ctx.symphonaiBoard.store
      const commands = checksFor(entry.spec!)
      const results = await store.mutate(root, agents => {
        const current = agents.find(value => value.id === agent.id)?.entries.find(value => value.id === entry.id)
        if (!current) throw new Error('Spec entry is unavailable.')
        const results = current.check_results ?? commands.map((command, index): SystemCheck => ({ number: index + 1, source: 'system', command, passed: false, exit_code: null, timed_out: false, aborted: true, output: 'Check did not complete; interrupted before its result was saved.' }))
        const claimed = current.check_results !== undefined || current.report !== undefined
        if (claimed && current.check_results === undefined) for (const result of results) result.output = 'Saved legacy report is a record only; create a follow-up for system checks.'
        return { agents: agents.map(value => value.id === agent.id ? { ...value, entries: value.entries.map(value => value.id === entry.id ? { ...value, check_results: results } : value) } : value), result: { results, claimed } }
      })
      if (results.claimed) return results.results
      const records = results.results
      if (records.length === 0) return records
      const shell = ctx.get('shell') as CheckShell
      const cwdService = ctx.get('workingDirectory') as { ensure(agent: import('@deepseek-ai/dsh-agent').Agent, signal: AbortSignal): Promise<string> }
      const environment = ctx.get('shellEnv') as { collect(exec: import('@deepseek-ai/dsh-tools').ToolRunContext): unknown }
      const policyService = shell.sandboxMode === undefined ? undefined : ctx.get('sandboxPolicy') as { resolve(input: { session: typeof agent.session }): unknown } | undefined
      if (shell.sandboxMode !== undefined && policyService === undefined) throw new Error('Check shell requires sandboxPolicy.')
      const deadline = Date.now() + 360000
      const setTimeoutSignal = AbortSignal.timeout(360000)
      const signal = AbortSignal.any([exec.signal, shutdown.signal, setTimeoutSignal,ctx.symphonaiBoard.stops.signal(root)])
      for (let index = 0; index < commands.length; index++) {
        if (exec.signal.aborted || shutdown.signal.aborted || ctx.symphonaiBoard.stops.isHeld(root)) break
        let output = ''
        let record: SystemCheck = { ...records[index]!, aborted: false }
        try {
          const remaining = deadline - Date.now()
          if (remaining <= 0 || setTimeoutSignal.aborted) record = { ...record, timed_out: true, output: 'Check set reached its six-minute deadline.' }
          else {
            const workdir = await cwdService.ensure(agent, signal)
            const policy = policyService?.resolve({ session: agent.session })
            const check = await runCheck(shell, {
              command: commands[index]!, workdir, timeoutMs: Math.min(120000, remaining), signal,
              dshEnv: environment.collect(exec), ...(policy === undefined ? {} : { sandboxPolicy: policy }),
            }, 4000)
            output = check.output
            if (!check.result) throw new Error('Check execution failed.')
            const { exitCode, timedOut, aborted } = check.result
            record = {
              ...record, exit_code: exitCode, timed_out: timedOut || setTimeoutSignal.aborted,
              aborted: aborted && !setTimeoutSignal.aborted,
              passed: exitCode === 0 && !timedOut && !aborted && !setTimeoutSignal.aborted, output,
            }
          }
        } catch {
          record = { ...record, timed_out: setTimeoutSignal.aborted, aborted: exec.signal.aborted || shutdown.signal.aborted, output: output || 'Check could not execute under the implementer shell policy.' }
        }
        records[index] = record
        await store.mutate(root, agents => ({ agents: agents.map(value => value.id === agent.id ? { ...value, entries: value.entries.map(value => value.id === entry.id ? { ...value, check_results: [...records] } : value) } : value), result: undefined }))
      }
      if(!ctx.symphonaiBoard.stops.isHeld(root))exec.signal.throwIfAborted()
      if (shutdown.signal.aborted) throw new Error('Check run cancelled.')
      return records
    }
    const promise = run()
    active.set(key, promise)
    return promise.finally(() => { if (active.get(key) === promise) active.delete(key) })
  }
}

export interface PendingDecision {
  key: string
  session: string
  item: string
  question: string
  options: { label: string; description?: string }[]
  custom: boolean
}
export type WorkResponse = BoardSnapshot & { pending?: PendingDecision[] }
