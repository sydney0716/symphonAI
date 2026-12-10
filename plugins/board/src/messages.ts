import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { WorkStore } from './store.js'
import { prompt, specSections, numbered, reportText, questionPrompt, sortFindings, firstLine, reviewCapGuidance, REQUEST_LIMIT, quoteRequest, type Entry, type WorkAgent, type Spec } from './work.js'

export function requestFor(agent: Agent, batch: string): string | undefined {
  const event = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.id === batch && event.data.source.kind === 'user')
  return event?.type === 'user/message' ? event.data.content.filter(block => block.type === 'text').map(block => block.text).join('').slice(0, REQUEST_LIMIT) : undefined
}
export function specMessage(entry: Entry, entries: readonly Entry[]) {
  const spec = effectiveSpec(entry, entries)
  const id = entry.spec_id ?? entry.id
  const name = spec.description
  const followUp = entry.follows && entry.follows !== 'new' ? `Follow-up to ${entry.follows}` : undefined
  const rebase = entry.resolving
    ? 'The host started the rebase. Edit the conflicted files and report; the host stages and continues the rebase before integrating your report.'
    : undefined
  const { fields, criteria, checks, notes } = specSections(spec)
  const sections = [
    ...fields.map(([title, body]) => ({
      title, body: title === 'Contract' ? [body, rebase].filter(Boolean).join('\n\n') : body,
    })),
    { title: 'Acceptance criteria', body: criteria },
    { title: 'Checks', body: [checks, notes && (checks ? notes : `No checks: ${notes}`)].filter(Boolean).join('\n\n') },
  ].flatMap(({ title, body }) => title && body ? [{ title, body }] : [])
  return { id, name, followUp, sections }
}
export function specMessageText(entry: Entry, entries: readonly Entry[]) {
  const { id, name, followUp, sections } = specMessage(entry, entries)
  const header = [`${id} ${name}`, followUp].filter(Boolean).join('\n')
  const request = entry.request === undefined ? [] : [quoteRequest(entry.request)]
  return [...request, header, ...sections.map(({ title, body }) => `## ${title}\n${Array.isArray(body) ? numbered(body) : body}`)].join('\n\n')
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
    + (fixes.length ? entry.review!.round === 2 ? `\nReview cap reached. Stop here. ${reviewCapGuidance}` : '\nSend must_fix follow-ups with follows set to their spec id.' : '')
}

type WorkNotice = { sender: Agent['id']; entry: string; text: string }
const notices = new WeakMap<Agent, { sending: Set<WorkNotice>; accepted: Map<string, WorkNotice> }>()

export function workMessageSender(message: UserMessage) {
  const source: { kind: string; senderSessionId?: Agent['id'] } = message.source
  return source.kind === 'agent-message' ? source.senderSessionId : undefined
}

export function workNotice(leader: Agent, message: UserMessage) {
  const state = notices.get(leader)
  const sender = workMessageSender(message)
  if (!state || !sender) return
  const content = message.content[1]
  // Harness publishes the inbox insertion before returning its message id.
  return state.accepted.get(message.id) ?? [...state.sending].find(notice =>
    notice.sender === sender && message.content.length === 2 && content?.type === 'text' && content.text === notice.text,
  )
}

export async function sendWorkNotice(ctx: Context, sender: Agent, root: Agent['id'], entry: string, text: string, signal: AbortSignal) {
  const leader = ctx.agents.get(root)
  const content = [{ type: 'text' as const, text }]
  if (!leader) return ctx.subagents.sendMessage(sender, root, content, { signal })
  const state = notices.get(leader) ?? { sending: new Set<WorkNotice>(), accepted: new Map<string, WorkNotice>() }
  notices.set(leader, state)
  const notice = { sender: sender.id, entry, text }
  state.sending.add(notice)
  try {
    const id = await ctx.subagents.sendMessage(sender, root, content, { signal })
    state.accepted.set(id, notice)
    const pending = new Set([...leader.inbox.nextStep, ...leader.inbox.nextTurn].map(message => message.id as string))
    for (const id of state.accepted.keys()) if (!pending.has(id)) state.accepted.delete(id)
    return id
  } finally { state.sending.delete(notice) }
}

export async function recordDelivery(store: WorkStore, root: string, child: string, id: string, kind: string, text: string): Promise<void> {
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
export function effectiveSpec(entry: Entry, entries: readonly Entry[], seen = new Set<string>()): Spec {
  if (!entry.spec) throw new Error('No saved spec.')
  if (!entry.follows || !entry.own_fields || seen.has(entry.id)) return entry.spec
  seen.add(entry.id)
  const parent = entries.find(parent => parent.spec_id === entry.follows)
  if (!parent?.spec) return entry.spec
  const inherited = effectiveSpec(parent, entries, seen)
  return { ...entry.spec, ...(!entry.own_fields.includes('context') ? { context: inherited.context } : {}), ...(!entry.own_fields.includes('do_not_touch') && 'edit' in inherited ? { do_not_touch: inherited.do_not_touch } : {}) }
}
export function fullSpec(entry: Entry, agents: readonly WorkAgent[]): string {
  if (entry.spec) {
    const plan = entry.draft_id ? agents.flatMap(agent => agent.entries).find(plan => plan.plan_id === entry.draft_id!.split('.')[0]) : undefined
    const spec = effectiveSpec(entry, agents.flatMap(agent => agent.entries))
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
