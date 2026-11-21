import { AdminKeyField, billingChanged } from './billing.js'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { tokenFields, type PriceOverride, type Prices } from '../usage.js'
import { roles, roleDefaults, modelKey, type ModelChoice, type ModelRoute, type RoleSettings } from '../roles.js'

type Settings = { roles: RoleSettings; prices: { overrides: PriceOverride[] }; billing: { apiKeyId: string } }
type CatalogModel = ModelChoice & { prices?: Prices }
export type RolesForm = ConfigForm<Settings>
const priceLabels = { inputTokens: 'Input', outputTokens: 'Output', cacheReadTokens: 'Cache read', cacheWriteTokens: 'Cache write' }
export function RoleSettingsView({ form, usedModels = [] }: { form: RolesForm; usedModels?: ModelRoute[] }) {
  const state = useSyncExternalStore(listener => form.subscribe(listener), () => form.getSnapshot(), () => form.getSnapshot())
  const [draft, setDraft] = useState<{ values: Settings; revision: number | undefined }>()
  const [directory, setDirectory] = useState<{ models: CatalogModel[]; partial: boolean }>()
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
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
  const pricedModels = new Map([...usedModels, ...settings.prices.overrides, ...roles.flatMap(role => values[role].model || [])].map(model => [modelKey(model), model]))
  const editPrices = (model: { provider: string; model: string }, prices: Prices) => {
    const overrides = settings.prices.overrides.filter(row => modelKey(row) !== modelKey(model))
    if (Object.keys(prices).length) overrides.push({ provider: model.provider, model: model.model, prices })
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
  return <section className="symphonai-role-settings" aria-label="Agent settings">
    <h3>Settings</h3>
    {state.status !== 'ready' ? <p role="status">{state.status === 'loading' ? 'Loading settings…' : 'Settings are unavailable.'}</p> : null}
    {roles.map(role => {
      const current = values[role].model
      const key = current === '' ? '' : modelKey(current)
      const missing = current !== '' && directory !== undefined && !directory.models.some(model => modelKey(model) === key)
      return <fieldset key={role} disabled={saving || state.status !== 'ready' || !state.writable}>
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
    <h4>Prices</h4>
    <p>USD per million tokens. Catalog prices take precedence when available.</p>
    {pricedModels.size === 0 && <p>Prices can be entered for selected models and models used in this conversation.</p>}
    {[...pricedModels].map(([key, model]) => {
      const catalog = directory?.models.find(row => modelKey(row) === key)
      const override = settings.prices.overrides.find(row => modelKey(row) === key)?.prices ?? {}
      return <fieldset key={key} disabled={saving || state.status !== 'ready' || !state.writable}>
        <legend>{catalog?.providerName ?? model.provider} · {catalog?.name ?? model.model}</legend>
        {tokenFields.map(field => <label key={field}>{priceLabels[field]} <input type="number" min="0" step="any"
          value={override[field] ?? ''} placeholder={catalog?.prices?.[field]?.toString()}
          onChange={event => {
            const prices = { ...override }
            if (event.target.value === '') delete prices[field]
            else if (event.target.validity.valid) prices[field] = event.target.valueAsNumber
            else return
            editPrices(model, prices)
          }}/></label>)}
      </fieldset>
    })}
    <fieldset>
      <legend>Anthropic billing</legend>
      <AdminKeyField/>
      <label>API key to track <input value={settings.billing.apiKeyId} maxLength={127}
        disabled={saving || state.status !== 'ready' || !state.writable}
        aria-invalid={invalidKeyId} placeholder="apikey_…"
        onChange={event => {
          setDraft({ values: { ...settings, billing: { apiKeyId: event.target.value.trim() } }, revision: draft?.revision ?? state.revision })
          setMessage('')
        }}/></label>
      {invalidKeyId && <p role="status">Enter an API key ID starting with apikey_.</p>}
      <p>Give Harness its own Anthropic API key so the bill shows only SymphonAI’s work.</p>
    </fieldset>
    {catalogFailed || directory?.partial ? <p role="status">Some models could not be loaded. Unavailable choices fall back to the Leader.</p> : null}
    {conflict ? <p role="status">Settings changed elsewhere. Reload before saving.</p> : null}
    <button type="button" disabled={!draft || conflict || invalidKeyId || saving || !state.writable} onClick={() => { void save() }}>Save settings</button>{' '}
    <button type="button" disabled={!draft || saving} onClick={() => { setDraft(undefined); setMessage('') }}>Reload values</button>
    {message ? <p role="status">{message}</p> : null}
    <p>Model changes apply to new agents. Existing agents keep their model.</p>
  </section>
}
