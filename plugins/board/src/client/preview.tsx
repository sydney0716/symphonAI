import { InlineWarning } from './inline-warning.js'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import {
  Button, Checkbox, IconChevronDownOutlineRegular, IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular, IconLoadingOutlineRegular, IconRefreshOutlineRegular,
  IconStopFillRegular, IconTriangleRightFillRegular, Menu, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AppPreviewTarget, ShellPreview } from '../../../../apps/shell/src/preview-contract.js'
import type { WorkResponse } from '../work.js'
import { PreviewChip, previewNote, previewNoteText, type PreviewNote } from './preview-chips.js'
import { refreshWork, useWork } from './use-work.js'

// The optional rc.5 Document Preview package owns this session-scoped slot.
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.right.tab.document.actions': {
      kind: 'list'
      scope: 'session'
      owner: { readonly absolutePath: string }
    }
  }
}

declare global {
  interface Window {
    symphonaiShell?: { version: string; platform: string; readOnlyPreview?: boolean; computer?: { id: string; remote: boolean }; preview?: ShellPreview }
  }
}

interface GuestView extends HTMLElement {
  loadURL(url: string): Promise<void>
  getURL(): string
  getWebContentsId(): number
  canGoBack(): boolean
  canGoForward(): boolean
  goBack(): void
  goForward(): void
  reload(): void
}

type SavedNote = PreviewNote & { includeScreenshot: boolean }
type Draft = SavedNote & { index?: number }
type PreviewProps = PropsRuntime<'sidebar.right.pane.tab'>


function parseAddress(input: string) {
  try {
    const url = new URL(input.trim())
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.href.length <= 8192) return url
  } catch { /* Invalid address. */ }
}

const route = 'symphonai/preview-target'
const previewId = 'symphonai-preview'
const appTarget: AppPreviewTarget = 'symphonai:this-app'
type Status = {
  preview?: WorkResponse['preview']
  revision?: number
  launches?: { name: string; port: number; running: boolean }[]
  staticFiles?: { name: string; port: number }[]
  error?: string
}
type PreviewAction = { action: 'file'; file: string } | { action: 'start' | 'stop'; name: string }

async function updatePreview(session: string, action: PreviewAction, signal?: AbortSignal) {
  const reply = await fetch(new URL(route, document.baseURI), {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session, ...action }),
  }).catch(() => undefined)
  const body = await reply?.json().catch(() => undefined) as { error?: string } | undefined
  if (!reply?.ok || body === undefined) throw new Error(body?.error || 'Preview is unavailable.')
  refreshWork(session)
}

function usePreviewStatus(sessionId: string, visible: boolean, refresh = 0) {
  const [status, setStatus] = useState<Status>()
  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const url = new URL(route, document.baseURI)
        url.searchParams.set('session', sessionId)
        const reply = await fetch(url, { cache: 'no-store', signal: controller.signal })
        const next = await reply.json() as Status
        if (!controller.signal.aborted) setStatus(next)
      } catch { /* Retain the current preview while the host reconnects. */ }
      finally { if (!controller.signal.aborted) timer = setTimeout(() => { void poll() }, 1000) }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [sessionId, visible, refresh])
  return status
}

