import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { roles, roleDefaults, modelKey, type ModelChoice, type RoleSettings } from '../roles.js'

export type RolesForm = ConfigForm<{ roles: RoleSettings }>
export function RoleSettingsView({ form }: { form: RolesForm }) {
  const state = useSyncExternalStore(listener => form.subscribe(listener), () => form.getSnapshot(), () => form.getSnapshot())
  const [draft, setDraft] = useState<{ roles: RoleSettings; revision: number | undefined }>()
  const [directory, setDirectory] = useState<{ models: ModelChoice[]; partial: boolean }>()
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
        const value = await response.json() as { models: ModelChoice[]; partial: boolean }
        if (!Array.isArray(value.models)) throw new Error('Invalid models')
        if (!controller.signal.aborted) { setDirectory(value); setCatalogFailed(false) }
      } catch { if (!controller.signal.aborted) setCatalogFailed(true) }
      finally { if (!controller.signal.aborted) timer = setTimeout(() => { void load() }, 3000) }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [])
  const values = draft?.roles ?? state.value?.roles ?? roleDefaults()
  const conflict = draft !== undefined && draft.revision !== state.revision
  const edit = (role: typeof roles[number], patch: Partial<RoleSettings[typeof role]>) => {
    setDraft({ roles: { ...values, [role]: { ...values[role], ...patch } }, revision: draft?.revision ?? state.revision })
    setMessage('')
  }
  const save = async () => {
    if (!draft || conflict) return
    setSaving(true); setMessage('')
    try {
      if (await form.mutate([{ op: 'set', path: ['roles'], value: draft.roles }], draft.revision)) { setDraft(undefined); setMessage('Saved. New agents use these choices.') }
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
    {catalogFailed || directory?.partial ? <p role="status">Some models could not be loaded. Unavailable choices fall back to the Leader.</p> : null}
    {conflict ? <p role="status">Settings changed elsewhere. Reload before saving.</p> : null}
    <button type="button" disabled={!draft || conflict || saving || !state.writable} onClick={() => { void save() }}>Save settings</button>{' '}
    <button type="button" disabled={!draft || saving} onClick={() => { setDraft(undefined); setMessage('') }}>Reload values</button>
    {message ? <p role="status">{message}</p> : null}
    <p>Model changes apply to new agents. Existing agents keep their model.</p>
  </section>
}
