import { InlineWarning } from './inline-warning.js'
import { registerBrand } from './brand.js'
import { registerComputerTree } from './computers.js'
import { registerSessionPickers } from './session-pickers.js'
import { registerLeaderLabel } from './leader-label.js'
import { AwakeIndicator } from './awake.js'
import { registerPreview } from './preview.js'
import { registerPreviewChips } from './preview-chips.js'
import { BillingPanel } from './billing.js'
import { MemoryPanel, memoryStyles } from './memory.js'
import { UsageHeader, useUsage } from './usage.js'
import { RoadmapTab } from './roadmap.js'
import { registerSettings } from './settings.js'
import { useEffect } from 'react'
import { useWork } from './use-work.js'
import { agentName } from './presentation.js'
import { registerChat } from './chat.js'
import { Lanes, cardsFor } from './lanes.js'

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

// Retaining a parent while viewing an agent keeps the authoritative catalog live.
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { symphonaiAgents: unknown }
}

type SessionProps = ScopeStandardProps<'session'>
export interface Actions {
  openAgents(): void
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
  const { root, agents, leaderRunning } = useAgents(props)
  useEffect(() => props.retainLeader(root), [root, props.retainLeader])
  const { snapshot, unavailable } = useWork(root)
  const usage = useUsage(root, snapshot)
  const rows = [...agents.filter(agent => agent.id !== root), ...(snapshot?.agents.filter(saved => saved.role !== 'leader' && !agents.some(agent => agent.id === saved.id)).map(saved => ({ id: saved.id as SessionId, label: saved.label, running: false })) ?? [])]
  return <section className="symphonai-agents-panel" aria-label="Agents">
    <h2>Agents<InlineWarning message={snapshot?.error ?? (unavailable ? 'Work history is unavailable.' : undefined)}/></h2>
    {usage && <UsageHeader total={usage.total}/>}
    <Lanes session={root} conversation={id => id !== root && props.openAgent({parentSessionId: root, childSessionId: id as SessionId, mode: 'continuable'})} snapshot={snapshot} usage={usage} running={new Set([...rows.filter(agent => agent.running).map(agent => String(agent.id)), ...leaderRunning ? [root] : []])}/>
    <h2>Team</h2>
    <ul>{rows.map(agent => {
      const saved = snapshot?.agents.find(value => value.id === agent.id)
      return <li key={agent.id}>
        <span>{[saved ? agentName({ ...saved, model: undefined }, snapshot!.agents.indexOf(saved)) : agent.label, saved?.role ?? 'implementer', saved?.model?.name].filter(Boolean).join(' · ')}</span>
        <span> · {agent.running ? '● Running' : '○ Idle'}</span>
        {saved?.role !== 'planner' && <button type="button" onClick={() => props.openAgent({parentSessionId: root, childSessionId: agent.id, mode: 'continuable'})}>Open conversation</button>}
      </li>
    })}</ul>
    <MemoryPanel key={root} session={root}/>
    <BillingPanel/>
  </section>
}

const styles = `
.symphonai-more{position:relative;font:inherit}
.symphonai-more summary{cursor:pointer;list-style:none;border-radius:6px;padding:6px 8px}
.symphonai-more button{position:absolute;bottom:100%;left:0;z-index:1;min-width:110px;text-align:left;border:1px solid var(--dsw-alias-border-default,currentColor);border-radius:6px;padding:8px 12px;color:inherit;background:var(--dsw-alias-interactive-bg-default,Canvas);font:inherit;cursor:pointer}
.symphonai-more summary:hover,.symphonai-more button:hover{background:color-mix(in srgb,CanvasText 9%,Canvas)}

.symphonai-agents-action{font:inherit;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:7px;padding:5px 9px;cursor:pointer;white-space:normal}
.symphonai-agents-panel{box-sizing:border-box;padding:16px;color:inherit;font:inherit;overflow:auto;min-width:0;height:100%}
.symphonai-settings section{margin-block:20px}
.symphonai-settings small{font-size:12px}
.symphonai-settings input[type=number]{width:7em}
.symphonai-settings fieldset{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0;min-width:0}
.symphonai-settings label{display:flex;align-items:center;gap:6px;min-width:0}
.symphonai-settings select{max-width:100%;min-width:0;font:inherit;color:inherit;background:var(--dsh-surface,Canvas)}
.symphonai-agents-panel h2{font-size:16px;line-height:1.4;margin:0 0 16px}
.symphonai-agents-panel ul{list-style:none;padding:0;margin:8px 0}
.symphonai-agents-panel li{margin:4px 0}
.symphonai-agents-row{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;padding:12px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.symphonai-agents-row:hover,.symphonai-agents-row[aria-current]{background:color-mix(in srgb,currentColor 8%,transparent)}
.symphonai-agents-row :is(.symphonai-agents-title,.symphonai-agents-status){min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.symphonai-agents-label{display:flex;gap:4px;min-width:0;flex:1}
.symphonai-agents-status{max-width:45%}
.symphonai-decisions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
${memoryStyles}
.symphonai-cost-table{overflow-x:auto}
.symphonai-cost-table th,.symphonai-cost-table td{padding:4px 8px;text-align:left}
.symphonai-usage-total{overflow-wrap:anywhere}
.symphonai-work-entry{padding:10px 0;border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent);overflow-wrap:anywhere}
.symphonai-work-entry h3{font-size:14px;margin:12px 0 8px}
.symphonai-work-entry h4{font-size:13px;margin:10px 0 4px}
.symphonai-work-entry p{white-space:pre-wrap;font-size:13px;line-height:1.5;margin:4px 0}
.symphonai-work-entry ol{list-style:decimal;padding-left:22px}
.symphonai-work-entry ul{list-style:disc;padding-left:18px}
.symphonai-status-strip{box-sizing:border-box;flex:none;display:flex;align-items:center;gap:12px;width:calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));max-width:calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));margin:0 auto;padding:6px var(--dsh-composer-dock-inset);white-space:nowrap;overflow-x:auto;overflow-y:hidden}
.symphonai-status-strip button{flex-shrink:0;display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;padding:3px;cursor:pointer}
.symphonai-show-activity{margin-left:auto}
.symphonai-status-spinner{display:inline-flex;animation:symphonai-status-spin 1s linear infinite}
@keyframes symphonai-status-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.symphonai-status-spinner{animation:none}}
.symphonai-status-strip button:focus-visible,.symphonai-agents-action:focus-visible,.symphonai-agents-row:focus-visible{outline:2px solid currentColor;outline-offset:2px}
`

export const inject = ['uiConversation', 'slots', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace', 'configForms', 'contextMenus']
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.symphonaiBoard = ''
    style.textContent = styles
    document.head.append(style)
    return () => style.remove()
  })
  registerBrand(ctx)
  registerSettings(ctx)
  ctx.inject(['workspaces', 'conversation'], scope => registerSessionPickers(scope))
  registerLeaderLabel(ctx)
  registerComputerTree(ctx)
  registerPreviewChips(ctx)
  registerPreview(ctx)
  const actions: Actions = {
    openAgents: () => ctx.sidebarRight.openTab(KIND),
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
  const roadmapId = 'symphonai-roadmap'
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
    return <RoadmapTab key={root} sessionId={root} open={props.open}/>
  }))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'subagent-catalog', priority: -10, order: 10,
    inject: () => actions,
  }, AgentsAction))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'symphonai-awake', order: 20,
  }, AwakeIndicator))
}