function NativePreview({ sessionId, useTabInfo, bridge, remote }: PreviewProps & { bridge: ShellPreview; remote: boolean }) {
  const visible = useTabInfo().tab.visible
  const previous = useRef<Status>()
  const frame = useRef<HTMLDivElement>(null)
  const view = useRef<GuestView | null>(null)
  const id = useRef<number | undefined>()
  const action = useRef<AbortController>()
  const [target, setTarget] = useState<string>()
  const [launch, setLaunch] = useState<{ target: string }>()
  const own = launch?.target === appTarget
  const [address, setAddress] = useState('')
  const [state, setState] = useState({ ready: false, back: false, forward: false })
  const [loadFailed, setLoadFailed] = useState(false)
  const [picking, setPicking] = useState(false)
  const [notes, setNotes] = useState<SavedNote[]>([])
  const [draft, setDraft] = useState<Draft>()
  const submission = useRef<{ id: string; address: string }>()
  const sending = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState<PreviewAction>()
  const [pagesOpen, setPagesOpen] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const status = usePreviewStatus(sessionId, visible, refresh)
  const source = status?.preview?.source
  const projectPage = status?.preview &&
    !(source?.kind === 'launch' && status.launches?.some(row => row.name === source.name)) &&
    !(source?.kind === 'file' && status.staticFiles?.some(row => row.name === source.file))
  useEffect(() => {
    if (!status) return
    const old = previous.current
    previous.current = status
    const saved = status.preview && parseAddress(status.preview.target)
    if (!saved) {
      if (!own) setLoadFailed(!!status.preview)
      if (old?.preview && !own) {
        setTarget(undefined)
        setLaunch(undefined)
        setAddress('')
        setState({ ready: false, back: false, forward: false })
      }
      return
    }
    if (old?.preview?.target !== saved.href || old?.preview?.request !== status.preview?.request) {
      setTarget(saved.href)
      setAddress(saved.href)
      setMessage('')
      setLoadFailed(false)
      setState({ ready: false, back: false, forward: false })
      const guest = view.current
      if (!own && guest?.isConnected && id.current !== undefined) {
        void guest.loadURL(saved.href).catch((error: { code?: string; errno?: number }) => {
          if (view.current === guest && error?.code !== 'ERR_ABORTED' && error?.errno !== -3) setLoadFailed(true)
        })
      } else setLaunch({ target: saved.href })
    } else if (!own && source?.kind === 'launch' &&
      old?.launches?.some(row => row.name === source.name && row.running) &&
      !status.launches?.some(row => row.name === source.name && row.running)) {
      setLaunch(undefined)
      setLoadFailed(false)
      setState({ ready: false, back: false, forward: false })
    } else if (old?.revision !== undefined && status.revision !== undefined && old.revision !== status.revision && id.current !== undefined && !own) {
      view.current?.reload()
    }
  }, [status])

  useEffect(() => {
    const panel = frame.current
    if (!launch || !panel) return
    setState({ ready: false, back: false, forward: false })
    const guest = document.createElement('webview') as GuestView
    view.current = guest
    guest.setAttribute('partition', 'persist:symphonai-preview')
    guest.setAttribute('aria-label', 'Preview page')
    const fit = () => {
      const { innerWidth: width, innerHeight: height } = window
      const scale = Math.min(panel.clientWidth / width, panel.clientHeight / height, 1)
      guest.style.width = width + 'px'
      guest.style.height = height + 'px'
      guest.style.left = (panel.clientWidth - width * scale) / 2 + 'px'
      guest.style.top = (panel.clientHeight - height * scale) / 2 + 'px'
      guest.style.transform = 'scale(' + scale + ')'
    }
    const resize = own ? new ResizeObserver(fit) : undefined
    if (resize) {
      guest.classList.add('symphonai-app-preview')
      resize.observe(panel)
      window.addEventListener('resize', fit)
      fit()
    }
    let mounted = true
    let navigation = 0
    const synchronize = () => {
      try {
        id.current = guest.getWebContentsId()
        if (remote || own) {
          const current = ++navigation
          void bridge.address(id.current).then(href => {
            if (mounted && current === navigation) setAddress(href)
          }, () => {})
        } else {
          const href = guest.getURL()
          if (href) setAddress(href)
        }
        setState({ ready: true, back: guest.canGoBack(), forward: guest.canGoForward() })
      } catch { /* Electron may still be attaching the guest. */ }
    }
    const unsubscribe = bridge.onPick(event => {
      if (event.id !== id.current) return
      setPicking(false)
      if (event.type === 'picked') {
        setDraft({ element: event.element, text: '', includeScreenshot: false })
        setMessage('')
      } else if (event.type === 'failed') setMessage('The element could not be recorded.')
    })
    const failed = (event: Event) => {
      const failure = event as Event & { isMainFrame?: boolean; errorCode?: number }
      if (failure.isMainFrame && failure.errorCode !== -3) {
        setLoadFailed(true)
        setState({ ready: false, back: false, forward: false })
      }
    }
    guest.addEventListener('dom-ready', synchronize)
    guest.addEventListener('did-navigate', synchronize)
    guest.addEventListener('did-navigate-in-page', synchronize)
    guest.addEventListener('did-fail-load', failed)
    void bridge.authorize(launch.target).then(source => {
      if (!mounted) return
      guest.setAttribute('src', source)
      panel.append(guest)
    }, () => { if (mounted) setLoadFailed(true) })
    return () => {
      mounted = false
      resize?.disconnect()
      if (resize) window.removeEventListener('resize', fit)
      unsubscribe()
      if (id.current !== undefined) void bridge.pick(id.current, false).catch(() => {})
      id.current = undefined
      view.current = null
      guest.remove()
    }
    // Create one guest when the conversation gets its first address. Later
    // navigation uses loadURL so Back and Forward retain that guest's history.
  }, [launch, bridge, remote, own])

  useEffect(() => () => { action.current?.abort() }, [])
  useEffect(() => {
    if (visible || id.current === undefined) return
    void bridge.pick(id.current, false).catch(() => {})
    setPicking(false)
  }, [visible, bridge])

  const perform = async (request: PreviewAction) => {
    if (action.current) return
    const controller = new AbortController()
    action.current = controller
    setBusy(request)
    setMessage('')
    try {
      await updatePreview(sessionId, request, controller.signal)
      if (!controller.signal.aborted) setRefresh(value => value + 1)
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error && error.message || 'Preview is unavailable.')
    } finally {
      action.current = undefined
      if (!controller.signal.aborted) setBusy(undefined)
    }
  }

  const togglePick = async () => {
    if (id.current === undefined) return
    const next = !picking
    setPicking(next)
    setMessage('')
    try {
      await bridge.pick(id.current, next)
      if (next) view.current?.focus()
    } catch {
      setPicking(false)
      setMessage('Picking is unavailable on this page.')
    }
  }
  const send = async () => {
    const page = parseAddress(address || target || '')
    if (!page || !notes.length || draft || picking || sending.current) return
    sending.current = true
    setSubmitting(true)
    setMessage('')
    try {
      if (!submission.current) {
        const current = remote && id.current !== undefined ? await bridge.address(id.current).catch(() => page.href) : page.href
        submission.current = { id: crypto.randomUUID(), address: current }
      }
      const { id: requestId, address: previewAddress } = submission.current
      const reply = await fetch(new URL('symphonai/preview-send', document.baseURI), {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: sessionId, requestId, clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          text: previewNoteText(previewAddress, notes),
          images: notes.flatMap(({ includeScreenshot, element }) => includeScreenshot && element.screenshot ? [element.screenshot] : []),
        }),
      }).catch(() => undefined)
      const body = await reply?.json().catch(() => undefined) as { accepted?: boolean; error?: string } | undefined
      if (!reply?.ok || body?.accepted !== true) throw new Error(body?.error || 'Could not send preview notes.')
      submission.current = undefined
      setNotes([])
      setMessage('Sent.')
    } catch (error) { setMessage(error instanceof Error && error.message || 'Could not send preview notes.') }
    finally { sending.current = false; setSubmitting(false) }
  }

  const selectPreview = (destination: string) => {
    setMessage('')
    setAddress('')
    setPicking(false)
    setLoadFailed(false)
    setState({ ready: false, back: false, forward: false })
    setTarget(destination)
    setLaunch({ target: destination })
  }
  const reload = () => {
    setLoadFailed(false)
    if (id.current !== undefined) view.current?.reload()
    else if (target) setLaunch({ target })
    else setRefresh(value => value + 1)
  }
  const pages = [
    ...(projectPage ? [{ id: 'project', label: 'Project preview' }] : []),
    ...(status?.launches ?? []).map(row => ({ id: 'launch:' + row.name, label: row.name })),
    ...(status?.staticFiles ?? []).map(row => ({ id: 'file:' + row.name, label: row.name })),
    { id: 'app', label: 'SymphonAI (this app)' },
  ]
  const selectedId = busy?.action === 'start' ? 'launch:' + busy.name
    : busy?.action === 'file' ? 'file:' + busy.file
    : own ? 'app'
    : !target ? undefined
    : projectPage ? 'project'
    : source?.kind === 'launch' ? 'launch:' + source.name
    : source?.kind === 'file' ? 'file:' + source.file : undefined
  const selected = pages.find(page => page.id === selectedId)
  const selectedLaunch = status?.launches?.find(row => 'launch:' + row.name === selectedId)
  const launchAction = busy?.action === 'stop' ? 'Stopping…' : busy?.action === 'start' ? 'Starting…'
    : selectedLaunch?.running ? 'Stop' : 'Start'
  const LaunchIcon = busy ? IconLoadingOutlineRegular : selectedLaunch?.running ? IconStopFillRegular : IconTriangleRightFillRegular
  const locked = !!busy || !!draft || picking || submitting
  const ready = state.ready && !loadFailed
  const pageMessage = busy?.action === 'start' || busy?.action === 'file' ? 'Starting…'
    : loadFailed ? 'The preview page could not be loaded.'
    : ready ? undefined
    : launch ? 'Starting…'
    : 'Ask the Leader to start the app, or right-click an HTML file.'

  return <section className="symphonai-preview" aria-label="Preview" onKeyDown={event => {
    if (event.key === 'Escape' && picking) { event.preventDefault(); void togglePick() }
  }}>
    <nav className="symphonai-preview-toolbar" aria-label="Preview navigation">
      {[
        { label: 'Back', Icon: IconChevronLeftOutlineRegular, enabled: state.back, go: () => view.current?.goBack() },
        { label: 'Forward', Icon: IconChevronRightOutlineRegular, enabled: state.forward, go: () => view.current?.goForward() },
        { label: 'Reload', Icon: IconRefreshOutlineRegular, enabled: ready || loadFailed, go: reload },
      ].map(({ label, Icon, enabled, go }) => <Tooltip key={label} portal side="bottom" label={label}>
        <Button size="sm" className="symphonai-preview-icon" aria-label={label} disabled={!enabled || !!busy}
          icon={<Icon size={16} aria-hidden="true"/>} onClick={go}/>
      </Tooltip>)}
      {pages.length > 1 && <Menu portal compact autoFocus className="symphonai-preview-picker" open={pagesOpen && !locked}
        selectedId={selectedId} items={pages} onClose={() => setPagesOpen(false)}
        onSelect={id => {
          setPagesOpen(false)
          if (id === 'app') {
            if (!own || loadFailed) selectPreview(appTarget)
          } else if (id === 'project') {
            if ((own || loadFailed) && status?.preview) selectPreview(status.preview.target)
          } else if (id.startsWith('launch:')) {
            if (id !== selectedId || !ready || !selectedLaunch?.running) void perform({ action: 'start', name: id.slice(7) })
          } else if (id !== selectedId || !ready) {
            void perform({ action: 'file', file: id.slice(5) })
          }
        }}
        anchor={<Button size="sm" variant="toolbar" aria-label={selected ? 'Preview page: ' + selected.label : 'Choose a page'}
          aria-haspopup="menu" aria-expanded={pagesOpen && !locked} disabled={locked} onClick={() => setPagesOpen(!pagesOpen)}>
          <span>{selected?.label ?? 'Choose a page'}</span><IconChevronDownOutlineRegular size={16} aria-hidden="true"/>
        </Button>}/>}
      {selectedLaunch && <Tooltip portal side="bottom" label={launchAction}>
        <Button size="sm" className="symphonai-preview-icon" aria-label={launchAction} disabled={locked}
          icon={<LaunchIcon size={16} aria-hidden="true" className={busy ? 'symphonai-status-spinner' : undefined}/>}
          onClick={() => { void perform({ action: selectedLaunch.running ? 'stop' : 'start', name: selectedLaunch.name }) }}/>
      </Tooltip>}
      <Button size="sm" variant="outline" className="symphonai-preview-pick" aria-pressed={picking}
        disabled={!ready || !!busy || !!draft || submitting} onClick={() => { void togglePick() }}>Pick</Button>
    </nav>
    <div className="symphonai-preview-frame" ref={frame} data-ready={!pageMessage}>
      {pageMessage && <p role="status">{pageMessage}</p>}
    </div>
    {draft && <form className="symphonai-preview-editor" aria-label="Element note" onSubmit={event => {
      event.preventDefault()
      if (!draft.text.trim()) return
      const next = { element: draft.element, text: draft.text, includeScreenshot: draft.includeScreenshot }
      submission.current = undefined
      setNotes(current => draft.index === undefined ? [...current, next] : current.map((note, index) => index === draft.index ? next : note))
      setDraft(undefined)
    }}>
      <span title={draft.element.boundary ? `Picked the ${draft.element.boundary} host.` : undefined}><strong>{draft.element.tag}</strong> {draft.element.selector}</span>
      {draft.element.screenshot && <img src={draft.element.screenshot} alt="Selected element"/>}
      <Checkbox label="Include screenshot" checked={draft.includeScreenshot} disabled={!draft.element.screenshot}
        onChange={includeScreenshot => setDraft({ ...draft, includeScreenshot })}/>
      <label>Note<textarea autoFocus value={draft.text} maxLength={4000}
        onChange={event => setDraft({ ...draft, text: event.target.value })}/></label>
      <div className="symphonai-preview-note-actions">
        <Button size="sm" variant="primary" type="submit" disabled={!draft.text.trim()}>Save note</Button>
        <Button size="sm" onClick={() => setDraft(undefined)}>Cancel</Button>
      </div>
    </form>}
    {notes.length > 0 && <section className="symphonai-preview-notes" aria-label="Preview notes">
      <h3>Notes</h3>
      <ul role="list">{notes.map((note, index) => <li key={index}>
        <PreviewChip {...previewNote(address || target || note.element.page, note)}/>
        {note.includeScreenshot && <> <span title="Screenshot included" aria-label="Screenshot included">📎</span></>}
        <p>{note.text}</p>
        <div className="symphonai-preview-note-actions">
          <Button size="sm" disabled={!!draft || submitting} onClick={() => setDraft({ ...note, index })}>Edit</Button>
          <Button size="sm" disabled={!!draft || submitting} onClick={() => {
            submission.current = undefined
            setNotes(current => current.filter((_, position) => position !== index))
          }}>Remove</Button>
        </div>
      </li>)}</ul>
      <Button size="sm" variant={draft ? 'ghost' : 'primary'} disabled={locked}
        onClick={() => { void send() }}>{submitting ? 'Sending…' : 'Send to Leader'}</Button>
    </section>}
    {message === 'Sent.' ? <span role="status">{message}</span> : <InlineWarning message={message || status?.error}/>}
  </section>
}

