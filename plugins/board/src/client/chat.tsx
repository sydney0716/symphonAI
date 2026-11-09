import type { ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { IconLoadingOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationLocation, ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { agentName, entryStatus, specRowData, type SpecRowData } from './presentation.js'
import type { Actions } from './index.js'
import { useWork } from './use-work.js'

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap { 'symphonai-spec-row': SpecRowData }
}

/** Exact preset projection used by the stock preset UI, plus direct lineage. */
export function useRole(props: ScopeStandardProps<'session'>) {
  const byId = props.useSessions(state => state.byId)
  const current = byId[props.sessionId]
  const preset = (current?.projectionValues as { agentPreset?: string } | undefined)?.agentPreset
  const parent = current?.origin === 'subagent' ? current.parentId : undefined
  const parentPreset = parent === undefined ? undefined : (byId[parent]?.projectionValues as { agentPreset?: string } | undefined)?.agentPreset
  return { leader: preset === 'leader', implementer: preset === 'implementer' && parentPreset === 'leader', parent }

}

interface Anchor { seq: number; location: ConversationLocation }
/** Read-only state: no custom log records and no changes to stock Nodes. */
export const inputDefinition: ConversationNodeDefinitionInput = {
  kind: 'symphonai-person-input',
  match: { 'user/message': event => {
    const source = (event.data as { source?: { kind?: string } }).source
    return source?.kind === 'user' ? { id: String(event.seq), role: 'start' } : null
  } },
  start: (_context, match): Anchor => ({ seq: match.event.seq, location: match.location }),
  update: context => context.state,
}
interface RowState { data: SpecRowData; seq: number; location: ConversationLocation }
export const rowDefinition: ConversationNodeDefinitionInput = {
  kind: 'symphonai-spec-row', target: 'chat',
  match: { 'tool/result': event => {
    const data = event.data as { meta?: unknown; message?: { isError?: boolean } }
    const row = data.message?.isError ? undefined : specRowData(data.meta)
    return row ? { id: `${String(event.seq).padStart(16, '0')}:${row.entryId}`, role: 'start' } : null
  } },
  start: (_context, match, reader): RowState => {
    const anchor = reader.previous<Anchor>('symphonai-person-input')?.state
    const result = match.event.data as { meta?: unknown; message?: { source?: { callId?: string } } }
    return { data: { ...specRowData(result.meta)!, callId: result.message?.source?.callId }, seq: anchor?.seq ?? match.event.seq, location: anchor?.location ?? match.location }
  },
  update: context => context.state,
  buildViewNode: context => {
    const state = context.state as RowState | undefined
    return state ? { key: context.key, kind: 'symphonai-spec-row', id: context.id, target: 'chat', data: state.data,
      anchorSeq: state.seq, location: state.location, visibility: 'visible', groupTree: 'turn' } : null
  },
}

function SpecRow(props: ChatNodeViewProps<'symphonai-spec-row'> & Actions) {
  const role = useRole(props)
  const { snapshot } = useWork(props.sessionId, role.leader)
  const data = props.node.data
  const running = props.useSessionStatus(statuses => statuses.get(data.subagentId as SessionId)?.running === true)
  if (!role.leader) return null
  const agent = snapshot?.agents.find(agent => agent.id === data.subagentId)
  const entry = agent?.entries.find(entry => entry.id === data.entryId)
  const latest = agent?.entries.findLast(entry => entry.spec && !entry.error)
  const status = entryStatus(entry, running && latest?.id === data.entryId)
  const name = agent ? agentName(agent, snapshot!.agents.indexOf(agent)) : data.label
  const label = `${name} · ${entry?.spec?.description ?? data.description}`
  // Scope native-call hiding to this exact row in this exact chat flow. No
  // tool renderer is replaced, so Standard and every other tool stay stock.
  const quoted = (value: string) => '"' + Array.from(value, char => '\\' + char.codePointAt(0)!.toString(16) + ' ').join('') + '"'
  const hideCall = data.callId ? `[data-slot="conversation.chat.flow"]:has([data-symphonai-spec-entry=${quoted(data.entryId)}]) [data-chat-flow-kind="tool-call"]:has([data-chat-call-id=${quoted(data.callId)}]){display:none}` : ''
  return <><style>{hideCall}</style><button type="button" data-symphonai-spec-entry={data.entryId} className="symphonai-spec-row" aria-label={`${label}: ${status}`}
    onClick={() => props.openAgent({ parentSessionId: props.sessionId, childSessionId: data.subagentId as SessionId, mode: 'continuable' })}>
    <span aria-hidden="true" className={status === 'running' ? 'symphonai-spec-spinner' : undefined}>
      {status === 'running' ? <IconLoadingOutlineRegular size={14} /> : status === 'completed' ? '✓' : status === 'failed' ? '✗' : '!'}
    </span><span>{label}</span>
  </button></>
}

/** Only the exact first runtime prefix is removed from a cloned display value. */
export function stripAgentPrefix<T extends { type: string; text?: string }>(content: readonly T[], sender: string): readonly T[] {
  const prefix = `Agent ${sender} sent a message: `
  const first = content[0]
  if (first?.type !== 'text' || !first.text?.startsWith(prefix)) return content
  const text = first.text.slice(prefix.length)
  return text ? [{ ...first, text }, ...content.slice(1)] : content.slice(1)
}

export function registerChat(ctx: Context, actions: Actions): void {
  ctx.effect(() => ctx.uiConversation.events.register(inputDefinition))
  ctx.effect(() => ctx.uiConversation.events.register(rowDefinition))
  ctx.slots.inject('conversation.chat.node', function* () {
    // Retain registered stock components through the public Slot ledger. This
    // preserves all source kinds, locales and future stock rendering details.
    const originals = new Map(ctx.slots.entriesOfSlot('conversation.chat.node').map(entry => [entry.options.key, entry]))
    const user = originals.get('user')
    for (const key of ['turn-trigger', 'context', 'steering'] as const) {
      const original = originals.get(key)
      if (!original || !user) throw new Error(`Stock ${key}/user renderer is unavailable.`)
      const Stock = original.component as ComponentType<ChatNodeViewProps<typeof key>>
      const User = user.component as ComponentType<Record<string, unknown>>
      const Message = (props: ChatNodeViewProps<typeof key>) => {
        const role = useRole(props)
        const source = props.node.data.source as { kind?: string; senderSessionId?: string } | undefined
        if (role.leader && (source?.kind === 'agent-message' || source?.kind === 'subagent-settled')) return null
        if (role.implementer && source?.kind === 'agent-message' && source.senderSessionId === role.parent) {
          const data = { ...props.node.data, kind: 'user', source: { kind: 'user' }, content: stripAgentPrefix(props.node.data.content, source.senderSessionId!) }
          return <User {...props} node={{ ...props.node, kind: 'user', data }} renderSlotChain={() => null} />
        }
        return ctx.slots.entries('conversation.chat.node').includes(original) ? <Stock {...props} /> : null
      }
      yield ctx.slots.register({ name: 'conversation.chat.node', key, priority: -10, locale: 'chat',
        inject: (sessionId) => original.inject?.(sessionId as never) ?? {},
      }, Message)
    }
    yield ctx.slots.register({ name: 'conversation.chat.node', key: 'symphonai-spec-row', locale: 'chat', inject: () => actions }, SpecRow)
  })
}
