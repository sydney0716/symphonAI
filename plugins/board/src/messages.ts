import { resolvePhase } from './roadmap.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WorkStore } from './store.js'
import { prompt, reportText, questionPrompt, sortFindings, firstLine, type Entry, type WorkAgent, type Spec, type PhaseLink } from './work.js'

export function requestFor(agent: Agent, batch: string): string | undefined {
  const event = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.id === batch && event.data.source.kind === 'user')
  return event?.type === 'user/message' ? event.data.content.filter(block => block.type === 'text').map(block => block.text).join('').slice(0, 500) : undefined
}
export const quoteRequest = (request: string) => `## Request\n> ${request.replace(/\n/g, '\n> ')}`
export async function specMessage(entry: Entry, reused: boolean, parent?: Entry, shared?: { id: string; text?: string; received: boolean }, phase?: PhaseLink): Promise<string> {
  const spec = entry.spec!
  let message: string
  if (parent) {
    const own = entry.own_fields ?? Object.keys(spec)
    message = `Follow-up to ${parent.spec_id} (${entry.spec_id}). Continue from your earlier work on ${parent.spec_id}.`
    if (entry.request !== undefined && entry.request_changed === true) message += `\n\n${quoteRequest(entry.request)}`
    const numbered = (items: readonly string[]) => items.map((item, index) => `${index + 1}. ${item}`).join('\n')
    const scope = 'edit' in spec ? [own.includes('edit') ? `Edit only: ${spec.edit}` : '', own.includes('do_not_touch') ? `Do not touch: ${spec.do_not_touch ?? 'None.'}` : ''].filter(Boolean).join('\n') : ''
    const sections: [string, string | undefined, boolean][] = [
      ['Description', spec.description, own.includes('description')], ['Goal', spec.goal, own.includes('goal')], ['Directory', spec.cwd, own.includes('cwd')], ['Scope', scope, Boolean(scope)], ['Context', spec.context, own.includes('context')], ['Contract', spec.contract, own.includes('contract')],
      ['Acceptance criteria', numbered(typeof spec.acceptance_criteria === 'string' ? [spec.acceptance_criteria] : spec.acceptance_criteria), own.includes('acceptance_criteria')],
      ['Checks', 'edit' in spec ? spec.checks?.length ? numbered(spec.checks) : spec.no_checks ? `No checks: ${spec.no_checks}` : '' : '', own.includes('checks') || own.includes('no_checks')],
    ]
    for (const [title, value, included] of sections) if (included) message += `\n\n## ${title}\n${value || 'None.'}`
  } else {
    message = `${entry.request === undefined ? '' : quoteRequest(entry.request) + '\n\n'}${prompt(spec, entry.spec_id!, reused)}`
  }
  if (shared?.text) message += shared.received ? `\nShared section ${shared.id} as before.` : `\n\n## Shared (${shared.id})\n${shared.text}`
  if (!phase) return message
  const current = await resolvePhase(phase).catch(() => undefined)
  if (!current) return message
  const gives = current.gives.replace(/\s+/gu, ' ').trim()
  return `Phase ${current.position} · ${current.title}${gives ? ': ' + gives : ''}\n\n${message}`
}
export function leanReport(id: string, report: NonNullable<Entry['report']>): string {
  let text = `${id} · ${report.outcome}\n${firstLine(report.summary, 600)}\nFiles: ${report.changed_files.join(', ') || 'none'}`
  if ('criteria' in report) {
    for (const item of report.criteria.filter(item => !item.met)) text += `\nCriterion ${item.number} failed: ${item.evidence}`
    for (const item of report.checks?.filter(item => !item.passed) ?? [])
      text +=
        'source' in item
          ? `\nCheck ${item.number} failed: ${item.command} · ${item.timed_out ? 'timeout' : item.aborted ? 'cancelled' : `exit ${item.exit_code ?? 'unavailable'}`}\n${item.output.slice(-500)}`
          : `\nCheck ${item.number} failed: ${item.evidence}`
  }
  return text + `\nFull report: read_report ${id}`
}
export function leanAnswer(id: string, answer: NonNullable<Entry['answer']>): string { return `${id} · answered\n${firstLine(answer.answer)}\nFull answer: read_report ${id}` }
export function leanReview(entry: Entry): string {
  const findings = sortFindings(entry.findings!)
  const fixes = findings.filter(item => item.severity === 'must_fix')
  const suggestions = findings.length - fixes.length
  return `${entry.review_id} · round ${entry.review!.round}/2 · ${fixes.length} must_fix, ${suggestions} suggestions\n` + fixes.map(item => `must_fix ${item.spec_id}: ${item.finding}\nEvidence: ${item.evidence}`).join('\n')
    + `\n${suggestions} suggestions: read_report ${entry.review_id}`
    + (fixes.length ? entry.review!.round === 2 ? '\nReview cap reached. Stop and tell the person about remaining must_fix findings.' : '\nSend must_fix follow-ups with follows set to their spec id.' : '')
}
export async function recordDelivery(store: WorkStore, root: string, child: string, id: string, kind: string, text: string, sharedPlan?: string): Promise<void> {
  await store.transact(root, current => ({
    data: {
      ...current,
      queue: current.queue?.map(item =>
        item.entry.id === id && item.state !== 'delivered'
          ? { ...item, entry: { ...item.entry, deliveries: [...(item.entry.deliveries ?? []), { kind, characters: text.length }] } }
          : item,
      ),
      agents: current.agents.map(agent =>
        agent.id === child
          ? {
              ...agent,
              ...(sharedPlan ? { shared_plans: [...new Set([...(agent.shared_plans ?? []), sharedPlan])] } : {}),
              entries: agent.entries.map(entry =>
                entry.id === id ? { ...entry, deliveries: [...(entry.deliveries ?? []), { kind, characters: text.length }] } : entry,
              ),
            }
          : agent,
      ),
    },
    result: undefined,
  }))
}

