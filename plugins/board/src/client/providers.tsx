import { useEffect, useRef, useState } from 'react'
import { billingRef, providers, type Money, type ProviderRow } from '../providers.js'
import { billingChanged } from './billing.js'
import { computerBridge, useComputerSnapshot } from './computers.js'
import { SettingsActions } from './settings-controls.js'

type Change = 'balance' | 'top-up' | 'set-key'
type Editor = { row: ProviderRow; action: Change }
const labels: Record<Change, string> = { balance: 'Set balance', 'top-up': 'Add top-up', 'set-key': 'Billing key' }
const url = () => new URL('symphonai/providers', document.baseURI)
const money = (value: Money) => new Intl.NumberFormat(undefined, {
  style: 'currency', currency: value.currency, maximumFractionDigits: 4,
}).format(value.amount)
const date = (value: number) => new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

export function ProvidersSettings() {
  const bridge = computerBridge()
  const snapshot = useComputerSnapshot(bridge)
  const currentComputer = window.symphonaiShell?.computer as { id?: string } | undefined
  const missing = snapshot?.computers.filter(computer => computer.id !== currentComputer?.id) ?? []
  const targets = snapshot?.computers.filter(computer => computer.remote && computer.state === 'connected') ?? []
  const [rows, setRows] = useState<ProviderRow[]>()
  const [error, setError] = useState('')
  const [rowMessage, setRowMessage] = useState<{ id: ProviderRow['id']; text: string }>()
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<Editor>()
  const dialog = useRef<HTMLDialogElement>(null)
  const revision = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      const attempt = revision.current
      try {
        const response = await fetch(url(), { cache: 'no-store', signal: controller.signal })
        if (!response.ok) throw new Error()
        const next = await response.json() as ProviderRow[]
        if (!controller.signal.aborted && revision.current === attempt) { setRows(next); setError('') }
      } catch {
        if (!controller.signal.aborted && revision.current === attempt) setError('Provider settings are unavailable.')
      }
    }
    void load()
    const interval = setInterval(() => { void load() }, 15 * 60000)
    return () => { clearInterval(interval); controller.abort() }
  }, [])

  useEffect(() => {
    if (editor && !dialog.current?.open) dialog.current?.showModal()
  }, [editor])

  const operate = async (row: ProviderRow, action: Change | 'refresh' | 'remove-key', values: Record<string, unknown> = {}) => {
    revision.current++
    setBusy(true)
    setRowMessage(undefined)
    try {
      const response = await fetch(url(), { method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: row.id, action, ...values }) })
      if (!response.ok) throw new Error()
      setRows(await response.json() as ProviderRow[])
      setEditor(undefined)
      if (row.id === 'anthropic' && (action === 'set-key' || action === 'remove-key')) billingChanged()
    } catch { setRowMessage({ id: row.id, text: 'Could not update this provider.' }) }
    finally {
      revision.current++
      setBusy(false)
    }
  }

  return <section aria-labelledby="symphonai-providers">
    <h3 id="symphonai-providers">Providers</h3>
    {error && <p role="alert">{error}</p>}
    {!rows && !error && <p role="status">Loading providers…</p>}
    {missing.length > 0 && <p>Estimates exclude {missing.map(computer =>
      computer.label + (computer.state === 'offline' ? ' (offline)' : ' (estimate unavailable)')).join(', ')}.</p>}
    <div>
      <table className="settings-table"><thead><tr>
        {['Provider', 'Balance', 'Spent this month', 'Estimated', 'Billing key'].map(label => <th scope="col" key={label}>{label}</th>)}
        <th aria-label="Actions"/>
      </tr></thead><tbody>
        {rows?.map(row => {
          const name = providers[row.id].name
          const key = billingRef(row.id)
          return <tr key={row.id}>
            <th scope="row">{name}
              {row.error && <small style={{ display: 'block', fontWeight: 'normal' }} role="status">{row.error}</small>}
              {rowMessage?.id === row.id && <small style={{ display: 'block', fontWeight: 'normal' }} role="status">{rowMessage.text}</small>}
            </th>
            <td>{row.balance ? <>
              {money(row.balance)} <small className="settings-muted">{row.balance.source === 'provider' ? `from ${name}` : `from your entry on ${date(row.balance.at)}`}</small>
              {row.note && <small className="settings-muted" style={{ display: 'block' }}>{row.note}</small>}
            </> : 'Unavailable'}</td>
            <td>{row.spent ? <>
              {money(row.spent)} <small className="settings-muted">{row.spent.source === 'billed' ? 'billed' : `from balance since ${date(row.spent.since ?? 0)}`}</small>
              {row.refreshedAt && <small className="settings-muted" style={{ display: 'block' }}>Updated {new Date(row.refreshedAt).toLocaleString()}</small>}
            </> : 'Unavailable'}</td>
            <td>{row.estimate === null ? 'Unavailable' : money({ amount: row.estimate, currency: 'USD' })}</td>
            <td>{key ? row.billingKey ? <span aria-label="Billing key added">✅</span>
              : <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'set-key' })}>+ Add</button> : '–'}</td>
            <td><SettingsActions label={`Actions for ${name}`}>
              <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'balance' })}>Set balance</button>
              <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'top-up' })}>Add top-up</button>
              <button type="button" disabled={busy} onClick={() => { void operate(row, 'refresh') }}>Refresh now</button>
              {key && row.billingKey && <>
                <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'set-key' })}>Change key</button>
                <button type="button" disabled={busy} onClick={() => {
                  if (window.confirm(`Remove the ${name} billing key?`)) void operate(row, 'remove-key')
                }}>Remove key</button>
              </>}
              {row.copyable && targets.map(computer => <button key={computer.id} type="button" disabled={busy} onClick={() => {
                setRowMessage(undefined)
                void bridge?.copyProviderKey(computer.id, row.id).then(result => {
                  if (result !== 'canceled') setRowMessage({ id: row.id, text: result === 'copied' ? 'API key copied.' : 'No saved API key could be copied.' })
                }, () => setRowMessage({ id: row.id, text: 'Could not copy the API key.' }))
              }}>Copy API key to {computer.label}</button>)}
            </SettingsActions></td>
          </tr>
        })}
        <tr><th scope="row">Google Gemini</th><td colSpan={5}><a href="https://aistudio.google.com/" target="_blank" rel="noreferrer">Open AI Studio ↗</a></td></tr>
      </tbody></table>
    </div>
    {editor && <dialog ref={dialog} aria-label={labels[editor.action]} onCancel={event => {
      event.preventDefault()
      if (!busy) setEditor(undefined)
    }}>
      <h4>{labels[editor.action]} · {providers[editor.row.id].name}</h4>
      <form onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        const data = new FormData(form)
        if (editor.action === 'set-key') {
          const key = String(data.get('billing-key') ?? '').trim()
          const team = data.get('team')
          form.reset()
          void operate(editor.row, editor.action, { key, ...(team ? { team } : {}) })
        } else {
          void operate(editor.row, editor.action, { amount: Number(data.get('amount')), currency: data.get('currency') })
        }
      }}>
        {editor.action === 'set-key' ? <>
          <label>Billing key <input name="billing-key" type="password" required maxLength={1024} autoComplete="off"/></label>
          {editor.row.id === 'xai' && <label>Team ID <input name="team" required defaultValue={editor.row.team} maxLength={36}/></label>}
        </> : <>
          <label>Amount <input name="amount" required type="number" step="any" min={0} max={1e9}/></label>
          <label>Currency <select name="currency" defaultValue={editor.row.balance?.currency ?? 'USD'}>
            <option>USD</option>{(editor.row.id === 'moonshot' || editor.row.id === 'deepseek') && <option>CNY</option>}
          </select></label>
        </>}
        {rowMessage?.id === editor.row.id && <p role="alert">{rowMessage.text}</p>}
        <button type="submit" disabled={busy}>Save</button>
        <button type="button" disabled={busy} onClick={() => setEditor(undefined)}>Cancel</button>
      </form>
    </dialog>}
  </section>
}
