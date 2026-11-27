import { hubSettings, useHubSettings } from './hub-settings.js'
import { registerRemoteSettings, remoteSettings } from './shared-settings.js'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import { Phones } from './phones.js'
import { SettingsActions, SettingsMenuItem, SettingsSelect, SettingsWarning as InlineWarning, settingsTableStyles } from './settings-controls.js'
import { SymphonAIMark } from './brand.js'
import { computerBridge, useComputerSnapshot } from './computers.js'
import { AwakeSetting } from './awake.js'
import { providerKeys, type ProviderKeys } from './provider-keys.js'
import { ProvidersSettings } from './providers.js'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { roles, roleDefaults, modelKey, type ModelChoice, type RoleSettings } from '../roles.js'

type Settings = { roles: RoleSettings }
type CatalogModel = ModelChoice
type RolesForm = ConfigForm<Settings>
function ComputerSettings() {
  const bridge = computerBridge()
  const snapshot = useComputerSnapshot(bridge)
  const [editing, setEditing] = useState<{ id: string; label: string }>()
  const [failure, setFailure] = useState<{ id?: string; text: string }>()
  if (!bridge || !snapshot) return null
  const run = (operation: Promise<unknown>, id?: string) => {
    setFailure(undefined)
    void operation.catch(() => setFailure({ id, text: 'Could not change the computer settings.' }))
  }
  return <section aria-labelledby="symphonai-settings-computers">
    <header className="settings-heading">
      <h3 id="symphonai-settings-computers">Devices<InlineWarning message={failure && !failure.id ? failure.text : undefined}/></h3>
      <Button size="sm" variant="outline" type="button" title="Add computer" aria-label="Add computer" onClick={() => run(bridge.add())}>+</Button>
    </header>
    <div className="settings-table-frame"><table className="settings-table"><thead><tr><th scope="col">Device</th><th className="settings-date-column" scope="col">Added</th><th className="settings-action-column" aria-label="Actions"/></tr></thead>
      <tbody>{snapshot.computers.map(computer => <tr key={computer.id}>
        <td>{editing?.id === computer.id ? <form onSubmit={event => {
          event.preventDefault()
          run(bridge.rename(editing.id, editing.label).then(() => setEditing(undefined)), editing.id)
        }} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setEditing(undefined) } }}>
          <label>Computer name <Input autoFocus required maxLength={80} value={editing.label}
            onChange={event => setEditing({ id: computer.id, label: event.currentTarget.value })}/></label>
          <Button size="sm" type="submit">Rename</Button>{' '}
          <Button size="sm" type="button" onClick={() => setEditing(undefined)}>Cancel</Button>
        </form> : <>
          <span className="settings-dot" role="img" data-state={computer.state} aria-label={computer.state} title={computer.state}/>
          {computer.label}<InlineWarning message={computer.settingsError}/> {snapshot.defaultId === computer.id && <small className="settings-muted">Default</small>}
        </>}<InlineWarning message={failure?.id === computer.id ? failure.text : undefined}/></td>
        <td>{computer.addedAt ? new Date(computer.addedAt).toLocaleDateString() : '–'}</td>
        <td>{(computer.remote || snapshot.defaultId !== computer.id) && <SettingsActions label={`Actions for ${computer.label}`}>
          {computer.remote && <SettingsMenuItem onClick={() => setEditing({ id: computer.id, label: computer.label })}>Rename</SettingsMenuItem>}
          {snapshot.defaultId !== computer.id && <SettingsMenuItem onClick={() => run(bridge.makeDefault(computer.id), computer.id)}>Make default</SettingsMenuItem>}
          {computer.remote && <SettingsMenuItem onClick={() => run(bridge.remove(computer.id), computer.id)}>Remove</SettingsMenuItem>}
        </SettingsActions>}</td>
      </tr>)}</tbody>
    </table></div>
  </section>
}

function SymphonAISettings({ form }: { form: RolesForm }) {
  const hub = useHubSettings()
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
  return <div className="symphonai-settings" aria-label="SymphonAI settings">
    <style>{settingsTableStyles}</style>
    <header className="settings-heading"><h2>SymphonAI<InlineWarning message={hub.unavailable ? 'Home is offline' : undefined}/></h2>
      {harnessVersion && <span>Harness {harnessVersion}</span>}
    </header>
    {<ComputerSettings/>}<RolesSettings form={form}/>{hub.remote && <Phones/>}{remoteSettings() && <AwakeSetting/>}
  </div>
}

