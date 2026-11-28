import { InlineWarning } from './inline-warning.js'
import { useEffect, useState, useRef, type RefCallback } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime, SlotHookFactory } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ComputerCatalog, ComputerSnapshot, ComputersBridge, ConversationRow } from '../../../../apps/shell/src/computer-contract.js'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'

type UseSectionScroller = () => { bindScrollerRef: RefCallback<HTMLElement> }
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.workspaces': {
      kind: 'single'
      scope: 'root'
      owner: { wide: boolean; expandSidebar(): void }
      hookContext: { useSectionScroller: UseSectionScroller }
      inject: { hooks: { sectionScroller: SlotHookFactory<'sidebar.workspaces', UseSectionScroller> } }
    }
  }
}

export function computerBridge() {
  return (window.symphonaiShell as { computerTree?: ComputersBridge } | undefined)?.computerTree
}

export function useComputerSnapshot(bridge: ComputersBridge | undefined) {
  const [data, setData] = useState<ComputerSnapshot>()
  useEffect(() => {
    if (!bridge) return
    let mounted = true
    let revision = 0
    const refresh = () => {
      const attempt = ++revision
      void bridge.snapshot().then(next => { if (mounted && attempt === revision) setData(next) }, () => {})
    }
    const cleanup = bridge.subscribe(refresh)
    refresh()
    return () => { mounted = false; cleanup() }
  }, [bridge])
  return data
}

const styles = `
.symphonai-computer-tree{min-height:0;overflow:auto;flex:1 1 auto;padding:4px 8px;font:inherit}
.symphonai-computer-tree ul{list-style:none;margin:0;padding:0}
.symphonai-computer-tree details details{margin-left:12px}
.symphonai-computer-tree summary{padding:5px 3px;cursor:pointer;overflow-wrap:anywhere}
.symphonai-computer-tree button{font:inherit;color:inherit;background:transparent;border:0;border-radius:5px;cursor:pointer;padding:4px 6px;text-align:left}
.symphonai-computer-tree button:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
.symphonai-computer-tree button:disabled{cursor:default;opacity:.6}
.symphonai-computer-tree summary button{font-weight:600}
.symphonai-computer-tree .computer-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#87919f;margin-inline:4px}
.symphonai-computer-tree [data-state=connected]>.computer-dot{background:#2f9c64}
.symphonai-computer-tree [data-state=reconnecting]>.computer-dot{background:#b67a13}
.symphonai-computer-tree .computer-offline ul{opacity:.55}
.symphonai-computer-tree .conversation-row{display:flex;width:100%;gap:5px;align-items:center;justify-content:space-between}
.symphonai-computer-tree .conversation-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.symphonai-computer-tree .conversation-row small{white-space:nowrap;opacity:.75}
.symphonai-computer-tree .conversation-row[aria-current]{background:color-mix(in srgb,currentColor 13%,transparent)}
`

function timeLabel(time: number) {
  if (!Number.isFinite(time) || time <= 0) return ''
  const elapsed = Math.max(0, Math.floor((Date.now() - time) / 60_000))
  if (elapsed < 1) return 'now'
  if (elapsed < 60) return elapsed + 'm'
  if (elapsed < 1440) return Math.floor(elapsed / 60) + 'h'
  return Math.floor(elapsed / 1440) + 'd'
}

type DirectoryListing = { path: string; entries: { path: string; name: string }[]; crumbs: { path: string; name: string }[] }

