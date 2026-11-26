import { macSettingsHint, remoteSettings } from './shared-settings.js'
import { Button, Input, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { useEffect, useRef, useState } from 'react'
import { billingRef, providerIds, providers, type Money, type Provider, type ProviderRow } from '../providers.js'
import { billingChanged } from './billing.js'
import { computerBridge } from './computers.js'
import { PricePopup } from './price-popup.js'
import { providerGroup, providerName, type KeyProvider, type ProviderKeys } from './provider-keys.js'
import { SettingsActions, SettingsMenuItem, SettingsSelect, SettingsWarning as InlineWarning } from './settings-controls.js'

type Change = 'balance' | 'set-key' | 'api-key'
type TableRow = Omit<ProviderRow, 'id'> & { id: string; name: string; billingId?: Provider; routes: KeyProvider[] }
type Editor = { row: TableRow; action: Change; authentication?: KeyProvider }
function apiKeys(row: TableRow): KeyProvider[] {
  const unique = new Map<string, KeyProvider>()
  for (const route of row.routes) {
    if (route.ref && route.credential?.configured && !unique.has(route.ref)) unique.set(route.ref, route)
  }
  return [...unique.values()]
}

const addableRoute = (row: TableRow) => row.routes.find(route => route.ref && route.credential?.writable && !remoteSettings())
const labels: Record<Change, string> = { balance: 'Edit balance', 'set-key': 'Edit billing key', 'api-key': 'Edit API key' }
const url = () => new URL('symphonai/providers', document.baseURI)
const money = (value: Money) => new Intl.NumberFormat(undefined, {
  style: 'currency', currency: value.currency, maximumFractionDigits: 4,
}).format(value.amount)
const time = (value: string) => new Date(value).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
const date = (value: number) => new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

function Amount({ text, detail }: { text: string; detail?: string }) {
  if (!detail) return <>{text}</>
  return <Tooltip label={detail}><span title={detail} tabIndex={0}>{text}</span></Tooltip>
}

export function ProvidersSettings({ keys }: { keys: ProviderKeys }) {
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
  const remote = remoteSettings()
  const fetchRows = async (signal?: AbortSignal): Promise<ProviderRow[]> => {
    if (remote) {
      if (!bridge?.providerBilling) throw new Error('Mac billing is unavailable.')
      return await bridge.providerBilling() as ProviderRow[]
    }
    const response = await fetch(url(), { cache: 'no-store', signal })
    if (!response.ok) throw new Error()
    return await response.json() as ProviderRow[]
  }
  const [rows, setRows] = useState<ProviderRow[]>()
  const [error, setError] = useState('')
  const [rowMessage, setRowMessage] = useState<{ id: string; text: string }>()
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<Editor>()
  const [confirmation, setConfirmation] = useState<{ title: string; remove(): void }>()
  const [currency, setCurrency] = useState('USD')
  const revision = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      const attempt = revision.current
      try {
        const next = await fetchRows(controller.signal)
        if (!controller.signal.aborted && revision.current === attempt) { setRows(next); setError('') }
      } catch {
        if (!controller.signal.aborted && revision.current === attempt) setError('Provider settings are unavailable.')
      }
    }
    void load()
    const interval = setInterval(() => { void load() }, 15 * 60000)
    return () => { clearInterval(interval); controller.abort() }
  }, [])

  const editApiKey = (row: TableRow, authentication: KeyProvider) => {
    setRowMessage(undefined)
    setEditor({ row, action: 'api-key', authentication })
    setShowPicker(false)
  }

  const operate = async (row: TableRow, action: Exclude<Change, 'api-key'> | 'refresh' | 'remove-key' | 'track-key' | 'top-up', values: Record<string, unknown> = {}) => {
    if (!row.billingId) return
    revision.current++
    setBusy(true)
    setRowMessage(undefined)
    try {
      const response = await fetch(url(), { method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: row.billingId, action, ...values }) })
      if (!response.ok) throw new Error()
      const next = await response.json() as ProviderRow[]
      setRows(next)
      const updated = next.find(item => item.id === row.billingId)
      setEditor(action === 'set-key' && updated?.keyChoices?.length
        ? { row: { ...row, ...updated }, action: 'set-key' } : undefined)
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
      const next = row.billingId ? await fetch(url(), { method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: row.billingId, action: 'api-key-changed' }),
      }).then(async response => response.ok ? await response.json() as ProviderRow[] : fetchRows()) : await fetchRows()
      if (revision.current === attempt) setRows(next)
    } catch { setRowMessage({ id: row.id, text: 'Could not change the API key.' }) }
    finally { setBusy(false) }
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
      billingKey: false,
    })
  }
  for (const billingId of providerIds) {
    const group = grouped.get(billingId)
    const data = rows?.find(row => row.id === billingId)
    if (!group && !data?.billingKey) continue
    grouped.set(billingId, { billingKey: false, ...data,
      id: billingId, billingId, routes: group?.routes ?? [], name: providers[billingId].name })
  }
  const table = [...grouped.values()].sort((a, b) => a.name.localeCompare(b.name))
  for (const row of table) {
    const preferred = row.id === 'deepseek' ? 'deepseek-official' : row.id === 'moonshot' ? 'moonshotai' : row.id
    row.routes.sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred) || a.id.localeCompare(b.id))
  }
  const keyed = (row: TableRow) => row.billingKey || apiKeys(row).length > 0 || remote && !!(row.balance || row.spent)
  const query = search.trim().toLocaleLowerCase()
  const choices = table.filter(row => !keyed(row) && row.name.toLocaleLowerCase().includes(query))
  const warning = [keyError && 'Provider directory unavailable.', error].filter(Boolean).join(' · ')

  return <section aria-labelledby="symphonai-providers">
    <header className="settings-heading"><h2 id="symphonai-providers">Providers<InlineWarning message={warning}/></h2>
      <div className="settings-provider-actions">
        <Button size="sm" variant="outline" onClick={() => setShowPrices(true)}>Prices</Button>
        <Button size="sm" variant="outline" aria-label="Add provider" disabled={remote || busy || !directory || (!rows && !error)} title={remote ? macSettingsHint : "Add provider"}
          onClick={() => { setSearch(''); setShowPicker(true) }}>+</Button>
      </div>
    </header>
    {showPrices && <PricePopup providerIds={(directory ?? []).filter(row => row.priceConfigured).map(row => row.id)} close={() => setShowPrices(false)}/>}
    {!rows && !error && <p role="status">Loading providers…</p>}
    <div className="settings-table-frame">
      <table className="settings-table settings-finance-table">
        <thead><tr>
        {['Provider', 'Balance', 'Spent this month'].map(label => <th scope="col" key={label}>{label}</th>)}
        <th aria-label="Actions"/>
      </tr></thead><tbody>
        {table.filter(keyed).map(row => {
          const { name } = row
          const key = row.billingId && billingRef(row.billingId)
          const configured = apiKeys(row)
          const addable = addableRoute(row)
          const editable = configured.find(route => route.credential?.writable) ?? addable
          const actions = !remote && (editable || row.billingId)
          const balanceSource = row.balance?.source === 'provider' ? `From ${row.name}`
            : row.balance ? `Your entry · ${date(row.balance.at)}` : ''
          const spendSource = row.spent?.source === 'billed'
            ? row.refreshedAt ? `Billed · ${time(row.refreshedAt)}` : 'Billed'
            : row.spent ? `From balance · ${date(row.spent.since ?? 0)} · Whole account. Use a separate account to see only SymphonAI.` : ''
          const feedback = rowMessage?.id === row.id ? rowMessage : undefined
          const warning = [row.error, feedback?.text,
            key && !row.billingKey ? 'Add a billing key to see spend.' : undefined,
            !configured.length && (row.billingId === 'deepseek' || row.billingId === 'moonshot') ? 'Add an API key to see balance.' : undefined,
          ].filter(Boolean).join(' · ')
          return <tr key={row.id}>
            <th scope="row"><span className="provider-name-row"><span title={name}>{name}</span>
              <InlineWarning message={warning}/>
            </span></th>
            <td>{row.balance
              ? <Amount text={money(row.balance)} detail={[balanceSource, row.note].filter(Boolean).join(' · ')}/>
              : row.id === 'google' ? <a href="https://aistudio.google.com/" target="_blank" rel="noreferrer">AI Studio ↗</a> : '—'}</td>
            <td><Amount text={row.spent ? money(row.spent) : '—'} detail={spendSource}/></td>
            <td className="settings-action-cell">{actions && <SettingsActions label={`Actions for ${name}`}>
              {row.manualBalance && <SettingsMenuItem disabled={busy} onClick={() => {
                setCurrency(row.balance?.currency ?? 'USD'); setRowMessage(undefined); setEditor({ row, action: 'balance' })
              }}>Edit balance</SettingsMenuItem>}
              {editable && <SettingsMenuItem disabled={busy} onClick={() => editApiKey(row, editable)}>Edit API key</SettingsMenuItem>}
              {key && <SettingsMenuItem disabled={busy} onClick={() => {
                setRowMessage(undefined); setEditor({ row, action: 'set-key' })
              }}>Edit billing key</SettingsMenuItem>}
              {row.billingId && <SettingsMenuItem disabled={busy} onClick={() => { void operate(row, 'refresh') }}>Refresh</SettingsMenuItem>}
            </SettingsActions>}</td>
          </tr>
        })}
      </tbody></table>
    </div>
    {showPicker && <Modal open title="Add provider" closeLabel="Close provider picker" onClose={() => setShowPicker(false)} className="symphonai-settings-modal">
      <div className="settings-provider-picker">
        <Input type="search" data-modal-autofocus="" aria-label="Search providers" placeholder="Search providers" value={search}
          onChange={event => setSearch(event.target.value)}/>
        {choices.length ? <ul>{choices.map(row => {
          const route = addableRoute(row)
          return <li key={row.id}><Button size="sm" disabled={!route} title={route ? undefined : remoteSettings() ? macSettingsHint : 'API key setup is unavailable for this provider'}
            onClick={() => { if (route) editApiKey(row, route) }}>{row.name}</Button></li>
        })}</ul> : <p role="status">No matching providers.</p>}
      </div>
    </Modal>}
    {editor && !confirmation && <Modal open title={`${labels[editor.action]} · ${editor.row.name}`} closeLabel="Cancel"
      onClose={() => { if (!busy) setEditor(undefined) }} className="symphonai-settings-modal">
      <form className="settings-form" onSubmit={event => {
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
          const keyId = data.get('key-id')
          if (key || team && team !== editor.row.team) {
            form.reset()
            void operate(editor.row, 'set-key', { ...(key ? { key } : {}), ...(team ? { team } : {}) })
          }
          else if (keyId) void operate(editor.row, 'track-key', { keyId })
        } else {
          const topUp = data.get('top-up')
          if (topUp) void operate(editor.row, 'top-up', { amount: Number(topUp), currency })
          else if (data.get('amount')) void operate(editor.row, 'balance', { amount: Number(data.get('amount')), currency })
        }
      }}>
        {editor.action === 'api-key' ? <>
          {apiKeys(editor.row).filter(route => route.credential?.writable).length > 1 && <SettingsSelect label="API key route"
            value={editor.authentication?.ref ?? ''} items={apiKeys(editor.row).filter(route => route.credential?.writable)
              .map(route => ({ id: route.ref!, label: providerName(route.id) }))} onSelect={id => {
                const authentication = apiKeys(editor.row).find(route => route.ref === id)
                setEditor({ ...editor, authentication })
              }}/>}
          <label>API key <Input key={editor.authentication?.ref} name="api-key" type="password" data-modal-autofocus="" required maxLength={4096} autoComplete="off"/></label>
        </> : editor.action === 'set-key' ? <>
          <label>Billing key <Input name="billing-key" type="password" required={!editor.row.billingKey} maxLength={1024} autoComplete="off"/></label>
          {editor.row.billingId === 'xai' && <label>Team ID <Input name="team" required defaultValue={editor.row.team} maxLength={36}/></label>}
          {!!editor.row.keyChoices?.length && <>
            <input type="hidden" name="key-id" value={editor.row.keyId ?? ''}/>
            <label>API key to track <SettingsSelect label="API key to track" value={editor.row.keyId ?? 'Choose key'}
              items={editor.row.keyChoices.map(key => ({ id: key.id, label: key.name }))}
              onSelect={keyId => setEditor({ ...editor, row: { ...editor.row, keyId } })}/></label>
          </>}
        </> : <>
          <label>Current balance <Input name="amount" defaultValue={editor.row.balance?.amount} type="number" step="any" max={1e9}/></label>
          <label>Add top-up <Input name="top-up" style={{ maxInlineSize: "12em" }} type="number" step="any" min={0.00000001} max={1e9}/></label>
        </>}
        <div className="settings-form-actions">
          {(editor.action === 'api-key' && editor.authentication?.credential?.source === 'file' || editor.action === 'set-key' && editor.row.billingKey) &&
            <Button size="sm" disabled={busy} style={{ marginInlineEnd: 'auto' }} onClick={() => {
              const api = editor.action === 'api-key'
              setConfirmation({ title: `Remove the ${editor.row.name} ${api ? 'API' : 'billing'} key?`, remove: () => {
                if (api && editor.authentication) void changeApiKey(editor.row, editor.authentication)
                else void operate(editor.row, 'remove-key')
              } })
            }}>Remove key</Button>}
          <InlineWarning message={rowMessage?.id === editor.row.id ? rowMessage.text : undefined}/>
          <Button size="sm" disabled={busy} onClick={() => setEditor(undefined)}>Cancel</Button>
          <Button size="sm" variant="primary" type="submit" disabled={busy}>Save</Button>
        </div>
      </form>
    </Modal>}
    {confirmation && <Modal open title={confirmation.title} closeLabel="Cancel" onClose={() => setConfirmation(undefined)}
      footer={<><Button onClick={() => setConfirmation(undefined)}>Cancel</Button>
        <Button variant="primary" onClick={() => { setConfirmation(undefined); confirmation.remove() }}>Remove</Button></>}/>}
  </section>
}
