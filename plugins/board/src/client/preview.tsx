import { InlineWarning } from './inline-warning.js'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AppPreviewTarget, ShellPreview } from '../../../../apps/shell/src/preview-contract.js'
import type { WorkResponse } from '../work.js'
import { PreviewChip, previewCopyText, previewNote, previewNoteText, type PreviewNote } from './preview-chips.js'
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

const styles = `
.symphonai-preview{display:flex;flex-direction:column;box-sizing:border-box;height:100%;min-height:0;padding:12px;gap:8px;overflow:auto;color:inherit}
.symphonai-preview form,.symphonai-preview nav{display:flex;flex-wrap:wrap;gap:6px}
.symphonai-preview nav{flex-wrap:nowrap;align-items:center}
.symphonai-preview-address{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.symphonai-preview-frame{flex:1 0 14em;min-height:14em;background:Canvas}
.symphonai-preview-frame webview{display:flex;width:100%;height:100%}
.symphonai-preview-frame:has(> .symphonai-app-preview){position:relative;overflow:hidden}
.symphonai-preview-frame .symphonai-app-preview{position:absolute;transform-origin:top left}
.symphonai-preview-editor{display:grid;gap:8px;margin:0}
.symphonai-preview-editor textarea{display:block;box-sizing:border-box;width:100%;min-height:5em;resize:vertical}
.symphonai-preview-editor img{max-width:100%;max-height:10em;object-fit:contain;object-position:left}
.symphonai-preview li{margin-block:6px;overflow-wrap:anywhere}
.symphonai-preview li p{margin:4px 0;white-space:pre-wrap}
.symphonai-preview button[aria-pressed=true]{outline:2px solid currentColor}
`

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
  phone?: { ready: number[] }
  error?: string
}
type PreviewAction = { action: 'file'; file: string } | { action: 'start' | 'stop'; name: string }

