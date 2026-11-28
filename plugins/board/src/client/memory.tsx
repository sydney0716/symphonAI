import { useEffect, useId, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MemoryView } from '../memory.js'
import { useHubSettings } from './hub-settings.js'
import { SettingsActions, SettingsMenuItem, settingsTableStyles } from './settings-controls.js'

type Scope = keyof MemoryView
type Row = MemoryView[Scope][number]
type Snapshot = { view: MemoryView; offline: boolean }
const route = '/symphonai/memory'

async function memory(session: string, signal?: AbortSignal, removal?: { scope: Scope; id: string }): Promise<Snapshot> {
  const url = new URL(route, document.baseURI)
  if (!removal) url.searchParams.set('session', session)
  const response = await fetch(url, {
    cache: 'no-store', signal,
    ...(removal ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session, ...removal }) } : {}),
  })
  if (!response.ok) {
    if (response.status === 503) throw new Error('Home is offline')
    if (response.status === 404) throw new Error('This memory is already gone.')
    throw new Error('Memory is unavailable.')
  }
  return { view: await response.json() as MemoryView, offline: response.headers.get('X-SymphonAI-Home-Offline') === '1' }
}

function MemoryTable({ heading, rows, readOnly, remove }: {
  heading: string; rows: Row[]; readOnly: boolean; remove(row: Row): void
}) {
  const caption = useId()
  return <div className="settings-table-frame">
    <table className="settings-table" aria-labelledby={caption}>
      <caption id={caption}>{heading}</caption>
      <thead><tr><th scope="col">Title</th><th scope="col">Type</th><th scope="col">Age</th>
        {!readOnly && <th scope="col" aria-label="Actions"/>}
      </tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <th scope="row"><Tooltip label={row.text} side="left" maxWidth={360} delayMs={250} portal>
          <span className="symphonai-memory-title" tabIndex={0}>{row.title}</span>
        </Tooltip></th>
        <td>{row.type}</td><td>{row.age}</td>
        {!readOnly && <td className="settings-action-cell">
          <SettingsActions label={'Actions for ' + row.title}>
            <SettingsMenuItem onClick={() => remove(row)}>Remove</SettingsMenuItem>
          </SettingsActions>
        </td>}
      </tr>)}</tbody>
    </table>
  </div>
}

export function MemoryPanel({ session }: { session: string }) {
  const { id: hub, remote, unavailable } = useHubSettings()
  return <MemorySection key={hub ?? ''} session={session} homeUnavailable={remote && unavailable}/>
}

function MemorySection({ session, homeUnavailable }: { session: string; homeUnavailable: boolean }) {
  const [open, setOpen] = useState(false)
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [confirm, setConfirm] = useState<{ scope: Scope; row: Row }>()
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const content = useId()
  const offline = snapshot?.offline === true || homeUnavailable
  const count = snapshot ? snapshot.view.person.length + snapshot.view.project.length : undefined

  useEffect(() => {
    if (removing) return
    const controller = new AbortController()
    void memory(session, controller.signal).then(value => {
      if (!controller.signal.aborted) setSnapshot(value)
    }, () => {
      if (!controller.signal.aborted) setError('Memory is unavailable.')
    })
    return () => controller.abort()
  }, [session, open, homeUnavailable, removing, refresh])

  const remove = async () => {
    if (!confirm || offline || removing) return
    setRemoving(true)
    setError('')
    try {
      setSnapshot(await memory(session, undefined, { scope: confirm.scope, id: confirm.row.id }))
      setConfirm(undefined)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Memory is unavailable.'
      setError(message)
      if (message === 'Home is offline' || message === 'This memory is already gone.') {
        setConfirm(undefined)
        setRefresh(value => value + 1)
      }
    } finally { setRemoving(false) }
  }

  return <section className="symphonai-settings symphonai-memory" aria-label="Memory">
    <style>{settingsTableStyles}</style>
    <h2><Button variant="ghost" size="sm" className="symphonai-memory-disclosure"
      aria-expanded={open} aria-controls={content} onClick={() => {
        setOpen(value => !value)
        setConfirm(undefined)
        setError('')
      }}>
      <IconChevronDownOutlineRegular size={14} aria-hidden="true"/>Memory{count === undefined ? '' : ` (${count})`}
    </Button></h2>
    <div className="symphonai-memory-content" id={content} hidden={!open}>
      {offline && <p role="status"><span className="settings-warning" aria-hidden="true">⚠</span> Home is offline</p>}
      {error && !(offline && error === 'Home is offline') && <p role="alert">{error}</p>}
      {!snapshot && !error && <p role="status">Loading…</p>}
      {count === 0 && <p>Nothing remembered yet. Tell the Leader what to remember.</p>}
      {snapshot && count !== 0 && <>
        <MemoryTable heading="About you" rows={snapshot.view.person} readOnly={offline}
          remove={row => { setError(''); setConfirm({ scope: 'person', row }) }}/>
        <MemoryTable heading="About this project" rows={snapshot.view.project} readOnly={offline}
          remove={row => { setError(''); setConfirm({ scope: 'project', row }) }}/>
      </>}
      {confirm && !offline && <div className="symphonai-memory-confirm" role="group" aria-label="Confirm removal">
        <p>Remove “{confirm.row.title}” from memory?</p>
        <div className="settings-form-actions">
          <Button size="sm" variant="outline" autoFocus disabled={removing} onClick={() => setConfirm(undefined)}>Cancel</Button>
          <Button size="sm" disabled={removing} onClick={() => void remove()}>{removing ? 'Removing…' : 'Remove'}</Button>
        </div>
      </div>}
    </div>
  </section>
}

export const memoryStyles = `
.symphonai-memory{margin-block:16px}
.symphonai-memory h2{margin:0}
.symphonai-memory .symphonai-memory-disclosure{font:var(--dsw-font-base-16);font-weight:500;padding-inline:0}
.symphonai-memory-disclosure[aria-expanded=false] svg{transform:rotate(-90deg)}
.symphonai-memory-content:not([hidden]){display:grid;gap:8px;margin-block-start:8px}
.symphonai-memory-content p{margin:0}
.symphonai-memory caption{padding:8px 10px;text-align:start;font-weight:500}
.symphonai-memory .settings-table :is(th,td){padding:6px 8px}
.symphonai-memory .settings-action-cell{width:28px}
.symphonai-memory-title{overflow-wrap:anywhere}
.symphonai-memory-confirm{display:grid;gap:8px;padding:8px;border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl)}
`
