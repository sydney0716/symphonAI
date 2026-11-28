import { useEffect, useState } from 'react'
import { IconChevronDownOutlineRegular, Menu, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { ComputersBridge } from '../../../../apps/shell/src/computer-contract.js'
import { computerBridge, DirectoryPicker, useComputerSnapshot } from './computers.js'
import { InlineWarning } from './inline-warning.js'

type WorkspaceId = Parameters<UiWorkspace['openWorkspace']>[0]
type PickerProps = PropsRuntime<'conversation.hero.workspace'> & {
  bridge: ComputersBridge
  context: Context
  switchDevice(id: string): Promise<void>
  pickWorkspace(id: WorkspaceId, pick: (id: WorkspaceId) => void): void
}

const styles = `
:has(>.symphonai-device-picker){reading-flow:flex-visual}
.symphonai-device-picker{order:-1;display:inline-flex;align-items:center;min-width:0}
.symphonai-device-picker button.symphonai-device-chip{display:inline-flex;align-items:center;gap:4px;min-width:0;min-height:28px;padding:0 8px;color:var(--dsw-alias-label-primary);background:transparent;border:0;border-radius:var(--dsw-radius-sm);font-size:13px;line-height:20px;font-weight:500;cursor:pointer}
.symphonai-device-picker .symphonai-device-chip:is(:hover,[aria-expanded=true]){background:var(--dsw-alias-interactive-bg-hover)}
.symphonai-device-chip svg{flex:none;color:var(--dsw-alias-label-caption)}
.symphonai-device-chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`

function HeroPickers({ bridge, context, switchDevice, pickWorkspace, open, anchorRef, selectedId, onPick, onClose, useWorkspaces, useSessions }: PickerProps) {
  const snapshot = useComputerSnapshot(bridge)
  const current = snapshot?.computers.find(computer => computer.id === snapshot.selected)
  const workspaces = useWorkspaces(state => state.items)
  const session = useSessions(state => state.ids.find(id => (state.byId[id]?.retainedBy.mainView ?? 0) > 0))
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const [error, setError] = useState('')
  const [switchingWorkspace, setSwitchingWorkspace] = useState<{ target: WorkspaceId; source: SessionId; release(): void }>()
  useEffect(() => switchingWorkspace?.release, [switchingWorkspace])
  useEffect(() => {
    if (switchingWorkspace && (session !== switchingWorkspace.source || selectedId !== switchingWorkspace.target)) {
      setSwitchingWorkspace(undefined)
    }
  }, [session, selectedId, switchingWorkspace])
  const selectWorkspace = (id: WorkspaceId) => {
    onClose()
    if (switchingWorkspace) return
    if (session && selectedId !== id) {
      const blocks = context.get('conversation')?.blocks
      const store = blocks?.storeFor(session)
      if (blocks && store && !store.getSnapshot()) {
        const block = { reason: 'Switching workspace…' }
        blocks.set(session, block)
        setSwitchingWorkspace({ target: id, source: session, release: () => {
          if (store.getSnapshot() === block) blocks.set(session, undefined)
        } })
      }
    }
    pickWorkspace(id, onPick)
  }
  const adopt = async (path: string) => {
    const workspace = await context.workspaces.create({ path })
    selectWorkspace(workspace.workspaceId)
  }
  const addWorkspace = () => {
    onClose()
    if (window.symphonaiShell?.readOnlyPreview) return
    setError('')
    if (window.symphonaiShell?.computer?.remote) setDirectoryOpen(true)
    else void context.uiWorkspace.pickDirectory().then(path => path ? adopt(path) : undefined,
      () => { setDirectoryOpen(true) }).catch(() => setError('Could not add the workspace.'))
  }
  return <>
    <style>{styles}</style>
    <span className="symphonai-device-picker">
      <Menu open={deviceOpen && !open} portal autoFocus selectedId={current?.id} onClose={() => setDeviceOpen(false)}
        anchor={<button type="button" className="symphonai-device-chip" aria-label="Device" aria-haspopup="menu"
          aria-expanded={deviceOpen && !open} title={current?.label} disabled={!current || !!switchingWorkspace}
          onClick={() => { onClose(); setError(''); setDeviceOpen(value => !value || open) }}>
          <span>{current ? `Device · ${current.label}` : 'Device'}</span><IconChevronDownOutlineRegular size={12}/>
        </button>}>
        {snapshot?.computers.map(computer => <MenuItemButton key={computer.id} current={computer.id === current?.id}
          disabled={computer.state !== 'connected'}
          disabledReason={computer.state === 'connected' ? undefined : computer.error ?? (computer.state === 'reconnecting' ? 'Reconnecting' : 'Computer is offline')}
          onSelect={() => {
            setDeviceOpen(false)
            if (computer.id !== current?.id) void switchDevice(computer.id).catch(() => setError('Could not switch devices. The draft is still here.'))
          }}>{computer.label}</MenuItemButton>)}
      </Menu>
      <InlineWarning message={error}/>
    </span>
    <Menu open={open && !!anchorRef} anchor={null} anchorRef={anchorRef} portal autoFocus selectedId={selectedId} onClose={onClose}
      items={workspaces.map(workspace => ({ id: workspace.workspaceId, disabled: !!switchingWorkspace,
        label: <span title={workspace.path}>{workspace.title}</span> }))}
      onSelect={id => {
        if (id === 'add-workspace') { addWorkspace(); return }
        const workspace = workspaces.find(workspace => workspace.workspaceId === id)
        if (workspace) selectWorkspace(workspace.workspaceId)
      }}
      footer={[{ id: 'add-workspace', label: 'Add workspace…', disabled: !!switchingWorkspace }]}/>
    {directoryOpen && <DirectoryPicker list={path => context.uiWorkspace.listDirectory(path)} create={adopt} close={() => setDirectoryOpen(false)}/>}
  </>
}

export function registerSessionPickers(ctx: Context) {
  const bridge = computerBridge()
  if (!bridge) return
  const sessions = ctx.sessions as unknown as ISessions
  let pendingDraft = ''
  let pendingNewSession = false
  const mainSession = () => {
    const { ids, byId } = sessions.list.getSnapshot()
    return ids.find(id => (byId[id]?.retainedBy.mainView ?? 0) > 0)
  }
  const inputFor = (id: SessionId | undefined) => {
    const scope = id === undefined ? undefined : sessions.scope(id)
    return scope ? ctx.get('conversation')?.input.for(scope) : undefined
  }
  const openWithDraft = (workspace: WorkspaceId) => {
    const draft = pendingDraft
    return ctx.uiWorkspace.openWorkspace(workspace, id => {
      const binding = sessions.binding(id)
      const input = ctx.get('conversation')?.input
      if (!binding || !input) throw new Error('Conversation draft is unavailable.')
      if (inputFor(id)?.state.getSnapshot().draft !== draft
        && input.requestDraftInitialization(binding, { prompt: draft, whenDraftExists: 'append' }) === 'blocked') {
        throw new Error('Conversation draft is busy.')
      }
      if (pendingDraft === draft) pendingDraft = ''
    })
  }
  const startIncoming = () => {
    const list = ctx.workspaces.list.getSnapshot()
    if (!pendingNewSession || list.phase !== 'ready') return
    pendingNewSession = false
    const id = mainSession()
    const workspace = list.items.find(item => id !== undefined && item.sessionIds.includes(id)) ?? list.items[0]
    if (workspace && pendingDraft) void openWithDraft(workspace.workspaceId).catch(() => {})
    else ctx.uiWorkspace.startSession()
  }
  ctx.effect(() => {
    const stopActions = bridge.receive(action => {
      if (action.type === 'open') {
        const id = action.sessionId as SessionId
        if (mainSession() === id) {
          const row = sessions.list.getSnapshot().byId[id]
          if (row && !row.blank) void bridge.activeConversation(id, row.displayTitle).catch(() => {})
        }
        ctx.uiWorkspace.openSession(id)
      } else {
        if (action.draft) pendingDraft = action.draft
        pendingNewSession = true
        startIncoming()
      }
    })
    let announced = false
    const ready = () => {
      if (announced || ctx.workspaces.list.getSnapshot().phase !== 'ready' || sessions.list.getSnapshot().phase !== 'ready') return
      announced = true
      void bridge.ready().catch(() => {})
    }
    const stopWorkspaces = ctx.workspaces.list.subscribe(() => { startIncoming(); ready() })
    const stopSessions = sessions.list.subscribe(ready)
    ready()
    return () => { stopActions(); stopWorkspaces(); stopSessions() }
  })
  ctx.slots.inject('conversation.hero.workspace', () => ctx.slots.register({
    name: 'conversation.hero.workspace', priority: -10,
    inject: () => ({
      bridge, context: ctx,
      switchDevice: async (id: string) => {
        if (window.symphonaiShell?.readOnlyPreview) return bridge.start(id, '')
        const current = inputFor(mainSession())?.state.getSnapshot()
        if (current && current.phase !== 'plain' && current.phase !== 'claimed') throw new Error('Conversation draft is busy.')
        await bridge.start(id, current?.draft || pendingDraft)
      },
      pickWorkspace: (id: WorkspaceId, pick: (id: WorkspaceId) => void) => {
        if (pendingDraft) void openWithDraft(id).catch(() => {})
        else pick(id)
      },
    }),
  }, HeroPickers))
}
