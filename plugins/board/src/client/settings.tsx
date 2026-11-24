import { computerBridge, useComputerSnapshot } from './computers.js'
import { AwakeSetting } from './awake.js'
import { AdminKeyField, billingChanged } from './billing.js'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { builtInPrice, builtInPrices } from '../prices.js'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { tokenFields, type PriceOverride, type Prices } from '../usage.js'
import { roles, roleDefaults, modelKey, type ModelChoice, type RoleSettings } from '../roles.js'

type Settings = { roles: RoleSettings; prices: { overrides: PriceOverride[] }; billing: { apiKeyId: string } }
type CatalogModel = ModelChoice & { prices?: Prices }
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
    <h3 id="symphonai-settings-computers">Computers</h3>
    <button type="button" onClick={() => run(bridge.add())}>Add computer…</button>
    <ul>{snapshot.computers.map(computer => <li key={computer.id}>
      {editing?.id === computer.id ? <form onSubmit={event => {
        event.preventDefault()
        const { id, label } = editing
        run(bridge.rename(id, label).then(() => setEditing(undefined)))
      }}>
        <label>Computer name <input required maxLength={80} value={editing.label}
          onChange={event => setEditing({ id: computer.id, label: event.currentTarget.value })}/></label>
        <button type="submit">Save name</button>{' '}
        <button type="button" onClick={() => setEditing(undefined)}>Cancel</button>
      </form> : <>
        {computer.label}{snapshot.defaultId === computer.id ? ' · Default' : ''} · {computer.state}{' '}
        {computer.remote && <>
          <button type="button" onClick={() => setEditing({ id: computer.id, label: computer.label })}>Rename</button>{' '}
          <button type="button" onClick={() => run(bridge.remove(computer.id))}>Remove</button>{' '}
        </>}
        {snapshot.defaultId !== computer.id &&
          <button type="button" onClick={() => run(bridge.makeDefault(computer.id))}>Make default</button>}
      </>}
    </li>)}</ul>
    {message && <p role="status">{message}</p>}
  </section>
}
type KeyPlan = { added: string[]; replace: string[] }
type KeyCopyResult = { added: string[]; replaced: string[]; skipped: string[]; canceled?: boolean }

