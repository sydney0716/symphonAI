import { Fragment, useEffect, useId, useState } from 'react'
import { Button, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MemoryView } from '../memory.js'
import { memoryScopes } from '../mobile/protocol.js'
import { useHubSettings } from './hub-settings.js'
import { LoadingStatus, SkeletonRows } from './skeleton.js'
import { SettingsActions, SettingsMenuItem } from './settings-controls.js'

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

function MemoryTable({ view, readOnly, remove }: {
  view?: MemoryView; readOnly: boolean; remove(scope: Scope, row: Row): void
}) {
  const [expanded, setExpanded] = useState<string>()
  const details = useId()
  return <div className="symphonai-settings-table-frame" aria-busy={!view}>
    <table className="symphonai-settings-table" aria-label="Saved memories">
      <thead><tr><th scope="col">Scope</th><th scope="col">Title</th><th scope="col">Updated</th>
        {!readOnly && <th scope="col" aria-label="Actions"/>}
      </tr></thead>
      {!view ? <SkeletonRows count={3} widths={['64%', '72%', '48px', '16px']}/> :
      <tbody>{memoryScopes.flatMap(([scope, label]) => view[scope].map(row => {
        const key = scope + ':' + row.id
        const open = expanded === key
        const id = details + '-' + key
        return <Fragment key={key}>
          <tr>
            <td>{label}</td>
            <th scope="row"><Button variant="ghost" size="sm" className="symphonai-memory-title"
              aria-expanded={open} aria-controls={open ? id : undefined}
              onClick={() => setExpanded(current => current === key ? undefined : key)}>{row.title}</Button></th>
            <td>{row.age}</td>
            {!readOnly && <td className="symphonai-settings-action-cell">
              <SettingsActions label={'Actions for ' + row.title}>
                <SettingsMenuItem onClick={() => remove(scope, row)}>Remove</SettingsMenuItem>
              </SettingsActions>
            </td>}
          </tr>
          {open && <tr><td id={id} colSpan={readOnly ? 3 : 4} className="symphonai-memory-text">{row.text}</td></tr>}
        </Fragment>
      }))}</tbody>}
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
  const loading = open && !snapshot && !error && !offline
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

    <h2><Button variant="ghost" size="sm" className="symphonai-memory-disclosure"
      aria-expanded={open} aria-controls={content} onClick={() => {
        setOpen(value => !value)
        setConfirm(undefined)
        setError('')
      }}>
      <IconChevronDownOutlineRegular size={14} aria-hidden="true"/>Memory{count === undefined ? '' : ` (${count})`}
    </Button></h2>
    <div className="symphonai-memory-content" id={content} hidden={!open}>
      {error && !(offline && error === 'Home is offline') && <p role="alert">{error}</p>}
      <LoadingStatus active={loading}>Loading memory</LoadingStatus>
      {count === 0 && <p>Nothing remembered yet. Tell the Leader what to remember.</p>}
      {(loading || (snapshot && count !== 0)) && <MemoryTable view={snapshot?.view} readOnly={offline}
        remove={(scope, row) => { setError(''); setConfirm({ scope, row }) }}/>}
      {confirm && !offline && <div className="symphonai-memory-confirm" role="group" aria-label="Confirm removal">
        <p>Remove “{confirm.row.title}” from memory?</p>
        <div className="symphonai-settings-form-actions">
          <Button size="sm" variant="outline" autoFocus disabled={removing} onClick={() => setConfirm(undefined)}>Cancel</Button>
          <Button size="sm" disabled={removing} onClick={() => void remove()}>{removing ? 'Removing…' : 'Remove'}</Button>
        </div>
      </div>}
    </div>
  </section>
}
