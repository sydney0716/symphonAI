import { elapsedTime } from '../mobile/protocol.js'
import { agentStateLabel } from './presentation.js'
import { useLayoutEffect } from 'react'
import { hideChatActivity } from './styles.js'
import type { ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { IconStopFillRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { TeamIcon, useTeam, useTeamClock } from './team.js'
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
  return { leader: preset === 'leader', implementer: (preset === 'implementer' || preset === 'reviewer') && parentPreset === 'leader',
    parent, onTeam: parentPreset === 'leader' }

}

function StatusStrip(props: ScopeStandardProps<'session'> & Actions) {
  const role = useRole(props)
  const root = role.onTeam ? role.parent! : props.sessionId
  const { snapshot } = useWork(root, role.leader || role.onTeam)
  const { members, running, childRunning: anyRunning } = useTeam(props, root, snapshot)
  const now = useTeamClock(members)
  const chat = props.useChat(value => value)
  const [show, toggle] = useActivity(props.sessionId)
  useLayoutEffect(() => {
    if (!role.leader) return
    const hidden = hiddenTurns(readActivity(chat), anyRunning, show)
    const calls = chat.order.filter(key => {
      const node = chat.nodes.get(key)
      return node !== undefined && toolName(node) === 'agent'
    })
    return hideChatActivity(props.sessionId, hidden, calls, chat.timeline.turnOrder.at(-1))
  }, [role.leader, props.sessionId, chat, anyRunning, show])
  if (!role.leader && !role.onTeam) return null
  return <div className="symphonai-status-strip" aria-label="Agents">
    {members.map(member => {
      const state = agentStateLabel[member.state]
      const work = member.work
      const leader = member.id === root
      if (!leader && !work) return <span key={member.id} className="symphonai-status-member">{member.name}</span>
      const details = [member.name, work && `${work.id} ${work.title}`, state].filter(Boolean)
      return <Tooltip key={member.id} label={details.join('\n')} side="top" portal>
        <button type="button" className="symphonai-status-member" aria-label={details.join(', ')}
          onClick={() => work ? props.openWork(work.id) : props.openLeader(root)}>
          <span>{member.name}</span>
          {work && <><strong>{work.id}</strong><span className="symphonai-team-label">{work.title}</span></>}
          {running.has(member.id) && <TeamIcon state="running"/>}
          {member.since !== undefined && <span>{elapsedTime(member.since, now)}</span>}
        </button>
      </Tooltip>
    })}
    {role.leader && snapshot?.stop?.active && <Tooltip label="Work stopped" side="top" portal>
      <button type="button" aria-label="Work stopped, open Agents" onClick={props.openAgents}><IconStopFillRegular size={16}/></button>
    </Tooltip>}
    {role.leader && <button type="button" className="symphonai-show-activity" aria-pressed={show} onClick={toggle}>{show ? 'Hide activity' : 'Show activity'}</button>}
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
