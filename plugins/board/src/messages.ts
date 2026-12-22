import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { WorkStore } from './store.js'
import { savedSpecText, specSections, specMarkdown, reportText, firstLine, REQUEST_LIMIT, quoteRequest, type Entry, type WorkAgent, type Spec } from './work.js'

export function batchFor(agent: Agent): string {
  const human = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')
  return human?.type === 'user/message' ? human.data.id : `initial:${agent.id}`
}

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
  const { sections } = specSections(spec, { contractNote: rebase })
  return { id, name, followUp, sections }
}
function latestReport(entry: Entry, entries: readonly Entry[], seen = new Set<string>()): Entry | undefined {
  if (entry.report) return entry
  if (!entry.follows || seen.has(entry.id)) return undefined
  seen.add(entry.id)
  const parent = entries.find(item => item.spec_id === entry.follows)
  return parent ? latestReport(parent, entries, seen) : undefined
}
export function specMessageText(entry: Entry, entries: readonly Entry[], freshParent?: Entry): string {
  const { id, name, followUp, sections } = specMessage(entry, entries)
  const header = [`${id} ${name}`, followUp ?? 'This is independent work. Your earlier work is not part of this spec.'].join('\n')
  const request = entry.request === undefined ? [] : [quoteRequest(entry.request)]
  const reported = freshParent ? latestReport(freshParent, entries) : undefined
  const parent = freshParent?.spec ? [
    '# Parent spec',
    specMessageText(freshParent, entries),
    ...(freshParent.spec.cwd ? [`Directory: ${freshParent.spec.cwd}`] : []),
    ...(reported ? ['# Latest parent report', fullReport(reported)] : []),
  ] : []
  return [...request, header, specMarkdown(sections), ...parent].join('\n\n')
}
export function leanReport(id: string, report: NonNullable<Entry['report']>): string {
  let text = `${id} · ${report.outcome}\n${firstLine(report.summary, 600)}\nFiles: ${report.changed_files.join(', ') || 'none'}`
  for (const item of report.criteria.filter(item => !item.met)) text += `\nCriterion ${item.number} failed: ${item.evidence}`
  for (const item of report.checks.filter(item => !item.passed))
    text += `\nCheck ${item.number} failed: ${item.command} · ${item.timed_out ? 'timeout' : item.aborted ? 'cancelled' : `exit ${item.exit_code ?? 'unavailable'}`}\n${item.output.slice(-500)}`
  return text + `\nFull report: read_report ${id}`
}

type WorkNotice = { sender: Agent['id']; entry: string; text: string }
const notices = new Map<Agent['id'], { sending: Set<WorkNotice>; accepted: Map<string, WorkNotice> }>()

export function workMessageSender(message: UserMessage) {
  const source: { kind: string; senderSessionId?: Agent['id'] } = message.source
  return source.kind === 'agent-message' ? source.senderSessionId : undefined
}

export function workNotice(leader: Agent, message: UserMessage) {
  const state = notices.get(leader.id)
  const sender = workMessageSender(message)
  if (!state || !sender) return
  const content = message.content[1]
  // Harness publishes the inbox insertion before returning its message id.
  return state.accepted.get(message.id) ?? [...state.sending].find(notice =>
    notice.sender === sender && message.content.length === 2 && content?.type === 'text' && content.text === notice.text,
  )
}

export function consumeWorkNotice(leaderId: Agent['id'], messageId: string): string | undefined {
  const state = notices.get(leaderId)
  const notice = state?.accepted.get(messageId)
  if (!notice) return undefined
  state!.accepted.delete(messageId)
  return notice.entry
}

export async function sendWorkNotice(ctx: Context, sender: Agent, root: Agent['id'], entry: string, text: string, signal: AbortSignal) {
  const content = [{ type: 'text' as const, text }]
  const state = notices.get(root) ?? { sending: new Set<WorkNotice>(), accepted: new Map<string, WorkNotice>() }
  notices.set(root, state)
  const notice = { sender: sender.id, entry, text }
  state.sending.add(notice)
  try {
    const id = await ctx.subagents.sendMessage(sender, root, content, { signal })
    state.accepted.set(id, notice)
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
      entry.plan!.verification ? `\n\nHow it will be checked: ${entry.plan!.verification}` : ''
    }${
      entry.plan!.assumptions?.length ? `\n\n## Assumptions\n${entry.plan!.assumptions.map((value, index) => `${index + 1}. ${value}`).join('\n')}` : ''
    }\nState: ${entry.plan!.decision?.state ?? 'waiting for approval'}${entry.plan!.decision?.note ? `\nNote: ${entry.plan!.decision.note}` : ''}\n\n` +
    entry
      .plan!.drafts.map(
        (draft, index) =>
          `Description: ${draft.description}\n${savedSpecText(draft, `${entry.plan_id}.${index + 1}`).replace(/^Spec /, 'Draft ')}${
            draft.cwd ? `\nDirectory: ${draft.cwd}` : ''
          }${draft.sent_as ? `\nSent as ${draft.sent_as}` : ''}`,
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
  return { ...entry.spec, ...(!entry.own_fields.includes('context') ? { context: inherited.context } : {}), ...(!entry.own_fields.includes('do_not_touch') ? { do_not_touch: inherited.do_not_touch } : {}) }
}
export function fullSpec(entry: Entry, agents: readonly WorkAgent[]): string {
  if (entry.spec) {
    const spec = effectiveSpec(entry, agents.flatMap(agent => agent.entries))
    return `${entry.request === undefined ? '' : quoteRequest(entry.request) + '\n\n'}${savedSpecText(spec, entry.spec_id ?? entry.id, entry.follows)}\nDescription: ${entry.spec.description}${
      entry.spec.cwd ? `\nDirectory: ${entry.spec.cwd}` : ''
    }${entry.follows ? `\nParent: ${entry.follows}` : ''}`
  }
  if (entry.plan) return fullPlan(entry)
  if (entry.planning) return `Planning request\nGoal: ${entry.planning.goal}${entry.planning.context ? `\nContext: ${entry.planning.context}` : ''}`
  return ''
}
export function fullReport(entry: Entry): string {
  if (entry.report) return reportText(entry.report)
  if (entry.plan) return fullPlan(entry)
  return [entry.error, entry.unformatted].filter(Boolean).join('\n\n') || 'No saved report yet.'
}
