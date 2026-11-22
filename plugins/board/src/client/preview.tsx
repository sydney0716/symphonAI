import { useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ElementPick, ShellPreview } from '../../../../apps/shell/src/preview-contract.js'
import { refreshWork, useWork } from './use-work.js'

declare global {
  interface Window {
    symphonaiShell?: { version: string; platform: string; preview?: ShellPreview }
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

type Note = { element: ElementPick; text: string }
type Draft = Note & { index?: number }
type PreviewProps = PropsRuntime<'sidebar.right.pane.tab'>

const styles = `
.symphonai-preview{display:flex;flex-direction:column;box-sizing:border-box;height:100%;min-height:0;padding:12px;gap:8px;overflow:auto;color:inherit}
.symphonai-preview form,.symphonai-preview nav{display:flex;flex-wrap:wrap;gap:6px}
.symphonai-preview-address{flex:1 1 12em;min-width:0}
.symphonai-preview-frame{flex:1 0 14em;min-height:14em;background:Canvas}
.symphonai-preview-frame webview{display:flex;width:100%;height:100%}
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

export function previewNoteText(target: string, notes: readonly Note[]) {
  const origin = new URL(target).origin
  const lines = notes.map(({ element, text }, index) => {
    const page = new URL(element.page)
    const label = page.origin === origin ? page.pathname + page.search + page.hash : page.href
    const selector = element.selector.replaceAll('`', '\\60 ')
    const styles = Object.entries(element.styles).map(([name, value]) => `${name}: ${value}`).join('; ')
    const note = text.split('\n').map(line => '   ' + line).join('\n')
    return [
      `${index + 1}. On ${label}, the element \`${selector}\` (${element.tag}, ${JSON.stringify(element.text)}):`,
      note,
      `   HTML: ${element.html}`,
      `   Style: ${styles}`,
      ...(element.boundary ? [`   Picked the ${element.boundary} host.`] : []),
    ].join('\n')
  })
  return `Notes from the preview of ${origin}:\n\n${lines.join('\n\n')}`
}