function CopyApiKeys() {
  const bridge = window.symphonaiShell as {
    computer?: { remote: boolean }
    phone?(action: 'keys-plan' | 'keys-copy', data?: 'new' | 'replace'): Promise<unknown>
  } | undefined
  const [plan, setPlan] = useState<KeyPlan>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  if (!bridge?.computer?.remote || !bridge.phone) return null
  const request = bridge.phone
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setMessage('')
    try { await action() }
    catch (error) {
      const text = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : 'Could not copy API keys.'
      setMessage(text)
      setPlan(undefined)
    } finally { setBusy(false) }
  }
  const copy = (mode: 'new' | 'replace') => run(async () => {
    const result = await request('keys-copy', mode) as KeyCopyResult
    if (result.canceled) return
    setPlan(undefined)
    const changes = [
      result.added.length ? 'Added ' + result.added.join(', ') + '.' : '',
      result.replaced.length ? 'Replaced ' + result.replaced.join(', ') + '.' : '',
      result.skipped.length ? 'Kept Ubuntu’s existing ' + result.skipped.join(', ') + '.' : '',
    ].filter(Boolean)
    setMessage(changes.join(' ') || 'No API keys were copied.')
  })
  return <section aria-label="Copy API keys">
    <button type="button" disabled={busy} onClick={() => { void run(async () => {
      setPlan(await request('keys-plan') as KeyPlan)
    }) }}>Copy API keys from this Mac</button>
    {plan && <div>
      {plan.added.length > 0 && <p>Add <code>{plan.added.join(', ')}</code></p>}
      {plan.replace.length > 0 && <p>Already on Ubuntu <code>{plan.replace.join(', ')}</code></p>}
      {!plan.added.length && !plan.replace.length && <p>No API keys are saved on this Mac.</p>}
      {plan.added.length > 0 && <button type="button" disabled={busy} onClick={() => { void copy('new') }}>Copy new keys</button>}
      {plan.replace.length > 0 && <button type="button" disabled={busy} onClick={() => { void copy('replace') }}>Copy and replace existing keys</button>}
      <button type="button" disabled={busy} onClick={() => setPlan(undefined)}>Cancel</button>
    </div>}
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
  devices: { id: string; name: string; expires: string }[]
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
  const [domain, setDomain] = useState('')
  const [port, setPort] = useState('8443')
  const [update, setUpdate] = useState(true)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [outside, setOutside] = useState('')
  const [pairing, setPairing] = useState<{ id: string; expires: number; openedAt: number; png: string }>()
  const [seconds, setSeconds] = useState(0)
  const token = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!bridge?.computer?.remote || !bridge.phone) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    let first = true
    const load = async () => {
      try {
        const requestedAt = Date.now()
        const next = await phoneFetch<PhoneStatus>()
        if (active) {
          setStatus(next)
          setPairing(current => current && requestedAt >= current.openedAt && next.pairingId !== current.id ? undefined : current)
          if (first) {
            first = false
            setDomain(next.domain ?? '')
            setPort(String(next.externalPort ?? 8443))
            setUpdate(next.update !== false)
          }
        }
      } catch { /* Refresh after the SSH connection returns. */ }
      if (active) timer = setTimeout(() => { void load() }, 3000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [bridge])
  useEffect(() => {
    if (!pairing) return
    const updateCountdown = () => setSeconds(Math.max(0, Math.ceil((pairing.expires - Date.now()) / 1000)))
    updateCountdown()
    const timer = window.setInterval(updateCountdown, 250)
    return () => window.clearInterval(timer)
  }, [pairing])
  if (!status || !bridge?.phone) return null
  const phone = bridge.phone
  const publicAddress = `https://${status.domain}:${status.externalPort}/`
  const run = async (operation: () => Promise<void>) => {
    setSaving(true)
    setMessage('')
    try { await operation() }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Phone access is unavailable.') }
    finally { setSaving(false) }
  }
  const submitSetup = () => run(async () => {
    const duckDnsToken = token.current?.value ?? ''
    if (token.current) token.current.value = ''
    const result = await phoneFetch<{ restart?: boolean }>({ action: 'setup', domain: domain.trim().toLowerCase(), externalPort: Number(port), update, token: duckDnsToken })
    if (result.restart) { setMessage('Reconnecting to Ubuntu…'); window.setTimeout(() => { void phone('reconnect').catch(() => {}) }, 1500) }
    else setStatus(await phoneFetch<PhoneStatus>())
  })
  return <section aria-label="Phone access">
    <h3>Phone access</h3>
    <form onSubmit={event => { event.preventDefault(); void submitSetup() }}>
      <label>DuckDNS name <input required placeholder="name.duckdns.org" value={domain} onChange={event => setDomain(event.target.value)}/></label>
      <label>DuckDNS token <input ref={token} type="password" required={!status.enabled} autoComplete="off"/></label>
      <label>External port <input required type="number" min="1024" max="65535" value={port} onChange={event => setPort(event.target.value)}/></label>
      <label><input type="checkbox" checked={update} onChange={event => setUpdate(event.target.checked)}/> Keep DuckDNS updated</label>
      <button type="submit" disabled={saving}>{status.enabled ? 'Save phone access' : 'Turn on phone access'}</button>
    </form>
    <p>Forward router port {port} to {status.lan ?? 'the Ubuntu LAN address'} on port {port}.</p>
    {status.enabled && <>
      {status.certificate && <p>Certificate · {status.certificate}</p>}
      <p>Public address <code>{publicAddress}</code></p>
      <button type="button" disabled={saving} onClick={() => { void run(async () => {
        const reachable = await phone('check', publicAddress)
        setOutside(reachable ? 'The public address answered from this Mac.' : 'The public address could not be reached from this Mac.')
      }) }}>Check public address</button>
      {outside && <p role="status">{outside}</p>}
      <h4>Devices</h4>
      <ul>{status.devices.map(device => <li key={device.id}>{device.name} · Expires {new Date(device.expires).toLocaleDateString()}{' '}
        <button type="button" disabled={saving} onClick={() => { void run(async () => {
          await phoneFetch({ action: 'remove', id: device.id })
          setStatus(await phoneFetch<PhoneStatus>())
        }) }}>Remove device</button></li>)}</ul>
      <form onSubmit={event => { event.preventDefault(); void run(async () => {
        const next = await phoneFetch<{ id: string; code: string; expires: number; address: string }>({ action: 'add', name })
        try {
          const png = await phone('pairing-qr', next.address + ' ' + next.code)
          if (typeof png !== 'string') throw new Error('Could not draw the pairing code.')
          setSeconds(Math.max(0, Math.ceil((next.expires - Date.now()) / 1000)))
          setPairing({ id: next.id, expires: next.expires, openedAt: Date.now(), png })
          setName('')
        } catch (error) {
          await phoneFetch({ action: 'cancel', id: next.id })
          throw error
        }
      }) }}>
        <label>Device name <input required maxLength={64} value={name} onChange={event => setName(event.target.value)}/></label>
        <button type="submit" disabled={saving || !!pairing || !!status.pairingId}>Add device</button>
      </form>
      {(pairing || status.pairingId) && <div>
        {pairing && seconds > 0 && <>
          <p>Scan with the SymphonAI Android app or your phone’s camera.</p>
          <img alt="Phone pairing QR code" src={'data:image/png;base64,' + pairing.png}
            style={{ width: 224, height: 224, padding: 32, background: 'white', imageRendering: 'pixelated' }}/>
          <p>Expires in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</p>
        </>}
        <button type="button" disabled={saving} onClick={() => { void run(async () => {
          await phoneFetch({ action: 'cancel', id: pairing?.id ?? status.pairingId })
          setPairing(undefined)
          setStatus(await phoneFetch<PhoneStatus>())
        }) }}>Cancel pairing</button>
      </div>}
      <button type="button" disabled={saving} onClick={() => { void run(async () => {
        await phoneFetch({ action: 'disable' })
        setPairing(undefined)
        setMessage('Reconnecting to Ubuntu…')
        window.setTimeout(() => { void phone('reconnect').catch(() => {}) }, 1500)
      }) }}>Turn off phone access</button>
    </>}
    {message && <p role="status">{message}</p>}
  </section>
}

