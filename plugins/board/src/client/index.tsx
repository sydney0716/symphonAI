import { mountStyles } from './styles.js'
import { InlineWarning } from './inline-warning.js'
import { registerBrand } from './brand.js'
import { registerComputerTree } from './computers.js'
import { registerSessionPickers } from './session-pickers.js'
import { registerLeaderLabel } from './leader-label.js'
import { AwakeIndicator } from './awake.js'
import { registerPreview } from './preview.js'
import { registerPreviewChips } from './preview-chips.js'
import { MemoryPanel } from './memory.js'
import { UsageHeader, useUsage } from './usage.js'
import { RoadmapTab } from './roadmap.js'
import { registerSettings } from './settings.js'
import { useEffect } from 'react'
import { useWork } from './use-work.js'
import { Team, useTeam } from './team.js'
import { registerChat } from './chat.js'
import { cardsFor } from './lanes.js'

import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Context } from '@deepseek-ai/cordis'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

const ID = '@symphonai/board'
const KIND = 'symphonai-agents'
const roadmapId = 'symphonai-roadmap'

// Retaining a parent while viewing an agent keeps the authoritative catalog live.
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { symphonaiAgents: unknown }
}

type SessionProps = ScopeStandardProps<'session'>
export interface Actions {
  openAgents(): void
  openWork(id: string): void
  openAgent(address: SubagentAddress): void
  retainLeader(id: SessionId): () => void
}

function useAgents({ sessionId, useSession, useSessions, useSessionStatus }: SessionProps) {
  const address = useSession(state => state.subagent?.address)
  const summaries = useSessions(state => state.byId)
  const projections = useSessions(state => state.projectionsBySession)
  const statuses = useSessionStatus(value => value)
  const root = address?.parentSessionId
    ?? (summaries[sessionId]?.origin === 'subagent' ? summaries[sessionId]?.parentId : undefined)
    ?? sessionId
  const projection = projections[root]
  const agents = (projection?.values.subagentCatalog ?? [])
    .filter(entry => entry.mode === 'continuable')
    .map(entry => ({
      id: entry.id,
      label: entry.label ?? entry.id,
      running: statuses.get(entry.id)?.running === true,
    }))
  return { root, agents, projection, sessionId, leaderRunning: statuses.get(root)?.running === true }
}

function AgentsAction(props: SessionProps & Actions) {
  const { root, agents, leaderRunning } = useAgents(props)
  const { snapshot } = useWork(root)
  const needs = cardsFor(snapshot, new Set([...agents.filter(agent => agent.running).map(agent => String(agent.id)), ...leaderRunning ? [root] : []])).filter(card => card.lane === 'Needs you').length
  useEffect(() => props.retainLeader(root), [root, props.retainLeader])
  const running = agents.filter(agent => agent.running).length
  return <button type="button" className="symphonai-agents-action" onClick={props.openAgents}
    aria-label={['Agents', needs ? `${needs} needs you` : '', running ? `${running} running` : ''].filter(Boolean).join(', ')}>
    Agents{needs ? ` · ${needs} needs you` : ''}{running > 0 ? ` · ${running} running` : ''}
  </button>
}

function AgentsPanel(props: ScopeStandardProps<'session'> & Actions) {
  const { root } = useAgents(props)
  useEffect(() => props.retainLeader(root), [root, props.retainLeader])
  const { snapshot, unavailable } = useWork(root)
  const usage = useUsage(root, snapshot)
  const { members, decision } = useTeam(props, root, snapshot)
  return <section className="symphonai-agents-panel" aria-label="Agents">
    <h2>Agents<InlineWarning message={snapshot?.error ?? (unavailable ? 'Work history is unavailable.' : undefined)}/></h2>
    <Team key={root} members={members} decision={decision} root={root} stopped={snapshot?.stop?.active}
      openAgent={props.openAgent} openWork={props.openWork}/>
    <MemoryPanel key={root} session={root}/>
    {usage && <UsageHeader total={usage.total}/>}
  </section>
}


export const inject = ['uiConversation', 'slots', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace', 'configForms', 'contextMenus']
export function apply(ctx: Context): void {
  ctx.effect(mountStyles)
  registerBrand(ctx)
  registerSettings(ctx)
  ctx.inject(['workspaces', 'conversation'], scope => registerSessionPickers(scope))
  registerLeaderLabel(ctx)
  registerComputerTree(ctx)
  registerPreviewChips(ctx)
  registerPreview(ctx)
  const actions: Actions = {
    openAgents: () => ctx.sidebarRight.openTab(KIND),
    openWork: id => {
      history.replaceState(history.state, '', '#symphonai-' + id)
      ctx.sidebarRight.openTab(roadmapId)
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    },
    openAgent: address => ctx.uiWorkspace.openSession(address),
    retainLeader: id => {
      const reference = (ctx.sessions as unknown as ISessions).retain(id, { source: 'symphonaiAgents' })
      return () => reference.release()
    },
  }
  registerChat(ctx, actions)
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: ID, kind: KIND, title: () => 'Agents',
    guide: [{ id: 'agents', order: 10, title: () => 'Agents', description: () => 'Leader and agents in this conversation' }],
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: ID, inject: () => actions,
  }, AgentsPanel))
  const roadmapActions = {
    open: (id: SessionId) => ctx.uiWorkspace.openSession(id),
  }
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: roadmapId, kind: roadmapId, title: () => 'Roadmap',
    guide: [{ id: 'roadmap', order: 11, title: () => 'Roadmap', description: () => 'Project phases' }],
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: roadmapId, inject: () => roadmapActions,
  }, (props: SessionProps & typeof roadmapActions) => {
    const { root } = useAgents(props)
    const { snapshot } = useWork(root)
    const usage = useUsage(root, snapshot)
    const { running } = useTeam(props, root, snapshot)
    return <RoadmapTab key={root} sessionId={root} open={props.open} snapshot={snapshot} running={running} usage={usage}
      conversation={id => id !== root && actions.openAgent({ parentSessionId: root, childSessionId: id as SessionId, mode: 'continuable' })}/>
  }))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'subagent-catalog', priority: -10, order: 10,
    inject: () => actions,
  }, AgentsAction))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'symphonai-awake', order: 20,
  }, AwakeIndicator))
}
