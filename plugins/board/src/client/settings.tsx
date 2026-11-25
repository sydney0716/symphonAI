import { SettingsActions, settingsTableStyles } from './settings-controls.js'
import { SymphonAIMark } from './brand.js'
import { computerBridge, useComputerSnapshot } from './computers.js'
import { AwakeSetting } from './awake.js'
import { ProvidersSettings } from './providers.js'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { tokenFields } from '../prices.js'
import type { PriceOverride, PriceTableRow, DisplayPriceSource } from '../usage.js'
import { roles, roleDefaults, modelKey, type ModelChoice, type RoleSettings } from '../roles.js'

type Settings = { roles: RoleSettings; prices: { overrides: PriceOverride[] }; billing: { apiKeyId: string } }
type CatalogModel = ModelChoice
type RolesForm = ConfigForm<Settings>
function ComputerSettings() {
  const bridge = computerBridge()
  const snapshot = useComputerSnapshot(bridge)
  const [editing, setEditing] = useState<{ id: string; label: string }>()
  const [message, setMessage] = useState('')
  if (!bridge || !snapshot) return null
  const run = (operation: Promise<unknown>) => {
    setMessage('')
    void operation.catch(() => setMessage('Could not change the computer settings.'))
  }
  return <section aria-labelledby="symphonai-settings-computers">
    <header className="settings-heading">
      <h3 id="symphonai-settings-computers">Devices</h3>
      <button type="button" title="Add computer" aria-label="Add computer" onClick={() => run(bridge.add())}>+</button>
    </header>
    <table className="settings-table"><thead><tr><th scope="col">Device</th><th className="settings-date-column" scope="col">Added</th><th className="settings-action-column" aria-label="Actions"/></tr></thead>
      <tbody>{snapshot.computers.map(computer => <tr key={computer.id}>
        <td>{editing?.id === computer.id ? <form onSubmit={event => {
          event.preventDefault()
          run(bridge.rename(editing.id, editing.label).then(() => setEditing(undefined)))
        }} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setEditing(undefined) } }}>
          <label>Computer name <input autoFocus required maxLength={80} value={editing.label}
            onChange={event => setEditing({ id: computer.id, label: event.currentTarget.value })}/></label>
          <button type="submit">Rename</button>{' '}
          <button type="button" onClick={() => setEditing(undefined)}>Cancel</button>
        </form> : <>
          <span className="settings-dot" role="img" data-state={computer.state} aria-label={computer.state} title={computer.state}/>
          {computer.label} {snapshot.defaultId === computer.id && <small className="settings-muted">Default</small>}
        </>}</td>
        <td>{computer.addedAt ? new Date(computer.addedAt).toLocaleDateString() : '–'}</td>
        <td>{(computer.remote || snapshot.defaultId !== computer.id) && <SettingsActions label={`Actions for ${computer.label}`}>
          {computer.remote && <button type="button" onClick={() => setEditing({ id: computer.id, label: computer.label })}>Rename</button>}
          {snapshot.defaultId !== computer.id && <button type="button" onClick={() => run(bridge.makeDefault(computer.id))}>Make default</button>}
          {computer.remote && <button type="button" onClick={() => run(bridge.remove(computer.id))}>Remove</button>}
        </SettingsActions>}</td>
      </tr>)}</tbody>
    </table>
    {message && <p role="status">{message}</p>}
  </section>
}

type PhoneStatus = {
  enabled: boolean
  domain?: string
  externalPort?: number
  lan?: string
  update?: boolean
  certificate?: string
  pairingId?: string
  devices: { id: string; name: string; expires: string; addedAt?: string }[]
}
type PhoneBridge = {
  computer?: { remote: boolean }
  phone?(action: 'pairing-qr' | 'check' | 'reconnect', data?: string): Promise<unknown>
}

