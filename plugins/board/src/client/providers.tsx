import { useEffect, useId, useRef, useState } from 'react'
import { billingRef, providerIds, providers, type Money, type ProviderRow } from '../providers.js'
import { billingChanged } from './billing.js'
import { computerBridge, useComputerSnapshot } from './computers.js'
import type { ComputerEstimate } from '../../../../apps/shell/src/computer-contract.js'
import { SettingsActions } from './settings-controls.js'

type Change = 'balance' | 'top-up' | 'set-key'
type Editor = { row: ProviderRow; action: Change }
const labels: Record<Change, string> = { balance: 'Set balance', 'top-up': 'Add top-up', 'set-key': 'Billing key' }
const url = () => new URL('symphonai/providers', document.baseURI)
const money = (value: Money) => new Intl.NumberFormat(undefined, {
  style: 'currency', currency: value.currency, maximumFractionDigits: 4,
}).format(value.amount)
const time = (value: string) => new Date(value).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
const date = (value: number) => new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

const estimateStyles = `
.provider-estimate{position:relative;display:block;min-width:0}
.provider-estimate [role=tooltip]{display:none;position:absolute;z-index:6;inset-inline-end:0;bottom:calc(100% + 4px);width:max-content;max-width:min(280px,70cqi);padding:6px 9px;border-radius:5px;background:#25272b;color:#fff;font-size:12px;white-space:normal;pointer-events:none}
.provider-estimate:is(:hover,:focus) [role=tooltip]{display:block}
@container (max-width:450px){.provider-estimate [role=tooltip]{inset-inline:0 auto}}
`

function EstimateValue({ amount, breakdown }: { amount: number | null; breakdown?: string }) {
  const id = useId()
  return <span className="provider-estimate" tabIndex={breakdown ? 0 : undefined} aria-describedby={breakdown ? id : undefined}>
    <span className="settings-line">{amount === null ? '—' : money({ amount, currency: 'USD' })}</span>
    {breakdown && <span id={id} role="tooltip">{breakdown}</span>}
  </span>
}

export function ProvidersSettings() {
  const bridge = computerBridge()
  const snapshot = useComputerSnapshot(bridge)
  const offline = snapshot?.computers.filter(computer => computer.state === 'offline') ?? []
  const connected = snapshot?.computers.filter(computer => computer.state === 'connected') ?? []
  const targets = connected.filter(computer => computer.remote)
  const connectionKey = JSON.stringify(connected.map(computer => computer.id))
  const [estimates, setEstimates] = useState<ComputerEstimate[]>()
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
    if (!bridge?.providerEstimates) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const next = await bridge.providerEstimates()
        if (active) setEstimates(next)
      } catch { if (active) setEstimates([]) }
      if (active) timer = setTimeout(() => { void load() }, 60_000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [bridge, connectionKey])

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

  const now = new Date()
  const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  const byComputer = new Map(estimates?.filter(row => row.estimate?.month === month).map(row => [row.id, row.estimate]))
  const estimated = (row: ProviderRow) => {
    if (!bridge?.providerEstimates) return { amount: row.estimate, title: undefined }
    const parts = connected.map(computer => {
      const value = byComputer.get(computer.id)
      return { label: computer.label, amount: value?.amounts[row.id], partial: value?.partial }
    })
    let amount: number | null = null
    for (const part of parts) if (typeof part.amount === 'number') amount = (amount ?? 0) + part.amount
    const title = parts.map(part => `${part.label}: ${typeof part.amount === 'number'
      ? money({ amount: part.amount, currency: 'USD' }) + (part.partial ? ' (partial)' : '') : 'Unavailable'}`).join(' · ')
    return { amount, title }
  }
  const extraRows = providerIds.filter(id => !rows?.some(row => row.id === id) && connected.some(computer => {
    const estimate = byComputer.get(computer.id)
    const amount = estimate?.amounts[id]
    return typeof amount === 'number' ? amount !== 0 : amount === null && !estimate?.partial
  })).map((id): ProviderRow => ({ id, copyable: false, billingKey: false, estimate: null }))

  return <section aria-labelledby="symphonai-providers">
    <style>{estimateStyles}</style>
    <h3 id="symphonai-providers">Providers</h3>
    {error && <p role="alert">{error}</p>}
    {!rows && !error && <p role="status">Loading providers…</p>}
    {offline.length > 0 && <p>Estimates exclude offline computers: {offline.map(computer => computer.label).join(', ')}.</p>}
    {estimates && connected.some(computer => !byComputer.has(computer.id)) && <p role="status">Some connected estimates are unavailable.</p>}
    <div>
      <table role="table" className="settings-table settings-finance-table settings-adaptive-table">
        <colgroup><col/><col/><col/><col/><col/><col/></colgroup><thead><tr>
        {['Provider', 'Balance', 'Spent this month', 'Estimated', 'Billing key'].map(label => <th scope="col" key={label}>{label}</th>)}
        <th aria-label="Actions"/>
      </tr></thead><tbody>
        {[...(rows ?? []), ...extraRows].map(row => {
          const name = providers[row.id].name
          const key = billingRef(row.id)
          const estimate = estimated(row)
          const balanceSource = row.balance?.source === 'provider' ? `from ${name}`
            : row.balance ? `entry · ${date(row.balance.at)}` : ''
          const spendSource = row.spent?.source === 'billed'
            ? row.refreshedAt ? `billed · updated ${time(row.refreshedAt)}` : 'billed'
            : row.spent ? `from balance · ${date(row.spent.since ?? 0)}` : ''
          const message = [row.error, rowMessage?.id === row.id ? rowMessage.text : undefined].filter(Boolean).join(' · ')
          return <tr key={row.id}>
            <th scope="row"><span className="settings-line" title={name}>{name}</span>
              {message && <small className="settings-line" title={message} role="status">{message}</small>}
            </th>
            <td data-label="Balance">{row.balance ? <>
              <span className="settings-line" title={money(row.balance)}>{money(row.balance)}</span>
              <small className="settings-muted settings-line" title={[balanceSource, row.note].filter(Boolean).join(' · ')}>{balanceSource}</small>
            </> : '—'}</td>
            <td data-label="Spent this month">{row.spent ? <>
              <span className="settings-line" title={money(row.spent)}>{money(row.spent)}</span>
              <small className="settings-muted settings-line" title={row.refreshedAt ? `${spendSource} · ${date(Date.parse(row.refreshedAt))}` : spendSource}>{spendSource}</small>
            </> : '—'}</td>
            <td data-label="Estimated"><EstimateValue amount={estimate.amount} breakdown={estimate.title}/></td>
            <td data-label="Billing key">{key ? row.billingKey ? <span aria-label="Billing key added">✅</span>
              : <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'set-key' })}>+ Add</button> : '–'}</td>
            <td className="settings-action-cell"><SettingsActions label={`Actions for ${name}`}>
              {(row.id !== 'xai' || row.manualBalance) && <>
                <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'balance' })}>Set balance</button>
                <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'top-up' })}>Add top-up</button>
              </>}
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
        <tr><th scope="row"><span className="settings-line" title="Google Gemini">Google Gemini</span></th><td colSpan={5}><a href="https://aistudio.google.com/" target="_blank" rel="noreferrer">Open AI Studio ↗</a></td></tr>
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
