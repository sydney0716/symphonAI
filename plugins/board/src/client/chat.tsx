import { useLayoutEffect, useState } from 'react'
import { hideChatActivity } from './styles.js'
import type { ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { TeamDecision, TeamIcon, useTeam } from './team.js'
import { entryTitle } from './lanes.js'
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
  const { members, decision, childRunning: anyRunning } = useTeam(props, props.sessionId, snapshot)
  const chat = props.useChat(value => value)
  const [show, toggle] = useActivity(props.sessionId)
  const [showDecision, setShowDecision] = useState(false)
  useLayoutEffect(() => {
    if (!role.leader) return
    const hidden = hiddenTurns(readActivity(chat), anyRunning, show)
    const calls = chat.order.filter(key => {
      const node = chat.nodes.get(key)
      return node !== undefined && toolName(node) === 'agent'
    })
    return hideChatActivity(props.sessionId, hidden, calls, chat.timeline.turnOrder.at(-1))
  }, [role.leader, props.sessionId, chat, anyRunning, show])
  if (!role.leader) return null
  return <div className="symphonai-status-strip" aria-label="Agents">
    {members.map(member => {
      const leader = member.id === props.sessionId
      const state = member.state === 'waiting' ? 'Waiting for you' : member.state === 'completed' ? 'Finished'
        : member.state === 'failed' ? 'Failed' : member.state === 'running' ? 'Running' : 'Idle'
      const work = member.entry ? entryTitle(member.entry) : leader ? decision?.card.title : undefined
      const label = [...new Set([state, member.label, work].filter(Boolean))].join(' · ')
      const open = () => {
        if (!leader) props.openAgent({ parentSessionId: props.sessionId, childSessionId: member.id, mode: 'continuable' })
        else if (decision) setShowDecision(true)
        else props.openAgents()
      }
      return <Tooltip key={member.id} label={label}>
        <button type="button" aria-label={`${member.name}: ${label}`} onClick={open}>
          <TeamIcon role={member.role} state={member.state} result/>{member.name}
        </button>
      </Tooltip>
    })}
    {snapshot?.stop?.active ? <button type="button" onClick={props.openAgents}>Stopped</button> : null}
    <button type="button" className="symphonai-show-activity" aria-pressed={show} onClick={toggle}>{show ? 'Hide activity' : 'Show activity'}</button>
    {showDecision && decision && <TeamDecision decision={decision} session={props.sessionId} stopped={snapshot?.stop?.active} close={() => setShowDecision(false)}/>}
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