function Preview(props: PreviewProps) {
  const bridge = window.symphonaiShell?.preview
  return bridge ? <NativePreview key={props.sessionId} {...props} bridge={bridge} remote={window.symphonaiShell?.computer?.remote === true}/>
    : <p>Preview works in the SymphonAI app.</p>
}

export function registerPreview(ctx: Context) {
  const id = previewId
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id, kind: id, title: () => 'Preview', keepMounted: true,
    guide: [{ id, order: 12, title: () => 'Preview', description: () => 'Preview project pages and leave element notes' }],
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: id }, Preview))
  if (!window.symphonaiShell?.preview) return

  const mounted = ctx.sidebarRight.mounted
  const open = (session: string) => {
    if (ctx.sidebarRight.mounted.getSnapshot() === session) ctx.sidebarRight.openTab(previewId)
  }
  const show = async (session: string, file: string) => {
    await updatePreview(session, { action: 'file', file })
    open(session)
  }
  ctx.effect(() => ctx.contextMenus.register({
    id: 'symphonai.open-preview', target: 'file', order: 110,
    resolve: ({ sessionId, path }) => /\.html?$/i.test(path) ? [{
      id: 'open', label: 'Open in Preview', failureLabel: 'Could not open the HTML file in Preview.',
      run: () => show(sessionId, path),
    }] : [],
  }))
  ctx.slots.inject('sidebar.right.tab.document.actions', () => ctx.slots.register({
    name: 'sidebar.right.tab.document.actions', id: 'symphonai.open-preview', inject: () => ({ show }),
  }, DocumentAction))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'symphonai.preview-reveal', inject: () => ({ open, mounted }),
  }, Reveal))
}

function DocumentAction({ sessionId, absolutePath, show }: PropsRuntime<'sidebar.right.tab.document.actions'> &
  { show(session: string, file: string): Promise<void> }) {
  const [message, setMessage] = useState('')
  if (!/\.html?$/i.test(absolutePath)) return null
  return <>
    <button type="button" onClick={() => {
      setMessage('')
      void show(sessionId, absolutePath).catch(error => setMessage(error instanceof Error ? error.message : 'Preview is unavailable.'))
    }}>Open in Preview</button>
    <InlineWarning message={message}/>
  </>
}

function Reveal({ sessionId, open, mounted }: PropsRuntime<'conversation.session.header.actions'> & {
  open(session: string): void
  mounted: { subscribe(listener: () => void): () => void; getSnapshot(): string | undefined }
}) {
  const focused = useSyncExternalStore(mounted.subscribe, mounted.getSnapshot)
  const { snapshot } = useWork(sessionId)
  const latest = useRef<string>()
  const request = snapshot?.preview?.request
  useEffect(() => {
    if (focused === sessionId && request && latest.current !== request) {
      latest.current = request
      open(sessionId)
    }
  }, [sessionId, request, open, focused])
  return null
}
