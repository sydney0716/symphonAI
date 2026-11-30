import { useLayoutEffect } from 'react'
import { hideChatActivity } from './styles.js'
import type { ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { agentName, entryStatus } from './presentation.js'
import { IconLoadingOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { useActivity, resetActivity, readActivity, hiddenTurns, toolName } from './activity.js'
import type { Actions } from './index.js'
import { useWork } from './use-work.js'

/** Exact preset projection used by the stock preset UI, plus direct lineage. */
export function useRole(props: ScopeStandardProps<'session'>) {
  const byId = props.useSessions(state => state.byId)
  const current = byId[props.sessionId]
  const preset = (current?.projectionValues as { agentPreset?: string } | undefined)?.agentPreset
  const parent = current?.origin === 'subagent' ? current.parentId : undefined
  const parentPreset = parent === undefined ? undefined : (byId[parent]?.projectionValues as { agentPreset?: string } | undefined)?.agentPreset
  return { leader: preset === 'leader', implementer: (preset === 'implementer' || preset === 'explorer' || preset === 'reviewer') && parentPreset === 'leader', parent }

}

function StatusStrip(props: ScopeStandardProps<'session'> & Actions) {
  const role = useRole(props)
  const { snapshot } = useWork(props.sessionId, role.leader)
  const projections = props.useSessions(state => state.projectionsBySession)
  const statuses = props.useSessionStatus(value => value)
  const chat = props.useChat(value => value)
  const [show, toggle] = useActivity(props.sessionId)
  const agents = (projections[props.sessionId]?.values.subagentCatalog ?? []).filter(agent => agent.mode === 'continuable')
  const waiting = snapshot?.queue?.filter(item => item.state === 'queued' || item.state === 'held').length ?? 0
  const anyRunning = agents.some(agent => statuses.get(agent.id)?.running === true)
  useLayoutEffect(() => {
    if (!role.leader) return
    const hidden = hiddenTurns(readActivity(chat), anyRunning, show)
    const calls = chat.order.filter(key => {
      const node = chat.nodes.get(key)
      return node !== undefined && toolName(node) === 'agent'
    })
    return hideChatActivity(props.sessionId, hidden, calls, chat.timeline.turnOrder.at(-1))
  }, [role.leader, props.sessionId, chat, anyRunning, show])
  if (!role.leader || !(agents.length > 0 || waiting > 0 || snapshot?.stop?.active)) return null
  return <div className="symphonai-status-strip" aria-label="Agents">
    {snapshot?.stop?.active ? <button type="button" onClick={props.openAgents}>Stopped</button> : null}
    {agents.map((agent, index) => {
      const saved = snapshot?.agents.find(saved => saved.id === agent.id)
      const entry = saved?.entries.findLast(entry => entry.spec || entry.question || entry.review || entry.planning)
      const status = entryStatus(entry, statuses.get(agent.id)?.running === true)
      const name = saved ? agentName(saved, snapshot!.agents.indexOf(saved)) : agent.label ?? `Agent ${index + 1}`
      return <button key={agent.id} type="button" aria-label={`${name}: ${status}`}
        onClick={() => props.openAgent({ parentSessionId: props.sessionId, childSessionId: agent.id, mode: 'continuable' })}>
        <span aria-hidden="true" className={status === 'running' ? 'symphonai-status-spinner' : undefined}>
          {status === 'running' ? <IconLoadingOutlineRegular size={14} /> : status === 'completed' ? '✓' : status === 'failed' ? '✗' : '!'}
        </span>{name}
      </button>
    })}
    {waiting > 0 ? <button type="button" onClick={props.openAgents}>{waiting} waiting</button> : null}
    <button type="button" className="symphonai-show-activity" aria-pressed={show} onClick={toggle}>{show ? 'Hide activity' : 'Show activity'}</button>
  </div>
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
  ctx.effect(() => () => resetActivity())
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: '@symphonai/status-strip', order: 100, inject: () => actions,
  }, StatusStrip))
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
        const [show] = useActivity(props.sessionId)
        const source = props.node.data.source as { kind?: string; senderSessionId?: string } | undefined
        if (role.leader && !show && (source?.kind === 'agent-message' || source?.kind === 'subagent-settled' || source?.kind === 'symphonai-review' || source?.kind === 'symphonai-queue')) return null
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
  })
}