function RolesSettings({ form }: { form: RolesForm }) {
  const hub = useHubSettings()
  const bridged = !!computerBridge()
  const [hubRoles, setHubRoles] = useState<RoleSettings>()
  const state = useSyncExternalStore(listener => form.subscribe(listener), () => form.getSnapshot(), () => form.getSnapshot())
  const writing = useRef(false)
  const [saving, setSaving] = useState<string>()
  const [feedback, setFeedback] = useState<{ control: string; text: string; failed?: boolean }>()
  const [directory, setDirectory] = useState<{ models: CatalogModel[]; partial: boolean }>()
  const [catalogFailed, setCatalogFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const [value, settings] = await Promise.all([
          hubSettings<{ models: CatalogModel[]; partial: boolean }>('/symphonai/models', undefined, controller.signal),
          bridged ? hubSettings<{ 'symphonai-board'?: Settings }>('/symphonai/shared-settings', undefined, controller.signal) : undefined,
        ])
        if (!controller.signal.aborted && settings) setHubRoles(settings['symphonai-board']?.roles ?? roleDefaults())
        if (!Array.isArray(value.models)) throw new Error('Invalid models')
        if (!controller.signal.aborted) { setDirectory(value); setCatalogFailed(false) }
      } catch { if (!controller.signal.aborted) setCatalogFailed(true) }
      finally { if (!controller.signal.aborted) timer = setTimeout(() => { void load() }, 3000) }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [hub.id, hub.unavailable, bridged])
  const values = hubRoles ?? state.value?.roles ?? roleDefaults()
  const catalog = new Map(directory?.models.map(model => [modelKey(model), model]))
  useEffect(() => {
    if (!feedback || feedback.failed) return
    const timer = setTimeout(() => setFeedback(undefined), 2200)
    return () => clearTimeout(timer)
  }, [feedback])
  const save = async (control: string, op: Parameters<RolesForm['mutate']>[0][number]) => {
    if (writing.current || hub.unavailable) return false
    const current = form.getSnapshot()
    if (!bridged && (current.status !== 'ready' || !current.writable || current.revision !== state.revision)) {
      setFeedback({ control, text: 'Settings changed or are read-only. Try again.', failed: true })
      return false
    }
    writing.current = true
    setSaving(control)
    setFeedback(undefined)
    try {
      if (bridged) {
        const [, role, field] = op.path
        if (!roles.some(item => item === role) || (field !== 'model' && field !== 'limit') || op.op !== 'set') return false
        const updated = { ...values, [role]: { ...values[role as keyof RoleSettings], [field]: op.value } }
        await hubSettings('/symphonai/shared-settings?mode=roles', { 'symphonai-board': { roles: updated } })
        setHubRoles(updated)
        setFeedback({ control, text: 'Saved' })
        return true
      }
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
    ? feedback.failed ? <InlineWarning message={feedback.text}/> : <span role="status">Saved</span> : null
  const disabled = hub.unavailable || !!saving || (bridged ? !hubRoles : state.status !== 'ready' || !state.writable)
  const reason = hub.unavailable ? (hub.remote && !remoteSettings() ? 'Managed by Home · Home is offline' : 'Home is offline') : hub.remote && !remoteSettings() ? 'Managed by Home' : undefined
      return <section aria-labelledby="symphonai-settings-roles">
        <header className="settings-heading"><h3 id="symphonai-settings-roles">Roles{state.status === 'loading' && <span role="status"> · Loading…</span>}
          <InlineWarning message={state.status !== 'ready' && state.status !== 'loading' ? 'Settings are unavailable.'
            : catalogFailed || directory?.partial ? 'Some models could not be loaded. Unavailable choices fall back to Orchestration.' : undefined}/>
        </h3></header>
        <div className="settings-table-frame"><table className="settings-table"><thead><tr><th className="settings-role-column" scope="col">Role</th><th scope="col">Model</th><th className="settings-limit-column" scope="col">Limit</th></tr></thead>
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
              <td><div className="settings-cell"><SettingsSelect label={label + ' model'} disabled={disabled} value={key}
                reason={reason}
                items={[
                  { id: '', label: 'Same as Orchestration' },
                  ...(missing ? [{ id: key, label: modelLabel, disabled: true }] : []),
                  ...(catalogFailed ? [] : directory?.models ?? []).map(model =>
                    ({ id: modelKey(model), label: `${model.providerName} · ${model.name}` })),
                ]} onSelect={id => {
                  const selected = catalog.get(id)
                  void save(modelControl, { op: 'set', path: ['roles', role, 'model'],
                    value: selected ? { provider: selected.provider, model: selected.model } : '' })
                }}/>{result(modelControl)}</div></td>
              <td><div className="settings-cell"><SettingsSelect label={label + ' limit'} disabled={disabled} value={String(values[role].limit)}
                reason={reason} items={['1', '2', '3'].map(id => ({ id, label: id }))}
                onSelect={id => { void save(limitControl, { op: 'set', path: ['roles', role, 'limit'], value: Number(id) }) }}/>
                {result(limitControl)}</div></td>
            </tr>
          })}</tbody>
        </table></div>
      </section>
}

export function registerSettings(ctx: Context): void {
  registerRemoteSettings(ctx)
  const id = 'symphonai'
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id, label: 'SymphonAI', order: 30,
    inject: () => ({ form: ctx.configForms.get<Settings>('symphonai-board') }),
  }, SymphonAISettings))
  ctx.inject(['remote', 'remote.credentials', 'remote.llm', 'remote.settings'], scope => {
    scope.slots.inject('settings.section', () => scope.slots.register({
      name: 'settings.section', id: 'symphonai-providers', label: 'Providers', order: 31,
      inject: () => ({
        keys: providerKeys(scope, scope.configForms.describe()),
      }),
    }, ({ keys }: { keys: ProviderKeys }) => <div className="symphonai-settings" aria-label="Providers settings"><style>{settingsTableStyles}</style><ProvidersSettings keys={keys}/></div>))
  })
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id,
  }, SymphonAIMark))
}