async function updatePreview(session: string, action: PreviewAction, signal?: AbortSignal) {
  const reply = await fetch(new URL(route, document.baseURI), {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session, ...action }),
  })
  const body = await reply.json() as { error?: string }
  if (!reply.ok) throw new Error(body.error ?? 'Preview is unavailable.')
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
  const [picking, setPicking] = useState(false)
  const [notes, setNotes] = useState<SavedNote[]>([])
  const [draft, setDraft] = useState<Draft>()
  const submission = useRef<{ id: string; address: string }>()
  const sending = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState<string>()
  const [portsOpen, setPortsOpen] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const status = usePreviewStatus(sessionId, visible, refresh)
  const staticFiles = status?.staticFiles ?? []



  useEffect(() => {
    if (!status) return
    const old = previous.current
    previous.current = status
    const saved = status.preview && parseAddress(status.preview.target)
    if (!saved) {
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
      if (!own && view.current?.isConnected && id.current !== undefined) {
        void view.current.loadURL(saved.href).catch(() => setMessage('The preview page could not be loaded.'))
      } else setLaunch({ target: saved.href })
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
      if (failure.isMainFrame && failure.errorCode !== -3) setMessage('The preview page could not be loaded.')
    }
    guest.addEventListener('dom-ready', synchronize)
    guest.addEventListener('did-navigate', synchronize)
    guest.addEventListener('did-navigate-in-page', synchronize)
    guest.addEventListener('did-fail-load', failed)
    void bridge.authorize(launch.target).then(source => {
      if (!mounted) return
      guest.setAttribute('src', source)
      panel.append(guest)
    }, () => { if (mounted) setMessage('The preview address could not be opened.') })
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

  const perform = async (request: PreviewAction, name: string) => {
    const controller = new AbortController()
    action.current = controller
    setBusy(name)
    setMessage('')
    try {
      await updatePreview(sessionId, request, controller.signal)
      if (!controller.signal.aborted) setRefresh(value => value + 1)
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : 'Preview is unavailable.')
    } finally { if (!controller.signal.aborted) setBusy(undefined) }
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
      })
      const body = await reply.json() as { accepted?: boolean; error?: string }
      if (!reply.ok || body.accepted !== true) throw new Error(body.error ?? 'Could not send preview notes.')
      submission.current = undefined
      setNotes([])
      setMessage('Sent.')
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not send preview notes.') }
    finally { sending.current = false; setSubmitting(false) }
  }

  const selectPreview = (destination: string) => {
    setMessage('')
    setAddress('')
    setPicking(false)
    setTarget(destination)
    setLaunch({ target: destination })
  }
  const copy = async () => {
    if (!notes.length || draft || picking || submitting) return
    try {
      await navigator.clipboard.writeText(previewCopyText(address || notes[0].element.page, notes))
      setMessage('Copied')
    } catch { setMessage('Could not copy preview notes.') }
  }
  const confirmed = message === 'Sent.' || message === 'Copied'

  useEffect(() => {
    if (message !== 'Copied') return
    const timer = setTimeout(() => setMessage(''), 3000)
    return () => clearTimeout(timer)
  }, [message])

  const hasPorts = !!status?.launches?.length || staticFiles.length > 0

  return <section className="symphonai-preview" aria-label="Preview" onKeyDown={event => {
    if (event.key === 'Escape' && picking) { event.preventDefault(); void togglePick() }
  }}>
    <nav aria-label="Preview navigation">
      <button type="button" disabled={!state.back} onClick={() => view.current?.goBack()}>Back</button>
      <button type="button" disabled={!state.forward} onClick={() => view.current?.goForward()}>Forward</button>
      <button type="button" disabled={!state.ready} onClick={() => view.current?.reload()}>Reload</button>
      <button type="button" aria-pressed={picking} disabled={!state.ready || !!draft || submitting} onClick={() => { void togglePick() }}>Pick</button>
      {address && <span className="symphonai-preview-address" aria-label="Preview address" title={own ? 'SymphonAI (this app)' : address}>{own ? 'SymphonAI (this app)' : address}</span>}
      <InlineWarning message={confirmed ? undefined : message || status?.error}/>
      {confirmed && <span role="status">{message}</span>}
    </nav>
    <div className="symphonai-preview-frame" ref={frame} hidden={!target}/>
    <ul aria-label="Preview pages">
      <li><button type="button" disabled={own || !!draft || picking || submitting}
        onClick={() => selectPreview(appTarget)}>SymphonAI (this app)</button></li>
      {own && status?.preview && <li><button type="button" disabled={!!draft || picking || submitting}
        onClick={() => selectPreview(status.preview!.target)}>Project preview</button></li>}
    </ul>
    {remote ? <details
      open={portsOpen && hasPorts} onToggle={event => { if (hasPorts) setPortsOpen(event.currentTarget.open) }}>
      <summary onClick={event => { if (!hasPorts) event.preventDefault() }}>Ports</summary>
      <ul>{staticFiles.map(({ name: file, port }) => <li key={file}>
        {file} · Port {port} · Running{status?.phone && !status.phone.ready.includes(port) ? ' · Getting certificate…' : ''}{' '}
        <button type="button" disabled={!!busy} onClick={() => { void perform({ action: 'file', file }, file) }}>Open in Preview</button>
      </li>)}
      {status?.launches?.map(row => <li key={row.name}>
        {row.name} · Port {row.port} · {row.running ? 'Running' : 'Stopped'}
        {row.running && status.phone && !status.phone.ready.includes(row.port) ? ' · Getting certificate…' : ''}{' '}
        <button type="button" disabled={!!busy} onClick={() => { void perform({ action: 'start', name: row.name }, row.name) }}>Open in Preview</button>{' '}
        {row.running && <button type="button" disabled={!!busy} onClick={() => { void perform({ action: 'stop', name: row.name }, row.name) }}>Stop</button>}
      </li>)}</ul>
    </details> : status?.launches?.length ? <section aria-label="Saved launches">
      <h3>Saved launches</h3>
      <ul>{status.launches.map(row => <li key={row.name}>
        {row.name} · Port {row.port}{' '}
        <button type="button" disabled={!!busy} onClick={() => { void perform({ action: row.running ? 'stop' : 'start', name: row.name }, row.name) }}>
          {busy === row.name ? row.running ? 'Stopping…' : 'Starting…' : row.running ? 'Stop' : 'Start'}
        </button>
      </li>)}</ul>
    </section> : null}
    {!target && <p>Right-click an HTML file and choose Open in Preview, or ask Leader to show the app.</p>}
    {draft && <form className="symphonai-preview-editor" aria-label="Element note" onSubmit={event => {
      event.preventDefault()
      if (!draft.text.trim()) return
      const next = { element: draft.element, text: draft.text, includeScreenshot: draft.includeScreenshot }
      submission.current = undefined
      setNotes(current => draft.index === undefined ? [...current, next] : current.map((note, index) => index === draft.index ? next : note))
      setDraft(undefined)
    }}>
      <strong title={draft.element.boundary ? `Picked the ${draft.element.boundary} host.` : undefined}>{draft.element.tag} · {draft.element.selector}</strong>
      {draft.element.screenshot && <img src={draft.element.screenshot} alt="Selected element"/>}
      <label><input type="checkbox" checked={draft.includeScreenshot} disabled={!draft.element.screenshot}
        onChange={event => setDraft({ ...draft, includeScreenshot: event.target.checked })}/> Include screenshot</label>
      <label>Note<textarea autoFocus value={draft.text} maxLength={4000}
        onChange={event => setDraft({ ...draft, text: event.target.value })}/></label>
      <div>
        <button type="submit" disabled={!draft.text.trim()}>Save note</button>{' '}
        <button type="button" onClick={() => setDraft(undefined)}>Cancel</button>
      </div>
    </form>}
    {notes.length > 0 && <section aria-label="Preview notes">
      <h3>Notes</h3>
      <ol>{notes.map((note, index) => <li key={index}>
        <PreviewChip {...previewNote(address || target || note.element.page, note)}/>
        {note.includeScreenshot && <> <span title="Screenshot included" aria-label="Screenshot included">📎</span></>}
        <p>{note.text}</p>
        <button type="button" disabled={!!draft || submitting} onClick={() => setDraft({ ...note, index })}>Edit</button>{' '}
        <button type="button" disabled={!!draft || submitting} onClick={() => {
          submission.current = undefined
          setNotes(current => current.filter((_, position) => position !== index))
        }}>Remove</button>
      </li>)}</ol>
      <button type="button" disabled={!!draft || picking || submitting} onClick={() => { void send() }}>{submitting ? 'Sending…' : 'Send'}</button>{' '}
      <button type="button" disabled={!!draft || picking || submitting} onClick={() => { void copy() }}>Copy for Claude</button>
    </section>}
  </section>
}

function Preview(props: PreviewProps) {
  const bridge = window.symphonaiShell?.preview
  return bridge ? <><style>{styles}</style><NativePreview key={props.sessionId} {...props} bridge={bridge} remote={window.symphonaiShell?.computer?.remote === true}/></>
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