export function fullPlan(entry: Entry): string {
  return (
    `Plan ${entry.plan_id}\n${entry.plan!.summary}${
      entry.plan!.outcome ? `\n\nOutcome: ${entry.plan!.outcome}` : ''
    }${
      entry.plan!.verification ? `\n\nHow it will be checked: ${entry.plan!.verification}` : ''
    }${
      entry.plan!.assumptions?.length ? `\n\n## Assumptions\n${entry.plan!.assumptions.map((value, index) => `${index + 1}. ${value}`).join('\n')}` : ''
    }${
      entry.plan!.shared ? `\n\n## Shared (${entry.plan_id})\n${entry.plan!.shared}` : ''
    }\nState: ${entry.plan!.decision?.state ?? 'waiting for approval'}${entry.plan!.decision?.note ? `\nNote: ${entry.plan!.decision.note}` : ''}\n\n` +
    entry
      .plan!.drafts.map(
        (draft, index) =>
          `Description: ${draft.description}\n${prompt(draft, `${entry.plan_id}.${index + 1}`).replace(/^Spec /, 'Draft ')}\nAfter: ${draft.after?.join(', ') || 'none'}${
            draft.cwd ? `\nDirectory: ${draft.cwd}` : ''
          }${draft.agent_id ? `\nAgent: ${draft.agent_id}` : ''}${draft.sent_as ? `\nSent as ${draft.sent_as}` : ''}`,
      )
      .join('\n\n')
  )
}
/** Resolve inherited text without storing another copy in each follow-up. */
export function effectiveSpec(entry: Entry, agents: readonly WorkAgent[], seen = new Set<string>()): Spec {
  if (!entry.spec) throw new Error('No saved spec.')
  if (!entry.follows || !entry.own_fields || seen.has(entry.id)) return entry.spec
  seen.add(entry.id)
  const parent = agents.flatMap(agent => agent.entries).find(parent => parent.spec_id === entry.follows)
  if (!parent?.spec) return entry.spec
  const inherited = effectiveSpec(parent, agents, seen)
  return { ...entry.spec, ...(!entry.own_fields.includes('context') ? { context: inherited.context } : {}), ...(!entry.own_fields.includes('do_not_touch') && 'edit' in inherited ? { do_not_touch: inherited.do_not_touch } : {}) }
}
export function fullSpec(entry: Entry, agents: readonly WorkAgent[]): string {
  if (entry.spec) {
    const plan = entry.draft_id ? agents.flatMap(agent => agent.entries).find(plan => plan.plan_id === entry.draft_id!.split('.')[0]) : undefined
    const spec = effectiveSpec(entry, agents)
    return `${entry.request === undefined ? '' : quoteRequest(entry.request) + '\n\n'}${prompt(spec, entry.spec_id ?? 'legacy', false, entry.follows)}\nDescription: ${entry.spec.description}${
      entry.spec.cwd ? `\nDirectory: ${entry.spec.cwd}` : ''
    }${entry.follows ? `\nParent: ${entry.follows}` : ''}${plan?.plan?.shared ? `\n\n## Shared (${plan.plan_id})\n${plan.plan.shared}` : ''}`
  }
  if (entry.question) return questionPrompt(entry.question, entry.question_id!, entry.follows ?? 'new')
  if (entry.plan) return fullPlan(entry)
  if (entry.planning) return `Planning request\nGoal: ${entry.planning.goal}${entry.planning.context ? `\nContext: ${entry.planning.context}` : ''}`
  if (entry.review) return `Review ${entry.review_id}\nSpecs: ${entry.review.spec_ids.join(', ')}\nRound: ${entry.review.round}${entry.review.context ? `\nContext: ${entry.review.context}` : ''}`
  return entry.follow_up ?? ''
}
export function fullReport(entry: Entry): string {
  if (entry.report) return reportText(entry.report)
  if (entry.answer) return `${entry.question_id}\n${entry.answer.answer}${entry.answer.references?.length ? `\nReferences:\n${entry.answer.references.join('\n')}` : ''}`
  if (entry.findings) return `Review ${entry.review_id}\n` + (entry.findings.length ? sortFindings(entry.findings).map(item => `${item.severity} ${item.spec_id}: ${item.finding}\nEvidence: ${item.evidence}`).join('\n\n') : 'No findings.')
  if (entry.plan) return fullPlan(entry)
  return entry.unformatted ?? 'No saved report yet.'
}