const priceLabels = { inputTokens: 'Input', outputTokens: 'Output', cacheReadTokens: 'Cache read', cacheWriteTokens: 'Cache write' }
function SymphonAISettings({ form }: { form: RolesForm }) {
  const state = useSyncExternalStore(listener => form.subscribe(listener), () => form.getSnapshot(), () => form.getSnapshot())
  const [draft, setDraft] = useState<{ values: Settings; revision: number | undefined }>()
  const [directory, setDirectory] = useState<{ models: CatalogModel[]; partial: boolean }>()
  const [priceChoice, setPriceChoice] = useState('')
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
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
  const settings = draft?.values ?? { roles: state.value?.roles ?? roleDefaults(), prices: state.value?.prices ?? { overrides: [] }, billing: state.value?.billing ?? { apiKeyId: '' } }
  const values = settings.roles
  const catalog = new Map(directory?.models.map(model => [modelKey(model), model]))
  const priceModels = new Map([
    ...roles.flatMap(role => values[role].model || []),
    ...settings.prices.overrides,
    ...(directory?.models ?? []),
    ...Object.entries(builtInPrices).flatMap(([provider, vendor]) => Object.keys(vendor.models).map(model => ({ provider, model }))),
  ].map(model => [modelKey(model), model]))
  const priceKey = priceModels.has(priceChoice) ? priceChoice : priceModels.keys().next().value
  const priceModel = priceKey === undefined ? undefined : priceModels.get(priceKey)
  const editPrices = (prices: Prices) => {
    if (!priceModel || !priceKey) return
    setPriceChoice(priceKey)
    const overrides = settings.prices.overrides.filter(row => modelKey(row) !== priceKey)
    if (Object.keys(prices).length) overrides.push({ provider: priceModel.provider, model: priceModel.model, prices })
    setDraft({ values: { ...settings, prices: { overrides } }, revision: draft?.revision ?? state.revision })
    setMessage('')
  }
  const invalidKeyId = !/^(?:apikey_[A-Za-z0-9_-]{1,120})?$/.test(settings.billing.apiKeyId)
  const conflict = draft !== undefined && draft.revision !== state.revision
  const edit = (role: typeof roles[number], patch: Partial<RoleSettings[typeof role]>) => {
    setDraft({ values: { ...settings, roles: { ...values, [role]: { ...values[role], ...patch } } }, revision: draft?.revision ?? state.revision })
    setMessage('')
  }
  const save = async () => {
    if (!draft || conflict || invalidKeyId) return
    setSaving(true); setMessage('')
    try {
      if (await form.mutate([
        { op: 'set', path: ['roles'], value: draft.values.roles },
        { op: 'set', path: ['prices'], value: draft.values.prices },
        { op: 'set', path: ['billing'], value: draft.values.billing },
      ], draft.revision)) { setDraft(undefined); setMessage('Settings saved.'); billingChanged() }
      else setMessage('Settings were not saved. Reload the current values and try again.')
    } catch { setMessage('Settings could not be saved. Try again.') }
    finally { setSaving(false) }
  }
  const disabled = saving || state.status !== 'ready' || !state.writable
  const listedPrice = priceKey ? catalog.get(priceKey)?.prices : undefined
  const builtIn = priceModel ? builtInPrice(priceModel) : undefined
  const override = settings.prices.overrides.find(row => modelKey(row) === priceKey)?.prices ?? {}
  return <div className="symphonai-settings" aria-label="SymphonAI settings">
    <h2>SymphonAI</h2>
    {harnessVersion && <p>Harness {harnessVersion}</p>}
    <ComputerSettings/>
    <CopyApiKeys/>
    <AwakeSetting/>
    <PhoneAccess/>
    {state.status !== 'ready' ? <p role="status">{state.status === 'loading' ? 'Loading settings…' : 'Settings are unavailable.'}</p> : null}
    <section aria-labelledby="symphonai-settings-roles">
      <h3 id="symphonai-settings-roles">Roles</h3>
      {roles.map(role => {
        const current = values[role].model
        const key = current === '' ? '' : modelKey(current)
        const missing = current !== '' && directory !== undefined && !directory.models.some(model => modelKey(model) === key)
        return <fieldset key={role} disabled={disabled}>
          <legend>{role[0].toUpperCase() + role.slice(1)}</legend>
          <label>Model <select value={key} onChange={event => {
            const selected = directory?.models.find(model => modelKey(model) === event.target.value)
            edit(role, { model: selected ? { provider: selected.provider, model: selected.model } : '' })
          }}>
            <option value="">Same as Leader</option>
            {current !== '' && !directory?.models.some(model => modelKey(model) === key) ? <option value={key} disabled>{current.model} (unavailable)</option> : null}
            {(catalogFailed ? [] : directory?.models ?? []).map(model => <option key={modelKey(model)} value={modelKey(model)}>{model.providerName} · {model.name}</option>)}
          </select></label>
          <label>Limit <select value={values[role].limit} onChange={event => edit(role, { limit: Number(event.target.value) })}>{[1, 2, 3].map(limit => <option key={limit} value={limit}>{limit}</option>)}</select></label>
          {missing ? <p role="status">Saved model is unavailable. New agents use the Leader’s model.</p> : null}
        </fieldset>
      })}
      {catalogFailed || directory?.partial ? <p role="status">Some models could not be loaded. Unavailable choices fall back to the Leader.</p> : null}
      <p>Model changes apply to new agents. Existing agents keep their model.</p>
    </section>
    <section aria-labelledby="symphonai-settings-prices">
      <h3 id="symphonai-settings-prices">Prices</h3>
      <p>USD per million tokens. Overrides take precedence.</p>
      <label>Price model <select value={priceKey ?? ''} onChange={event => setPriceChoice(event.target.value)}>
        {[...priceModels].map(([key, route]) => {
          const model = catalog.get(key)
          return <option key={key} value={key}>{model?.providerName ?? route.provider} · {model?.name ?? route.model}</option>
        })}
      </select></label>
      {priceModel && <fieldset className="symphonai-price-fields" disabled={disabled} aria-label="Token price overrides">
        {tokenFields.map(field => {
          const listed = listedPrice?.[field]
          const builtInRate = builtIn?.prices[field]
          return <label key={field}>
            {priceLabels[field]}
            <input type="number" min="0" step="any" aria-label={priceLabels[field]}
              value={override[field] ?? ''} placeholder={(listed ?? builtInRate)?.toString()}
              onChange={event => {
                const prices = { ...override }
                if (event.target.value === '') delete prices[field]
                else if (event.target.validity.valid) prices[field] = event.target.valueAsNumber
                else return
                editPrices(prices)
              }}/>
            <small>{listed !== undefined ? 'Catalog' : builtInRate !== undefined && builtIn
              ? <a href={builtIn.source} target="_blank" rel="noreferrer">Built-in · {builtIn.as_of}</a> : 'Price unknown'}</small>
          </label>
        })}
      </fieldset>}
    </section>
    <section aria-labelledby="symphonai-settings-billing">
      <h3 id="symphonai-settings-billing">Billing</h3>
      <fieldset aria-label="Anthropic billing">
        <AdminKeyField/>
        <label>API key to track <input value={settings.billing.apiKeyId} maxLength={127}
          disabled={disabled}
          aria-invalid={invalidKeyId} placeholder="apikey_…"
          onChange={event => {
            setDraft({ values: { ...settings, billing: { apiKeyId: event.target.value.trim() } }, revision: draft?.revision ?? state.revision })
            setMessage('')
          }}/></label>
        {invalidKeyId && <p role="status">Enter an API key ID starting with apikey_.</p>}
        <p>Give Harness its own Anthropic API key so the bill shows only SymphonAI’s work.</p>
      </fieldset>
    </section>
    {conflict ? <p role="status">Settings changed elsewhere. Reload before saving.</p> : null}
    <button type="button" disabled={!draft || conflict || invalidKeyId || saving || !state.writable} onClick={() => { void save() }}>Save settings</button>{' '}
    <button type="button" disabled={!draft || saving} onClick={() => { setDraft(undefined); setMessage('') }}>Reload values</button>
    {message ? <p role="status">{message}</p> : null}
  </div>
}

function SettingsIcon({ size }: PropsRuntime<'settings.section.icon'>) {
  return <span aria-hidden="true" className="symphonai-settings-icon"
    style={{ display: 'inline-grid', placeItems: 'center', width: size, height: size, fontSize: size }}>♫</span>
}

export function registerSettings(ctx: Context): void {
  const id = 'symphonai'
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id, label: 'SymphonAI', order: 30,
    inject: () => ({ form: ctx.configForms.get<Settings>('symphonai-board') }),
  }, SymphonAISettings))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id,
  }, SettingsIcon))
}
