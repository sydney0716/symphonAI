import { InlineWarning } from './inline-warning.js'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { billingRef, providerIds, providers, type Money, type Provider, type ProviderRow } from '../providers.js'
import { billingChanged } from './billing.js'
import { computerBridge, useComputerSnapshot } from './computers.js'
import type { ComputerEstimate } from '../../../../apps/shell/src/computer-contract.js'
import { PricePopup } from './price-popup.js'
import { providerGroup, providerName, type KeyProvider, type ProviderKeys } from './provider-keys.js'
import { SettingsActions } from './settings-controls.js'

type Change = 'balance' | 'top-up' | 'set-key' | 'api-key'
type TableRow = Omit<ProviderRow, 'id'> & { id: string; name: string; billingId?: Provider; routes: KeyProvider[] }
type Editor = { row: TableRow; action: Change; authentication?: KeyProvider }
function apiKeys(row: TableRow): KeyProvider[] {
  const unique = new Map<string, KeyProvider>()
  for (const route of row.routes) {
    if (route.ref && route.credential?.configured && !unique.has(route.ref)) unique.set(route.ref, route)
  }
  return [...unique.values()]
}

const addableRoute = (row: TableRow) => row.routes.find(route => route.ref && route.credential?.writable)
const labels: Record<Change, string> = { balance: 'Set balance', 'top-up': 'Add top-up', 'set-key': 'Billing key', 'api-key': 'API key' }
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
@container (max-width:450px){.provider-estimate{display:inline-block;vertical-align:bottom}.provider-estimate [role=tooltip]{inset-inline:0 auto}}
`

function EstimateValue({ amount, breakdown }: { amount: number | null; breakdown?: string }) {
  const id = useId()
  return <span className="provider-estimate" tabIndex={breakdown ? 0 : undefined} aria-describedby={breakdown ? id : undefined}>
    <span className="settings-line">{amount === null ? '—' : money({ amount, currency: 'USD' })}</span>
    {breakdown && <span id={id} role="tooltip">{breakdown}</span>}
  </span>
}

export function ProvidersSettings({ keys, children }: { keys: ProviderKeys; children: ReactNode }) {
  const [directory, setDirectory] = useState<KeyProvider[]>()
  const [keyError, setKeyError] = useState(false)
  const [showPrices, setShowPrices] = useState(false)
  const [showPicker, setShowPicker] = useState(false)
  const [search, setSearch] = useState('')
  const keyRevision = useRef(0)
  const loadKeys = async () => {
    const revision = ++keyRevision.current
    try {
      const rows = await keys.load()
      if (revision === keyRevision.current) { setDirectory(rows); setKeyError(false) }
    } catch { if (revision === keyRevision.current) setKeyError(true) }
  }
  useEffect(() => {
    void loadKeys()
    const stop = keys.subscribe(() => { void loadKeys() })
    return () => { keyRevision.current++; stop?.() }
  }, [keys])
  const bridge = computerBridge()
  const snapshot = useComputerSnapshot(bridge)
  const offline = snapshot?.computers.filter(computer => computer.state === 'offline') ?? []
  const connected = snapshot?.computers.filter(computer => computer.state === 'connected') ?? []
  const targets = connected.filter(computer => computer.remote)
  const connectionKey = JSON.stringify(connected.map(computer => computer.id))
  const [estimates, setEstimates] = useState<ComputerEstimate[]>()
  const [rows, setRows] = useState<ProviderRow[]>()
  const [error, setError] = useState('')
  const [rowMessage, setRowMessage] = useState<{ id: string; text: string; success?: boolean }>()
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

  const dialogOpen = showPicker || !!editor
  useEffect(() => {
    if (!dialogOpen) return
    if (!dialog.current?.open) dialog.current?.showModal()
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !dialog.current?.open) return
      event.preventDefault()
      event.stopPropagation()
      if (!busy) { setEditor(undefined); setShowPicker(false) }
    }
    window.addEventListener('keydown', dismiss, true)
    return () => window.removeEventListener('keydown', dismiss, true)
  }, [dialogOpen, busy])

  const editApiKey = (row: TableRow, authentication: KeyProvider) => {
    setRowMessage(undefined)
    setEditor({ row, action: 'api-key', authentication })
    setShowPicker(false)
  }

  const operate = async (row: TableRow, action: Exclude<Change, 'api-key'> | 'refresh' | 'remove-key', values: Record<string, unknown> = {}) => {
    if (!row.billingId) return
    revision.current++
    setBusy(true)
    setRowMessage(undefined)
    try {
      const response = await fetch(url(), { method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: row.billingId, action, ...values }) })
      if (!response.ok) throw new Error()
      setRows(await response.json() as ProviderRow[])
      setEditor(undefined)
      if (row.billingId === 'anthropic' && (action === 'set-key' || action === 'remove-key')) billingChanged()
    } catch { setRowMessage({ id: row.id, text: 'Could not update this provider.' }) }
    finally {
      revision.current++
      setBusy(false)
    }
  }

  const changeApiKey = async (row: TableRow, authentication: KeyProvider, value?: string) => {
    setBusy(true)
    setRowMessage(undefined)
    try {
      await keys.write(authentication, value)
      setEditor(undefined)
      void loadKeys()
      const attempt = ++revision.current
      void fetch(url(), { cache: 'no-store' }).then(async response => {
        if (!response.ok) return
        const next = await response.json() as ProviderRow[]
        if (revision.current === attempt) setRows(next)
      }).catch(() => {})
    } catch { setRowMessage({ id: row.id, text: 'Could not change the API key.' }) }
    finally { setBusy(false) }
  }

  const now = new Date()
  const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  const byComputer = new Map(estimates?.filter(row => row.estimate?.month === month).map(row => [row.id, row.estimate]))
  const estimated = (row: TableRow) => {
    if (!row.billingId || !bridge?.providerEstimates) return { amount: row.estimate, title: undefined }
    const parts = connected.map(computer => {
      const value = byComputer.get(computer.id)
      return { label: computer.label, amount: value?.amounts[row.billingId!], partial: value?.partial }
    })
    let amount: number | null = null
    for (const part of parts) if (typeof part.amount === 'number') amount = (amount ?? 0) + part.amount
    const title = parts.map(part => `${part.label}: ${typeof part.amount === 'number'
      ? money({ amount: part.amount, currency: 'USD' }) + (part.partial ? ' (partial)' : '') : 'Unavailable'}`).join(' · ')
    return { amount, title }
  }
  const grouped = new Map<string, TableRow>()
  for (const route of directory ?? []) {
    const id = providerGroup(route.id)
    const group = grouped.get(id)
    if (group) {
      group.routes.push(route)
      if (route.id === id) group.name = providerName(id, route.name)
    } else grouped.set(id, {
      id, name: providerName(id, route.id === id ? route.name : undefined), routes: [route],
      copyable: false, billingKey: false, estimate: null,
    })
  }
  for (const billingId of providerIds) {
    const group = grouped.get(billingId)
    const data = rows?.find(row => row.id === billingId)
    if (!group && !data?.billingKey) continue
    grouped.set(billingId, { copyable: false, billingKey: false, estimate: null, ...data,
      id: billingId, billingId, routes: group?.routes ?? [], name: providers[billingId].name })
  }
  const table = [...grouped.values()].sort((a, b) => a.name.localeCompare(b.name))
  for (const row of table) {
    const preferred = row.id === 'deepseek' ? 'deepseek-official' : row.id === 'moonshot' ? 'moonshotai' : row.id
    row.routes.sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred) || a.id.localeCompare(b.id))
  }
  const keyed = (row: TableRow) => row.billingKey || apiKeys(row).length > 0
  const query = search.trim().toLocaleLowerCase()
  const choices = table.filter(row => !keyed(row) && row.name.toLocaleLowerCase().includes(query))
  const warning = [
    keyError && 'Provider directory unavailable.', error,
    offline.length > 0 && `Estimates exclude offline computers: ${offline.map(computer => computer.label).join(', ')}.`,
    estimates && connected.some(computer => !byComputer.has(computer.id)) && 'Some connected estimates are unavailable.',
  ].filter(Boolean).join(' · ')

  return <section aria-labelledby="symphonai-providers">
    <style>{estimateStyles}</style>
    <header className="settings-heading"><h2 id="symphonai-providers">Providers<InlineWarning message={warning}/></h2>
      <div className="settings-provider-actions">
        <button type="button" onClick={() => setShowPrices(true)}>Prices</button>
        <button type="button" aria-label="Add provider" title="Add provider" disabled={busy || !directory || (!rows && !error)}
          onClick={() => { setSearch(''); setShowPicker(true) }}>+</button>
      </div>
    </header>
    {children}
    {showPrices && <PricePopup providerIds={(directory ?? []).filter(row => row.priceConfigured).map(row => row.id)} close={() => setShowPrices(false)}/>}
    {!rows && !error && <p role="status">Loading providers…</p>}
    <div>
      <table role="table" className="settings-table settings-finance-table settings-adaptive-table">
        <colgroup><col/><col/><col/><col/><col/><col/><col/><col/></colgroup><thead><tr>
        {['Provider', 'Balance', 'Spent this month', 'Source', 'Estimated', 'API key', 'Billing key'].map(label => <th scope="col" key={label}>{label}</th>)}
        <th aria-label="Actions"/>
      </tr></thead><tbody>
        {table.filter(keyed).map(row => {
          const { name } = row
          const key = row.billingId && billingRef(row.billingId)
          const configured = apiKeys(row)
          const addable = addableRoute(row)
          const estimate = estimated(row)
          const balanceSource = row.balance?.source === 'provider' ? row.name
            : row.balance ? `Your entry · ${date(row.balance.at)}` : ''
          const spendSource = row.spent?.source === 'billed'
            ? row.refreshedAt ? `Billed · ${time(row.refreshedAt)}` : 'Billed'
            : row.spent ? `From balance · ${date(row.spent.since ?? 0)}` : ''
          const source = [balanceSource, spendSource].filter(Boolean).join(' / ')
          const feedback = rowMessage?.id === row.id ? rowMessage : undefined
          const warning = [row.error, feedback?.success ? undefined : feedback?.text].filter(Boolean).join(' · ')
          return <tr key={row.id}>
            <th scope="row"><span className="provider-name-row"><span className="provider-name" title={name}>{name}</span>
              <InlineWarning message={warning}/>
              {feedback?.success && <> <span title={feedback.text} aria-label={feedback.text} role="status">✓</span></>}
            </span></th>
            <td data-label="Balance">{row.balance
              ? <span title={row.note}>{money(row.balance)}</span>
              : row.id === 'google' ? <a href="https://aistudio.google.com/" target="_blank" rel="noreferrer">AI Studio ↗</a> : '—'}</td>
            <td data-label="Spent this month">{row.spent ? money(row.spent) : '—'}</td>
            <td data-label="Source"><span title={row.refreshedAt ? `${source} · ${date(Date.parse(row.refreshedAt))}` : source}>{source || '—'}</span></td>
            <td data-label="Estimated"><EstimateValue amount={estimate.amount} breakdown={estimate.title}/></td>
            <td data-label="API key">{configured.length ? <span aria-label="API key added">✅</span>
              : addable ? <button type="button" disabled={busy}
                aria-label={`Add ${name} API key`} onClick={() => editApiKey(row, addable)}>+ Add</button> : '—'}</td>
            <td data-label="Billing key">{key ? row.billingKey ? <span aria-label="Billing key added">✅</span>
              : <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'set-key' })}>+ Add</button> : '–'}</td>
            <td className="settings-action-cell"><SettingsActions label={`Actions for ${name}`}>
              {(row.billingId && (row.billingId !== 'xai' || row.manualBalance)) && <>
                <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'balance' })}>Set balance</button>
                <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'top-up' })}>Add top-up</button>
              </>}
              {row.billingId && <button type="button" disabled={busy} onClick={() => { void operate(row, 'refresh') }}>Refresh now</button>}
              {configured.filter(route => route.credential?.writable).map(route => {
                const suffix = configured.length > 1 ? ` · ${providerName(route.id)}` : ''
                return <div key={route.ref}>
                  <button type="button" disabled={busy} onClick={() => editApiKey(row, route)}>Change API key{suffix}</button>
                  {route.credential?.source === 'file' && <button type="button" disabled={busy} onClick={() => {
                    if (window.confirm(`Remove the ${name} API key${suffix}?`)) void changeApiKey(row, route)
                  }}>Remove API key{suffix}</button>}
                </div>
              })}
              {key && row.billingKey && <>
                <button type="button" disabled={busy} onClick={() => setEditor({ row, action: 'set-key' })}>Change billing key</button>
                <button type="button" disabled={busy} onClick={() => {
                  if (window.confirm(`Remove the ${name} billing key?`)) void operate(row, 'remove-key')
                }}>Remove billing key</button>
              </>}
              {row.copyable && row.billingId && targets.map(computer => <button key={computer.id} type="button" disabled={busy} onClick={() => {
                setRowMessage(undefined)
                void bridge?.copyProviderKey(computer.id, row.billingId!).then(result => {
                  if (result !== 'canceled') setRowMessage({ id: row.id, success: result === 'copied', text: result === 'copied' ? 'API key copied.' : 'No saved API key could be copied.' })
                }, () => setRowMessage({ id: row.id, text: 'Could not copy the API key.' }))
              }}>Copy API key to {computer.label}</button>)}
            </SettingsActions></td>
          </tr>
        })}
      </tbody></table>
    </div>
    {dialogOpen && <dialog ref={dialog} className={showPicker ? 'settings-provider-dialog' : undefined}
      aria-label={editor ? labels[editor.action] : 'Add provider'} onCancel={event => {
      event.preventDefault()
      if (!busy) { setEditor(undefined); setShowPicker(false) }
    }}>
      {showPicker && <div className="settings-provider-picker">
        <header className="settings-heading"><h3>Add provider</h3>
          <button type="button" aria-label="Close provider picker" onClick={() => setShowPicker(false)}>×</button></header>
        <input type="search" autoFocus aria-label="Search providers" placeholder="Search providers" value={search}
          onChange={event => setSearch(event.target.value)}/>
        {choices.length ? <ul>{choices.map(row => {
          const route = addableRoute(row)
          return <li key={row.id}><button type="button" disabled={!route} title={route ? undefined : 'API key setup is unavailable for this provider'}
            onClick={() => { if (route) editApiKey(row, route) }}>{row.name}</button></li>
        })}</ul> : <p role="status">No matching providers.</p>}
      </div>}
      {editor && <div>
        <h4>{labels[editor.action]} · {editor.row.name}
          <InlineWarning message={rowMessage?.id === editor.row.id && !rowMessage.success ? rowMessage.text : undefined}/>
        </h4>
        <form onSubmit={event => {
          event.preventDefault()
          const form = event.currentTarget
          const data = new FormData(form)
          if (editor.action === 'api-key') {
            const value = String(data.get('api-key') ?? '').trim()
            form.reset()
            if (value && editor.authentication) void changeApiKey(editor.row, editor.authentication, value)
          } else if (editor.action === 'set-key') {
            const key = String(data.get('billing-key') ?? '').trim()
            const team = data.get('team')
            form.reset()
            void operate(editor.row, editor.action, { key, ...(team ? { team } : {}) })
          } else {
            void operate(editor.row, editor.action, { amount: Number(data.get('amount')), currency: data.get('currency') })
          }
        }}>
          {editor.action === 'api-key' ? <label>API key <input name="api-key" type="password" autoFocus required maxLength={4096} autoComplete="off"/></label>
            : editor.action === 'set-key' ? <>
            <label>Billing key <input name="billing-key" type="password" required maxLength={1024} autoComplete="off"/></label>
            {editor.row.billingId === 'xai' && <label>Team ID <input name="team" required defaultValue={editor.row.team} maxLength={36}/></label>}
          </> : <>
            <label>Amount <input name="amount" required type="number" step="any" min={0} max={1e9}/></label>
            <label>Currency <select name="currency" defaultValue={editor.row.balance?.currency ?? 'USD'}>
              <option>USD</option>{(editor.row.billingId === 'moonshot' || editor.row.billingId === 'deepseek') && <option>CNY</option>}
            </select></label>
          </>}
          <button type="submit" disabled={busy}>Save</button>
          <button type="button" disabled={busy} onClick={() => setEditor(undefined)}>Cancel</button>
        </form>
      </div>}
    </dialog>}
  </section>
}