async function phoneFetch<T>(body?: Record<string, unknown>): Promise<T> {
  const response = await fetch(new URL('symphonai/phone', document.baseURI), body ? {
    method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : { cache: 'no-store' })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Phone access is unavailable.')
  return data as T
}

function PhoneAccess() {
  const bridge = window.symphonaiShell as PhoneBridge | undefined
  const [status, setStatus] = useState<PhoneStatus>()
  const [editing, setEditing] = useState(false)
  const [domain, setDomain] = useState('')
  const [port, setPort] = useState('8443')
  const [update, setUpdate] = useState(true)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [outside, setOutside] = useState<{ address: string; reachable: boolean }>()
  const [pairing, setPairing] = useState<{ id: string; expires: number; openedAt: number; png: string }>()
  const [pairingOpen, setPairingOpen] = useState(false)
  const pairingAttempt = useRef<{ id?: string }>()
  const dialog = useRef<HTMLDialogElement>(null)
  const [seconds, setSeconds] = useState(0)
  const token = useRef<HTMLInputElement>(null)
  const phone = bridge?.phone
  const address = status?.enabled ? `${status.domain}:${status.externalPort}` : undefined

  useEffect(() => {
    if (!bridge?.computer?.remote || !phone) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const requestedAt = Date.now()
        const next = await phoneFetch<PhoneStatus>()
        if (active) {
          setStatus(next)
          setPairing(current => current && requestedAt >= current.openedAt && next.pairingId !== current.id ? undefined : current)
        }
      } catch { /* Refresh after the SSH connection returns. */ }
      if (active) timer = setTimeout(() => { void load() }, 3000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [bridge, phone])

  useEffect(() => {
    if (!address || !phone || status?.certificate !== 'Issued') return
    let active = true
    void phone('check', `https://${address}/`).then(
      reachable => { if (active) setOutside({ address, reachable: reachable === true }) },
      () => { if (active) setOutside({ address, reachable: false }) },
    )
    return () => { active = false }
  }, [address, phone, status?.certificate])

  useEffect(() => {
    if (pairingOpen && !dialog.current?.open) dialog.current?.showModal()
  }, [pairingOpen])

  useEffect(() => () => {
    const attempt = pairingAttempt.current
    pairingAttempt.current = undefined
    if (attempt?.id) void phoneFetch({ action: 'cancel', id: attempt.id }).catch(() => {})
  }, [])

  useEffect(() => {
    if (!pairing) return
    const tick = () => setSeconds(Math.max(0, Math.ceil((pairing.expires - Date.now()) / 1000)))
    tick()
    const timer = window.setInterval(tick, 250)
    return () => window.clearInterval(timer)
  }, [pairing])

  if (!status || !phone) return null
  const run = async (operation: () => Promise<void>) => {
    setSaving(true)
    setMessage('')
    try { await operation() }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Phone access is unavailable.') }
    finally { setSaving(false) }
  }
  const reconnect = () => {
    setMessage('Reconnecting to Ubuntu…')
    window.setTimeout(() => { void phone('reconnect').catch(() => {}) }, 1500)
  }
  const edit = () => {
    setDomain(status.domain ?? '')
    setPort(String(status.externalPort ?? 8443))
    setUpdate(status.update !== false)
    setEditing(true)
  }
  const submitSetup = () => run(async () => {
    const duckDnsToken = token.current?.value ?? ''
    if (token.current) token.current.value = ''
    const result = await phoneFetch<{ restart?: boolean }>({
      action: 'setup', domain: domain.trim().toLowerCase(), externalPort: Number(port), update, token: duckDnsToken,
    })
    setEditing(false)
    if (result.restart) reconnect()
    else setStatus(await phoneFetch<PhoneStatus>())
  })
  const closePairing = () => {
    const id = pairingAttempt.current?.id ?? pairing?.id ?? status.pairingId
    pairingAttempt.current = undefined
    setPairingOpen(false)
    setPairing(undefined)
    setName('')
    if (id) void run(async () => {
      await phoneFetch({ action: 'cancel', id })
      setStatus(await phoneFetch<PhoneStatus>())
    })
  }
  const beginPairing = () => run(async () => {
    const attempt: { id?: string } = {}
    pairingAttempt.current = attempt
    const next = await phoneFetch<{ id: string; code: string; expires: number; address: string }>({ action: 'add', name })
    if (pairingAttempt.current !== attempt) {
      await phoneFetch({ action: 'cancel', id: next.id })
      return
    }
    attempt.id = next.id
    try {
      const png = await phone('pairing-qr', next.address + ' ' + next.code)
      if (typeof png !== 'string') throw new Error('Could not draw the pairing code.')
      if (pairingAttempt.current === attempt) {
        setSeconds(Math.max(0, Math.ceil((next.expires - Date.now()) / 1000)))
        setPairing({ id: next.id, expires: next.expires, openedAt: Date.now(), png })
      }
    } catch (error) {
      await phoneFetch({ action: 'cancel', id: next.id })
      pairingAttempt.current = undefined
      throw error
    }
  })
  const tested = outside?.address === address ? outside : undefined
  return <>
    <section aria-label="Phone access">
      <h3>Phone access</h3>
      {address && <div className="settings-heading">
        <span>{address} · {status.certificate === 'Issued' ? 'Certificate issued' : status.certificate ?? 'Certificate pending'}
          {tested && (tested.reachable ? ' · Reachable' : ' · Unreachable')}</span>
        <SettingsActions label="Phone access actions">
          <button type="button" disabled={saving} onClick={edit}>Edit</button>
          <button type="button" disabled={saving} onClick={() => { void run(async () => {
            const reachable = await phone('check', `https://${address}/`).catch(() => false)
            setOutside({ address, reachable: reachable === true })
          }) }}>Check now</button>
          <button type="button" disabled={saving} onClick={() => {
            if (!window.confirm('Turn off phone access?')) return
            void run(async () => { await phoneFetch({ action: 'disable' }); setOutside(undefined); setEditing(false); reconnect() })
          }}>Turn off</button>
        </SettingsActions>
      </div>}
      {(!status.enabled || editing) && <form onSubmit={event => { event.preventDefault(); void submitSetup() }}>
        <label>DuckDNS name <input required placeholder="name.duckdns.org" value={domain} onChange={event => setDomain(event.target.value)}/></label>
        <label>DuckDNS token <input ref={token} type="password" required={!status.enabled} autoComplete="off"/></label>
        <label>External port <input required type="number" min="1024" max="65535" value={port} onChange={event => setPort(event.target.value)}/></label>
        <label><input type="checkbox" checked={update} onChange={event => setUpdate(event.target.checked)}/> Keep DuckDNS updated</label>
        <button type="submit" disabled={saving}>{status.enabled ? 'Save' : 'Turn on phone access'}</button>
        {status.enabled && <button type="button" disabled={saving} onClick={() => setEditing(false)}>Cancel</button>}
      </form>}
      {tested?.reachable === false && <p>Forward router port {status.externalPort} to {status.lan ?? 'the Ubuntu LAN address'} on port {status.externalPort}.</p>}
      {message && <p role="status">{message}</p>}
    </section>
    {status.enabled && <section aria-labelledby="symphonai-phones">
      <header className="settings-heading"><h3 id="symphonai-phones">Phones</h3>
        <button type="button" title="Add phone" aria-label="Add phone" disabled={saving} onClick={() => {
          setMessage('')
          setPairingOpen(true)
        }}>+</button>
      </header>
      <table className="settings-table"><thead><tr><th scope="col">Name</th><th scope="col">Added</th>
        <th scope="col">Expires</th><th aria-label="Actions"/></tr></thead>
        <tbody>{status.devices.map(device => <tr key={device.id}>
          <th scope="row">{device.name}</th>
          <td>{device.addedAt ? new Date(device.addedAt).toLocaleDateString() : '–'}</td>
          <td>{new Date(device.expires).toLocaleDateString()}</td>
          <td><SettingsActions label={`Actions for ${device.name}`}>
            <button type="button" disabled={saving} onClick={() => {
              if (!window.confirm(`Remove ${device.name}?`)) return
              void run(async () => { await phoneFetch({ action: 'remove', id: device.id }); setStatus(await phoneFetch<PhoneStatus>()) })
            }}>Remove</button>
          </SettingsActions></td>
        </tr>)}</tbody>
      </table>
      {pairingOpen && <dialog ref={dialog} aria-label="Add phone" onCancel={event => { event.preventDefault(); closePairing() }}>
        <h4>Add phone</h4>
        {pairing && seconds > 0 ? <>
          <p>Scan with the SymphonAI Android app or your phone’s camera.</p>
          <img alt="Phone pairing QR code" src={'data:image/png;base64,' + pairing.png}
            style={{ width: 200, height: 200, padding: 24, background: 'white', imageRendering: 'pixelated' }}/>
          <p>Expires in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</p>
        </> : status.pairingId ? <p>A pairing code is active.</p> :
          <form onSubmit={event => { event.preventDefault(); void beginPairing() }}>
            <label>Phone name <input required maxLength={64} value={name} onChange={event => setName(event.target.value)}/></label>
            <button type="submit" disabled={saving}>Show QR code</button>
          </form>}
        {message && <p role="status">{message}</p>}
        <button type="button" onClick={closePairing}>Cancel</button>
      </dialog>}
    </section>}
  </>
}

function SavedInput({ type, label, value, placeholder, disabled, pattern, commit }: {
  type: 'number' | 'text'; label: string; value: string; placeholder?: string; disabled: boolean
  pattern?: string; commit(value: string): Promise<boolean>
}) {
  const [draft, setDraft] = useState<string>()
  return <input type={type} min={0} step="any" maxLength={127} pattern={pattern}
    aria-label={label} placeholder={placeholder} disabled={disabled} value={draft ?? value}
    onChange={event => setDraft(event.currentTarget.value)}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
    onBlur={event => {
      const next = event.currentTarget.value.trim()
      if (next === value) { setDraft(undefined); return }
      if (!event.currentTarget.reportValidity()) { setDraft(undefined); return }
      void commit(next).then(() => setDraft(undefined))
    }}/>
}

const priceLabels = { inputTokens: 'Input', outputTokens: 'Output', cacheReadTokens: 'Cache read', cacheWriteTokens: 'Cache write' }
function priceSourceLabel(source: DisplayPriceSource) {
  if (!source.as_of) return source.kind
  const today = new Date().toISOString().slice(0, 10)
  const day = source.kind === 'OpenRouter' && source.as_of === today ? 'today'
    : new Date(source.as_of + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
  return `${source.kind} · ${day}`
}

function SymphonAISettings({ form }: { form: RolesForm }) {
  const state = useSyncExternalStore(listener => form.subscribe(listener), () => form.getSnapshot(), () => form.getSnapshot())
  const writing = useRef(false)
  const [saving, setSaving] = useState<string>()
  const [feedback, setFeedback] = useState<{ control: string; text: string; failed?: boolean }>()
  const [directory, setDirectory] = useState<{ models: CatalogModel[]; partial: boolean }>()
  const [priceRows, setPriceRows] = useState<PriceTableRow[]>()
  const [priceError, setPriceError] = useState(false)
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [harnessVersion, setHarnessVersion] = useState<string>()
  useEffect(() => {
    if (!window.symphonaiShell) return
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch(new URL('symphonai/harness-version', document.baseURI), { cache: 'no-store', signal: controller.signal })
        if (!response.ok) return
        const value = await response.json() as { pinned?: unknown }
        if (!controller.signal.aborted && typeof value.pinned === 'string') setHarnessVersion(value.pinned)
      } catch { /* The local version is optional. */ }
    })()
    return () => controller.abort()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const response = await fetch(new URL('symphonai/models', document.baseURI), { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
        if (!response.ok) throw new Error('Models unavailable')
        const value = await response.json() as { models: CatalogModel[]; partial: boolean }
        if (!Array.isArray(value.models)) throw new Error('Invalid models')
        if (!controller.signal.aborted) { setDirectory(value); setCatalogFailed(false) }
      } catch { if (!controller.signal.aborted) setCatalogFailed(true) }
      finally { if (!controller.signal.aborted) timer = setTimeout(() => { void load() }, 3000) }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [])
  const settings = { roles: state.value?.roles ?? roleDefaults(), prices: state.value?.prices ?? { overrides: [] }, billing: state.value?.billing ?? { apiKeyId: '' } }
  const values = settings.roles
  const catalog = new Map(directory?.models.map(model => [modelKey(model), model]))
  const roleRoutes = JSON.stringify(roles.flatMap(role => values[role].model || []))
  const priceRevision = JSON.stringify(settings.prices.overrides)
  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      try {
        const response = await fetch(new URL('symphonai/prices', document.baseURI), { cache: 'no-store', signal: controller.signal })
        if (!response.ok) throw new Error()
        const rows = await response.json() as PriceTableRow[]
        if (!controller.signal.aborted) { setPriceRows(rows); setPriceError(false) }
      } catch { if (!controller.signal.aborted) setPriceError(true) }
    }
    void load()
    const timer = setInterval(() => { void load() }, 60_000)
    return () => { clearInterval(timer); controller.abort() }
  }, [roleRoutes, priceRevision])
  useEffect(() => {
    if (!feedback || feedback.failed) return
    const timer = setTimeout(() => setFeedback(undefined), 2200)
    return () => clearTimeout(timer)
  }, [feedback])
  const save = async (control: string, op: Parameters<RolesForm['mutate']>[0][number]) => {
    if (writing.current) return false
    const current = form.getSnapshot()
    if (current.status !== 'ready' || !current.writable || current.revision !== state.revision) {
      setFeedback({ control, text: 'Settings changed or are read-only. Try again.', failed: true })
      return false
    }
    writing.current = true
    setSaving(control)
    setFeedback(undefined)
    try {
      if (await form.mutate([op], state.revision)) {
        setFeedback({ control, text: 'Saved' })
        return true
      }
      setFeedback({ control, text: 'Could not save. The previous value was restored.', failed: true })
      return false
    } catch {
      setFeedback({ control, text: 'Could not save. The previous value was restored.', failed: true })
      return false
    } finally {
      writing.current = false
      setSaving(undefined)
    }
  }
  const result = (control: string): ReactNode => feedback?.control === control
    ? <small role={feedback.failed ? 'alert' : 'status'}>{feedback.text}</small> : null
  const disabled = !!saving || state.status !== 'ready' || !state.writable
  return <div className="symphonai-settings" aria-label="SymphonAI settings">
    <style>{settingsTableStyles}</style>
    <header className="settings-heading"><h2>SymphonAI</h2>
      {harnessVersion && <small className="settings-muted">Harness {harnessVersion}</small>}
    </header>
    <ComputerSettings/>
    <AwakeSetting/>
    <PhoneAccess/>
    {state.status !== 'ready' ? <p role="status">{state.status === 'loading' ? 'Loading settings…' : 'Settings are unavailable.'}</p> : null}
    <section aria-labelledby="symphonai-settings-roles">
      <h3 id="symphonai-settings-roles">Roles</h3>
      <table className="settings-table"><thead><tr><th className="settings-role-column" scope="col">Role</th><th scope="col">Model</th><th className="settings-limit-column" scope="col">Limit</th></tr></thead>
        <tbody>{roles.map(role => {
          const label = role[0].toUpperCase() + role.slice(1)
          const current = values[role].model
          const key = current === '' ? '' : modelKey(current)
          const selectedModel = catalog.get(key)
          const missing = current !== '' && !selectedModel
          const modelLabel = current === '' ? 'Same as Orchestration' :
            selectedModel ? `${selectedModel.providerName} · ${selectedModel.name}` : `${current.model} (unavailable)`
          const modelControl = role + '-model'
          const limitControl = role + '-limit'
          return <tr key={role}><th scope="row">{label}</th>
            <td><div className="settings-cell"><select className="settings-model-picker" title={modelLabel} aria-label={label + ' model'} disabled={disabled} value={key} onChange={event => {
              const selected = catalog.get(event.target.value)
              void save(modelControl, { op: 'set', path: ['roles', role, 'model'],
                value: selected ? { provider: selected.provider, model: selected.model } : '' })
            }}>
              <option value="">Same as Orchestration</option>
              {missing && <option value={key} disabled>{current.model} (unavailable)</option>}
              {(catalogFailed ? [] : directory?.models ?? []).map(model =>
                <option key={modelKey(model)} value={modelKey(model)}>{model.providerName} · {model.name}</option>)}
            </select>{result(modelControl)}</div></td>
            <td><div className="settings-cell"><select aria-label={label + ' limit'} disabled={disabled} value={values[role].limit}
              onChange={event => { void save(limitControl, { op: 'set', path: ['roles', role, 'limit'], value: Number(event.target.value) }) }}>
              {[1, 2, 3].map(limit => <option key={limit} value={limit}>{limit}</option>)}
            </select>{result(limitControl)}</div></td>
          </tr>
        })}</tbody>
      </table>
      {(catalogFailed || directory?.partial) && <p role="status">Some models could not be loaded. Unavailable choices fall back to Orchestration.</p>}
    </section>
    <section aria-labelledby="symphonai-settings-prices">
      <h3 id="symphonai-settings-prices" title="USD per million tokens">Prices</h3>
      {priceError && <p role="alert">Prices are unavailable.</p>}
      {!priceRows && !priceError && <p role="status">Loading prices…</p>}
      {priceRows?.length === 0 && <p>No models in Roles or recorded usage.</p>}
      {!!priceRows?.length && <table role="table" className="settings-table settings-price-table settings-adaptive-table">
        <colgroup><col/><col span={4}/><col/></colgroup>
        <thead><tr><th scope="col">Model</th>{tokenFields.map(field => <th key={field} scope="col">{priceLabels[field]}</th>)}<th scope="col">Source</th></tr></thead>
        <tbody>{priceRows.map(row => {
          const key = modelKey(row)
          const model = catalog.get(key)
          const override = settings.prices.overrides.find(value => modelKey(value) === key)?.prices ?? {}
          const sources = new Map<string, DisplayPriceSource>()
          for (const source of Object.values(row.sources)) {
            sources.set(source.kind + (source.as_of ?? ''), source)
          }
          return <tr key={key}>
            <th scope="row" title={row.tier}><span className="settings-line" title={model?.name ?? row.model}>{model?.name ?? row.model}</span><small className="settings-muted settings-line">{model?.providerName ?? row.provider}</small></th>
            {tokenFields.map(field => {
              const control = key + field
              return <td key={field} data-label={priceLabels[field]}><SavedInput type="number" label={`${row.model} ${priceLabels[field]}`}
                disabled={disabled} value={override[field]?.toString() ?? ''}
                placeholder={row.sources[field]?.kind === 'override' ? undefined : row.prices[field]?.toString()}
                commit={value => {
                  const prices = { ...override }
                  if (value === '') delete prices[field]
                  else prices[field] = Number(value)
                  const overrides = settings.prices.overrides.filter(value => modelKey(value) !== key)
                  if (Object.keys(prices).length) overrides.push({ provider: row.provider, model: row.model, prices })
                  return save(control, { op: 'set', path: ['prices', 'overrides'], value: overrides })
                }}/>{result(control)}</td>
            })}
            <td className="settings-source-cell">{sources.size ? [...sources.values()].map(source => {
              const text = priceSourceLabel(source)
              return <div key={text} className="settings-line" title={text}>{source.source ? <a href={source.source} target="_blank" rel="noreferrer">{text}</a> : text}</div>
            }) : row.page ? <a href={row.page} target="_blank" rel="noreferrer">Price unknown</a> : 'Price unknown'}</td>
          </tr>
        })}</tbody>
      </table>}
    </section>
    <ProvidersSettings/>
  </div>
}

export function registerSettings(ctx: Context): void {
  const id = 'symphonai'
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id, label: 'SymphonAI', order: 30,
    inject: () => ({ form: ctx.configForms.get<Settings>('symphonai-board') }),
  }, SymphonAISettings))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id,
  }, SymphonAIMark))
}
