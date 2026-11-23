import { AwakeSetting } from './awake.js'
import { AdminKeyField, billingChanged } from './billing.js'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { builtInPrice, builtInPrices } from '../prices.js'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { tokenFields, type PriceOverride, type Prices } from '../usage.js'
import { roles, roleDefaults, modelKey, type ModelChoice, type RoleSettings } from '../roles.js'

type Settings = { roles: RoleSettings; prices: { overrides: PriceOverride[] }; billing: { apiKeyId: string } }
type CatalogModel = ModelChoice & { prices?: Prices }
type RolesForm = ConfigForm<Settings>
type Computers = { hosts: { id: string; label: string }[]; defaultId: string; selected: string }

function ComputerSettings() {
  const [computers, setComputers] = useState<Computers>()
  useEffect(() => {
    const bridge = window.symphonaiShell as { computers?: () => Promise<Computers> } | undefined
    let mounted = true
    void bridge?.computers?.().then(value => { if (mounted) setComputers(value) }, () => {})
    return () => { mounted = false }
  }, [])
  if (!computers) return null
  return <section aria-labelledby="symphonai-settings-computers">
    <h3 id="symphonai-settings-computers">Computers</h3>
    <ul>{[{ id: 'local', label: 'This Mac' }, ...computers.hosts].map(computer => <li key={computer.id}>
      {computer.label}{computers.defaultId === computer.id ? ' · Default' : ''}{computers.selected === computer.id ? ' · Connected' : ''}
    </li>)}</ul>
    <p>Use the Computer menu to add a host or change the default.</p>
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
    <AwakeSetting/>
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