function NativePreview({ sessionId, inputActions, useTabInfo, bridge }: PreviewProps & { bridge: ShellPreview }) {
  const { snapshot } = useWork(sessionId)
  const visible = useTabInfo().tab.visible
  const initial = useRef(false)
  const frame = useRef<HTMLDivElement>(null)
  const view = useRef<GuestView | null>(null)
  const id = useRef<number | undefined>()
  const save = useRef<AbortController | undefined>()
  const [target, setTarget] = useState<string>()
  const [launch, setLaunch] = useState<{ target: string }>()
  const [address, setAddress] = useState('')
  const [state, setState] = useState({ ready: false, back: false, forward: false })
  const [picking, setPicking] = useState(false)
  const [notes, setNotes] = useState<Note[]>([])
  const [draft, setDraft] = useState<Draft>()
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!snapshot || initial.current) return
    initial.current = true
    const saved = snapshot.preview && parseAddress(snapshot.preview.target)
    if (saved) { setTarget(saved.href); setAddress(saved.href); setLaunch({ target: saved.href }) }
  }, [snapshot])

  useEffect(() => {
    if (!launch || !frame.current) return
    setState({ ready: false, back: false, forward: false })
    const guest = document.createElement('webview') as GuestView
    view.current = guest
    guest.setAttribute('partition', 'persist:symphonai-preview')
    guest.setAttribute('aria-label', 'Preview page')
    let mounted = true
    const synchronize = () => {
      try {
        id.current = guest.getWebContentsId()
        const href = guest.getURL()
        if (href) setAddress(href)
        setState({ ready: true, back: guest.canGoBack(), forward: guest.canGoForward() })
      } catch { /* Electron may still be attaching the guest. */ }
    }
    const unsubscribe = bridge.onPick(event => {
      if (event.id !== id.current) return
      setPicking(false)
      if (event.type === 'picked') {
        setDraft({ element: event.element, text: '' })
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
      if (!mounted || !frame.current) return
      guest.setAttribute('src', source)
      frame.current.append(guest)
    }, () => { if (mounted) setMessage('The preview address could not be opened.') })
    return () => {
      mounted = false
      unsubscribe()
      if (id.current !== undefined) void bridge.pick(id.current, false).catch(() => {})
      id.current = undefined
      view.current = null
      guest.remove()
    }
    // Create one guest when the conversation gets its first address. Later
    // navigation uses loadURL so Back and Forward retain that guest's history.
  }, [launch, bridge])

  useEffect(() => () => { save.current?.abort() }, [])
  useEffect(() => {
    if (visible || id.current === undefined) return
    void bridge.pick(id.current, false).catch(() => {})
    setPicking(false)
  }, [visible, bridge])

  const navigate = async () => {
    const url = parseAddress(address)
    if (!url) { setMessage('Enter an HTTP or HTTPS address.'); return }
    if (url.origin === window.location.origin) { setMessage('Enter the address of the app you want to preview.'); return }
    initial.current = true
    save.current?.abort()
    const request = new AbortController()
    save.current = request
    setSaving(true)
    setMessage('')
    try {
      const response = await fetch(new URL('symphonai/preview-target', document.baseURI), {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: request.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: sessionId, target: url.href }),
      })
      if (!response.ok) throw new Error('Could not save the preview address.')
      if (request.signal.aborted) return
      setAddress(url.href)
      setTarget(url.href)
      refreshWork(sessionId)
      if (view.current?.isConnected && id.current !== undefined) await view.current.loadURL(url.href)
      else setLaunch({ target: url.href })
    } catch {
      if (!request.signal.aborted) setMessage('The preview address could not be opened.')
    } finally { if (!request.signal.aborted) setSaving(false) }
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
  const send = () => {
    if (!target || !notes.length) return
    const span = inputActions.captureInsertion()
    if (inputActions.insertText(previewNoteText(target, notes), span)) { setNotes([]); setMessage('Notes inserted into the message box.') }
    else setMessage('The message box is busy. Your notes are still here.')
  }

  return <section className="symphonai-preview" aria-label="Preview" onKeyDown={event => {
    if (event.key === 'Escape' && picking) { event.preventDefault(); void togglePick() }
  }}>
    <form onSubmit={event => { event.preventDefault(); void navigate() }}>
      <input className="symphonai-preview-address" aria-label="Preview address" value={address} placeholder="http://localhost:3000"
        onChange={event => setAddress(event.target.value)}/>
      <button type="submit" disabled={saving}>Open</button>
    </form>
    <nav aria-label="Preview navigation">
      <button type="button" disabled={!state.back} onClick={() => view.current?.goBack()}>Back</button>
      <button type="button" disabled={!state.forward} onClick={() => view.current?.goForward()}>Forward</button>
      <button type="button" disabled={!state.ready} onClick={() => view.current?.reload()}>Reload</button>
      <button type="button" disabled={!state.ready} onClick={() => {
        if (id.current !== undefined) void bridge.openExternal(id.current).catch(() => setMessage('The system browser could not open this address.'))
      }}>Open in system browser</button>
      <button type="button" aria-pressed={picking} disabled={!state.ready || !!draft} onClick={() => { void togglePick() }}>Pick</button>
    </nav>
    {message && <p role="status">{message}</p>}
    <div className="symphonai-preview-frame" ref={frame} hidden={!target}/>
    {draft && <form className="symphonai-preview-editor" aria-label="Element note" onSubmit={event => {
      event.preventDefault()
      const text = draft.text.trim()
      if (!text) return
      const next = { element: draft.element, text }
      setNotes(current => draft.index === undefined ? [...current, next] : current.map((note, index) => index === draft.index ? next : note))
      setDraft(undefined)
    }}>
      <strong>{draft.element.tag} · {draft.element.selector}</strong>
      {draft.element.boundary && <span>Picked the {draft.element.boundary} host.</span>}
      {draft.element.screenshot && <img src={draft.element.screenshot} alt="Selected element"/>}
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
        <span>{note.element.page} · {note.element.tag} · {note.element.text}</span>
        <p>{note.text}</p>
        <button type="button" disabled={!!draft} onClick={() => setDraft({ ...note, index })}>Edit</button>{' '}
        <button type="button" disabled={!!draft} onClick={() => setNotes(current => current.filter((_, position) => position !== index))}>Remove</button>
      </li>)}</ol>
      <button type="button" disabled={!!draft} onClick={send}>Send</button>
    </section>}
  </section>
}

function Preview(props: PreviewProps) {
  const bridge = window.symphonaiShell?.preview
  return bridge ? <><style>{styles}</style><NativePreview key={props.sessionId} {...props} bridge={bridge}/></>
    : <p>Preview works in the SymphonAI app.</p>
}

export function registerPreview(ctx: Context) {
  const id = 'symphonai-preview'
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id, kind: id, title: () => 'Preview', keepMounted: true,
    guide: [{ id, order: 12, title: () => 'Preview', description: () => 'Open a website and leave element notes' }],
  }))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: id }, Preview))
}