export function DirectoryPicker({ list, create, close }: {
  list(path?: string): Promise<DirectoryListing>
  create(path: string): Promise<void>
  close(): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [listing, setListing] = useState<DirectoryListing>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const browse = async (path?: string) => {
    setBusy(true)
    setError('')
    try { setListing(await list(path)) }
    catch { setError('Could not read that directory.') }
    finally { setBusy(false) }
  }
  useEffect(() => {
    dialog.current?.showModal()
    void browse()
  }, [])
  return <dialog ref={dialog} aria-label="Select Workspace Directory" style={{ width: 'min(480px, 80vw)' }} onCancel={close}>
    <h3>Select Workspace Directory<InlineWarning message={error}/></h3>
    <p>{listing?.path ?? 'Loading…'}</p>
    <div style={{ maxHeight: '40vh', overflow: 'auto' }}>
      {listing?.crumbs.slice(0, -1).at(-1) && <button type="button" disabled={busy}
        onClick={() => { void browse(listing.crumbs.slice(0, -1).at(-1)?.path) }}>Parent directory</button>}
      <ul>{listing?.entries.map(entry => <li key={entry.path}>
        <button type="button" disabled={busy} onClick={() => { void browse(entry.path) }}>{entry.name}</button>
      </li>)}</ul>
    </div>
    <button type="button" onClick={close}>Cancel</button>{' '}
    <button type="button" disabled={busy || !listing} onClick={() => {
      if (!listing) return
      setBusy(true)
      void create(listing.path).then(close, () => { setError('Could not add the workspace.'); setBusy(false) })
    }}>Open</button>
  </dialog>
}

type TreeProps = PropsRuntime<'sidebar.workspaces'> & { bridge: ComputersBridge }

function ComputerTree({ bridge, useSessions, useSessionStatus, useWorkspaces, useSectionScroller, wide, expandSidebar }: TreeProps) {
  const snapshot = useComputerSnapshot(bridge)
  const ownComputer = window.symphonaiShell?.computer?.id
  const list = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const statuses = useSessionStatus(state => state)
  const { bindScrollerRef } = useSectionScroller()
  const [failure, setFailure] = useState<{ id?: string; text: string }>()
  const run = (action: Promise<unknown>, id: string) => {
    setFailure(undefined)
    void action.catch(() => setFailure({ id, text: 'Could not complete the computer action.' }))
  }
  const archived = new Set(workspaces.archivedSessionIds)
  const group = new Set(workspaces.items.flatMap(workspace => [...workspace.sessionIds]))
  const row = (id: SessionId): ConversationRow[] => {
    const item = list.byId[id]
    if (!item || item.blank || item.origin === 'subagent' || archived.has(id)) return []
    const status = statuses.get(id)
    return [{ id, title: item.displayTitle, running: status?.running ?? item.running,
      waiting: Boolean(status?.pendingInteraction), updatedAt: item.updatedAt }]
  }
  const own = {
    workspaces: workspaces.items.map(workspace => ({ id: workspace.workspaceId, title: workspace.title, conversations: workspace.sessionIds.flatMap(row) })),
    ungrouped: list.ids.filter(id => !group.has(id)).flatMap(row),
  } satisfies ComputerCatalog
  const selectedConversation = list.ids.find(id => (list.byId[id]?.retainedBy.mainView ?? 0) > 0)
  const selectedItem = selectedConversation && list.byId[selectedConversation]
  useEffect(() => {
    if (selectedItem && !selectedItem.blank) {
      void bridge.activeConversation(selectedConversation!, selectedItem.displayTitle).catch(() => {})
    }
  }, [bridge, ownComputer, selectedConversation, selectedItem && selectedItem.displayTitle, snapshot?.selected])
  const renderRows = (computerId: string, rows: ConversationRow[], active: boolean, disabled: boolean) => <ul>
    {[...rows].sort((a, b) => b.updatedAt - a.updatedAt).map(item => {
      const current = active && item.id === selectedConversation
      return <li key={item.id}>
        <button type="button" className="conversation-row" aria-current={current ? 'page' : undefined}
          onClick={() => run(bridge.openConversation(computerId, item.id), computerId)}>
          <span className="conversation-title">{item.title}</span>
          {!disabled && item.waiting ? <small aria-label="Waiting">Waiting</small> : !disabled && item.running ? <small aria-label="Running">Running</small> : null}
          <small title={item.updatedAt ? new Date(item.updatedAt).toLocaleString() : undefined}>{timeLabel(item.updatedAt)}</small>
        </button>
      </li>
    })}
  </ul>
  if (!wide) return <button type="button" aria-label="Show computers" title="Show computers" onClick={expandSidebar}>▤</button>
  return <div className="symphonai-computer-tree" aria-label="Computers" ref={bindScrollerRef}>
    <style>{styles}</style>
    {snapshot?.computers.map(computer => {
      const active = computer.id === snapshot.selected
      const disabled = computer.state !== 'connected'
      const catalog = computer.id === ownComputer && !disabled && !window.symphonaiShell?.readOnlyPreview ? own : computer.catalog
      return <details key={computer.id} open={!computer.collapsed} onToggle={event => {
        const closed = !event.currentTarget.open
        if (closed !== computer.collapsed) run(bridge.setCollapsed(computer.id, closed), computer.id)
      }}>
        <summary data-state={computer.state}><span className="computer-dot" role="img" aria-label={computer.state} title={computer.state}/>
          <strong>{computer.label}</strong>
          <InlineWarning message={[computer.error, (failure?.id ? failure.id === computer.id : active) ? failure?.text : undefined].filter(Boolean).join(' · ')}/>
        </summary>
        <div className={disabled ? 'computer-offline' : undefined}>
          {disabled && computer.remote && <button type="button" onClick={() => run(bridge.reconnect(computer.id), computer.id)}>Reconnect</button>}
          {computer.error && computer.canCopy && <button type="button" onClick={() => run(bridge.copyCommand(computer.id), computer.id)}>Copy command</button>}
          {catalog?.workspaces.filter(workspace => workspace.conversations.length > 0).map(workspace => <details key={workspace.id} open>
            <summary>{workspace.title}</summary>
            {renderRows(computer.id, workspace.conversations, active, disabled)}
          </details>)}
          {catalog && renderRows(computer.id, catalog.ungrouped, active, disabled)}
        </div>
      </details>
    })}
  </div>
}

export function registerComputerTree(ctx: Context) {
  const bridge = computerBridge()
  if (!bridge) return
  ctx.effect(() => {
    const list = (ctx.sessions as unknown as ISessions).list
    const publish = () => {
      const { byId, ids, phase } = list.getSnapshot()
      if (phase !== 'ready') return
      void bridge.publishConversationIds(ids.filter(id => byId[id] && byId[id].origin !== 'subagent' && !byId[id].blank)).catch(() => {})
    }
    const stop = list.subscribe(publish)
    publish()
    return stop
  })
  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register({
    name: 'sidebar.workspaces', priority: -10,
    inject: () => ({ bridge }),
  }, ComputerTree))
}
