import { useEffect } from 'react'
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
interface Actions {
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
      running: (statuses.get(entry.id)?.running ?? summaries[entry.id]?.running) === true,
    }))
  return { root, agents, projection, sessionId }
}

function AgentsAction(props: SessionProps & Actions) {
  const { root, agents } = useAgents(props)
  useEffect(() => props.retainLeader(root), [root, props.retainLeader])
  const running = agents.filter(agent => agent.running).length
  return <button type="button" className="symphonai-agents-action" onClick={props.openAgents}
    aria-label={running > 0 ? `Agents, ${running} running` : 'Agents'}>
    Agents{running > 0 ? ` · ${running} running` : ''}
  </button>
}

function AgentsPanel(props: ScopeStandardProps<'session'> & Actions) {
  const { root, agents, projection, sessionId } = useAgents(props)
  useEffect(() => props.retainLeader(root), [root, props.retainLeader])
  return <section className="symphonai-agents-panel" aria-label="Agents">
    <h2>Agents</h2>
    <div className="symphonai-agents-leader">
      <strong>Leader</strong>
      <span>{sessionId === root ? 'Current conversation' : 'Leader conversation'}</span>
    </div>
    {projection?.state === 'error'
      ? <p role="status">Unable to load agents.</p>
      : projection === undefined || (projection.state === 'loading' && agents.length === 0)
        ? <p role="status">Loading agents…</p>
        : agents.length === 0 ? <p>No agents yet.</p> : null}
    <ul>
      {agents.map(agent => <li key={agent.id}>
        <button type="button" className="symphonai-agents-row"
          aria-current={agent.id === sessionId ? 'page' : undefined}
          onClick={() => props.openAgent({ parentSessionId: root, childSessionId: agent.id, mode: 'continuable' })}>
          <span className="symphonai-agents-label">{agent.label}</span>
          <span className="symphonai-agents-status"><span aria-hidden="true">{agent.running ? '●' : '○'}</span> {agent.running ? 'Running' : 'Idle'}</span>
        </button>
      </li>)}
    </ul>
  </section>
}

const styles = `
.symphonai-agents-action{font:inherit;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:7px;padding:5px 9px;cursor:pointer;white-space:normal}
.symphonai-agents-panel{box-sizing:border-box;padding:16px;color:inherit;font:inherit;overflow:auto;min-width:0;height:100%}
.symphonai-agents-panel h2{font-size:16px;line-height:1.4;margin:0 0 16px}
.symphonai-agents-leader{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;padding:12px 0;border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent)}
.symphonai-agents-leader span,.symphonai-agents-status{font-size:12px;opacity:.75}
.symphonai-agents-panel ul{list-style:none;padding:0;margin:8px 0}
.symphonai-agents-panel li{margin:4px 0}
.symphonai-agents-row{display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:8px;box-sizing:border-box;width:100%;padding:12px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.symphonai-agents-row:hover,.symphonai-agents-row[aria-current]{background:color-mix(in srgb,currentColor 8%,transparent)}
.symphonai-agents-label{overflow-wrap:anywhere;min-width:0;flex:1 1 110px}
.symphonai-agents-status{white-space:nowrap}
.symphonai-agents-action:focus-visible,.symphonai-agents-row:focus-visible{outline:2px solid currentColor;outline-offset:2px}
`

export const inject = ['slots', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'uiWorkspace']
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.symphonaiBoard = ''
    style.textContent = styles
    document.head.append(style)
    return () => style.remove()
  })
  const actions: Actions = {
    openAgents: () => ctx.sidebarRight.openTab(KIND),
    openAgent: address => ctx.uiWorkspace.openSession(address),
    retainLeader: id => {
      const reference = ctx.sessions.retain(id, { source: 'symphonaiAgents' })
      return () => reference.release()
    },
  }
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: ID, kind: KIND, title: () => 'Agents',
    guide: [{ id: 'agents', order: 10, title: () => 'Agents', description: () => 'Leader and agents in this conversation' }],
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: ID, inject: () => actions,
  }, AgentsPanel))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'subagent-catalog', priority: -10, order: 10,
    inject: () => actions,
  }, AgentsAction))
}
