import { InlineWarning } from './inline-warning.js'
import { IconFolderCloseRegular, IconFolderOpenRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useState, useRef, type ReactNode, type RefCallback } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime, SlotHookFactory } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ComputerCatalog, ComputerSnapshot, ComputersBridge, ConversationRow } from '../../../../apps/shell/src/computer-contract.js'
import { LoadingStatus, Skeleton } from './skeleton.js'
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
  const [browsing, setBrowsing] = useState(true)
  const [delayed, setDelayed] = useState(false)
  const [creating, setCreating] = useState(false)
  const busy = browsing || creating
  const placeholder = browsing && (!listing || delayed)
  const [error, setError] = useState('')
  const browse = async (path?: string) => {
    setBrowsing(true)
    setDelayed(false)
    setError('')
    try { setListing(await list(path)) }
    catch { setError('Could not read that directory.') }
    finally { setBrowsing(false) }
  }
  useEffect(() => {
    dialog.current?.showModal()
    void browse()
  }, [])
  useEffect(() => {
    if (!browsing || !listing) return
    const timer = setTimeout(() => setDelayed(true), 200)
    return () => clearTimeout(timer)
  }, [browsing, listing])
  return <dialog ref={dialog} aria-label="Select Workspace Directory" style={{ width: 'min(480px, 80vw)' }} onCancel={close}>
    <h3>Select Workspace Directory<InlineWarning message={error}/></h3>
    <LoadingStatus active={browsing}>Loading directory</LoadingStatus>
    <div aria-busy={browsing} data-symphonai-directory-delayed={placeholder && delayed ? '' : undefined}>
      <p>{placeholder ? <Skeleton width="64%"/> : listing?.path}</p>
      <div className="symphonai-directory-list">
        {placeholder ? <ul aria-hidden="true">{['64%', '48%', '56%', '36%', '52%'].map(width =>
          <li key={width} className="symphonai-skeleton-control"><Skeleton width={width}/></li>)}</ul> : <>
          {listing?.crumbs.slice(0, -1).at(-1) && <button type="button" disabled={busy}
            onClick={() => { void browse(listing.crumbs.slice(0, -1).at(-1)?.path) }}>Parent directory</button>}
          <ul>{listing?.entries.map(entry => <li key={entry.path}>
            <button type="button" disabled={busy} onClick={() => { void browse(entry.path) }}>{entry.name}</button>
          </li>)}</ul>
        </>}
      </div>
    </div>
    <button type="button" onClick={close}>Cancel</button>{' '}
    <button type="button" disabled={busy || !listing} onClick={() => {
      if (!listing) return
      setCreating(true)
      void create(listing.path).then(close, () => { setError('Could not add the workspace.'); setCreating(false) })
    }}>Open</button>
  </dialog>
}

type TreeProps = PropsRuntime<'sidebar.workspaces'> & { bridge: ComputersBridge }

function ComputerTree({ bridge, useSessions, useSessionStatus, useWorkspaces, useSectionScroller, wide }: TreeProps) {
  const snapshot = useComputerSnapshot(bridge)
  const pending = snapshot?.pending
  const ownComputer = window.symphonaiShell?.computer?.id
  const list = useSessions(state => state)
  const workspaces = useWorkspaces(state => state)
  const statuses = useSessionStatus(state => state)
  const { bindScrollerRef } = useSectionScroller()
  const [failedComputer, setFailedComputer] = useState<string>()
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
      const current = pending ? pending.owner === computerId && pending.id === item.id : active && item.id === selectedConversation
      return <li key={item.id}>
        <button type="button" className="symphonai-conversation-row" aria-current={current ? 'page' : undefined}
          onClick={() => {
            setFailedComputer(undefined)
            void bridge.openConversation(computerId, item.id).catch(() => setFailedComputer(computerId))
          }}>
          <span className="symphonai-computer-tree-title" title={item.title}>{current && pending ? pending.title : item.title}</span>
          {!disabled && item.waiting ? <small aria-label="Question">Question</small> : !disabled && item.running ? <small aria-label="Running">Running</small> : null}
          <small title={item.updatedAt ? new Date(item.updatedAt).toLocaleString() : undefined}>{timeLabel(item.updatedAt)}</small>
        </button>
      </li>
    })}
  </ul>
  if (!wide) return null
  return <div className="symphonai-computer-tree" aria-label="Computers" ref={bindScrollerRef}>
    {snapshot?.computers.map(computer => {
      const active = computer.id === snapshot.selected
      const disabled = computer.state !== 'connected'
      let catalog = computer.id === ownComputer && !disabled && !window.symphonaiShell?.readOnlyPreview ? own : computer.catalog
      if (pending?.owner === computer.id && !catalog?.ungrouped.some(row => row.id === pending.id) &&
          !catalog?.workspaces.some(group => group.conversations.some(row => row.id === pending.id))) {
        const row = { id: pending.id, title: pending.title, running: false, waiting: false, updatedAt: 0 }
        catalog = { workspaces: catalog?.workspaces ?? [], ungrouped: [...(catalog?.ungrouped ?? []), row] }
      }
      return <details key={computer.id} open={!computer.collapsed || pending?.owner === computer.id} onToggle={event => {
        const closed = !event.currentTarget.open
        if (closed !== computer.collapsed) void bridge.setCollapsed(computer.id, closed).catch(() => {})
      }}>
        <summary data-state={computer.state}>
          <span className="symphonai-computer-tree-icon">
            <span className="symphonai-computer-dot" role="img" aria-label={computer.state} title={computer.state}/>
          </span>
          <strong className="symphonai-computer-tree-title" title={computer.label}>{computer.label}</strong>
          {!disabled && failedComputer === computer.id && <InlineWarning message="Couldn't open this conversation."/>}
        </summary>
        <div className={disabled ? 'symphonai-computer-offline' : undefined}>
          {catalog?.workspaces.filter(workspace => workspace.conversations.length > 0).map(workspace => <details key={workspace.id} open>
            <summary>
              <span className="symphonai-computer-tree-icon" aria-hidden="true">
                <IconFolderOpenRegular size={16}/>
                <IconFolderCloseRegular size={16}/>
              </span>
              <span className="symphonai-computer-tree-title" title={workspace.title}>{workspace.title}</span>
            </summary>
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
  if (window.symphonaiShell?.computer?.id === 'local' && !window.symphonaiShell.readOnlyPreview) {
    ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
      name: 'conversation.hero.frame', id: 'symphonai-pending',
    }, function PendingConversation({ children }: { children: ReactNode }) {
      const snapshot = useComputerSnapshot(bridge)
      const pending = snapshot?.pending
      useEffect(() => {
        if (!pending) return
        const signal = ctx.layout.beginNavigation()
        const cancel = async () => {
          if ((await bridge.snapshot()).pending) await bridge.start('local', '')
        }
        signal.addEventListener('abort', cancel, { once: true })
        return () => signal.removeEventListener('abort', cancel)
      }, [pending?.id])
      if (!pending) return children
      const loading = snapshot.computers.find(computer => computer.id === pending.owner)?.state !== 'offline'
      return <div className="symphonai-pending-conversation">
        <span>{pending.title}</span>
        <LoadingStatus active={loading}>Loading conversation</LoadingStatus>
        {loading && <div className="symphonai-pending-messages" aria-busy="true">
          <Skeleton width="40%" height={28}/>
          <Skeleton width="76%"/>
          <Skeleton width="58%"/>
        </div>}
      </div>
    }))
  }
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
