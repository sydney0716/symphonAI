import { hubSettings, useHubSettings } from './hub-settings.js'
import { registerRemoteSettings, remoteSettings } from './shared-settings.js'
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { Phones } from './phones.js'
import { SettingsActions, SettingsMenuItem, SettingsSelect, SettingsWarning as InlineWarning } from './settings-controls.js'
import { SymphonAIMark } from './brand.js'
import { computerBridge, useComputerSnapshot } from './computers.js'
import { AwakeSetting } from './awake.js'
import { providerKeys, type ProviderKeys } from './provider-keys.js'
import { ProvidersSettings } from './providers.js'
import { LoadingStatus, Skeleton } from './skeleton.js'
import { UsageOverviewSettings } from './usage-overview.js'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { NotchActivity, NotchPreferences } from '../../../../apps/shell/src/computer-contract.js'
import type { Context } from '@deepseek-ai/cordis'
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
    <header className="symphonai-settings-heading">
      <h3 id="symphonai-settings-computers">Devices<InlineWarning message={failure && !failure.id ? failure.text : undefined}/></h3>
      <Button size="sm" variant="outline" type="button" title="Add computer" aria-label="Add computer" onClick={() => run(bridge.add())}>+</Button>
    </header>
    <div className="symphonai-settings-table-frame"><table className="symphonai-settings-table"><thead><tr><th scope="col">Device</th><th className="symphonai-settings-date-column" scope="col">Added</th><th className="symphonai-settings-action-column" aria-label="Actions"/></tr></thead>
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
          <span className="symphonai-settings-dot" role="img" data-state={computer.state} aria-label={computer.state} title={computer.state}/>
          {computer.label}<InlineWarning message={computer.settingsError}/> {snapshot.defaultId === computer.id && <small className="symphonai-settings-muted">Default</small>}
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

function NotchSettings() {
  const bridge = computerBridge()
  const [preferences, setPreferences] = useState<NotchPreferences>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => {
    if (!bridge?.notchPreferences) return
    let live = true
    void bridge.notchPreferences().then(value => { if (live) setPreferences(value) }, () => { if (live) setError(true) })
    return () => { live = false }
  }, [bridge])
  if (!bridge?.notchPreferences) return null
  const change = async (key: keyof NotchPreferences, value: boolean) => {
    setError(false)
    setSaving(true)
    try { setPreferences(await bridge.notchPreferences({ [key]: value })) }
    catch { setError(true) }
    finally { setSaving(false) }
  }
  return <section aria-label="Notch">
    <div className="symphonai-settings-heading"><span>Notch island<InlineWarning message={error ? 'Could not update notch settings.' : undefined}/></span>
      <Switch label="Notch island" checked={preferences?.enabled ?? true} disabled={!preferences || saving}
        onChange={value => void change('enabled', value)}/>
    </div>
    <div className="symphonai-settings-heading"><span>Sounds</span>
      <Switch label="Sounds" checked={preferences?.sounds ?? false} disabled={!preferences || saving}
        onChange={value => void change('sounds', value)}/>
    </div>
  </section>
}

function registerNotchActivity(ctx: Context) {
  const bridge = computerBridge()
  if (!bridge?.notchActivity) return
  const sessions = (ctx.sessions as unknown as ISessions).list
  ctx.inject(['remote'], scope => {
    scope.remote.$on('api-session/error', (session: SessionId) => {
      const { byId } = sessions.getSnapshot()
      void bridge.notchFailure?.(byId[session]?.parentId ?? session).catch(() => {})
    })
  })
  ctx.effect(() => {
    let previous = ''
    let started = new Map<string, number>()
    const publish = () => {
      const { byId, ids, projectionsBySession } = sessions.getSnapshot()
      const preset = (id: SessionId) => projectionsBySession[id]?.values.agentPreset ?? byId[id]?.projectionValues?.agentPreset
      const labels = new Map<string, NotchActivity['label']>([['leader', 'Leader'], ['implementer', 'Imp'], ['reviewer', 'Rev']])
      const children = new Map<SessionId, { root: SessionId; label?: string }>()
      for (const id of ids) {
        for (const child of projectionsBySession[id]?.values.subagentCatalog ?? []) {
          children.set(child.id, { root: id, label: child.label })
        }
      }
      const next = new Map<string, number>()
      const active: NotchActivity[] = []
      for (const row of Object.values(byId)) {
        if (!row.running) continue
        const related = children.get(row.id)
        const parent = row.parentId ?? related?.root
        const root = parent ?? row.id
        const owner = byId[root]
        const kind = preset(row.id)
        const namedRole = related?.label?.match(/^(implementer|reviewer)\b/i)?.[1].toLowerCase()
        const label = labels.get(kind ?? namedRole ?? '')
        if (!label || !owner || (!parent && kind !== 'leader') || (parent && preset(root) !== 'leader')) continue
        const since = started.get(row.id) ?? Date.now()
        next.set(row.id, since)
        active.push({ agent: row.id, conversation: root, title: owner.displayTitle, label, activeAt: Math.max(row.updatedAt, since) })
      }
      started = next
      const serialized = JSON.stringify(active)
      if (serialized === previous) return
      previous = serialized
      void bridge.notchActivity(active).catch(() => { if (previous === serialized) previous = '' })
    }
    let reveal: { session: string; item: string } | undefined
    const mounted = ctx.sidebarRight.mounted
    const revealInConversation = () => {
      const target = reveal
      if (!target || mounted.getSnapshot() !== target.session) return
      // The mounted value changes during render. Open after the session's
      // sidebar scope and store have finished mounting.
      queueMicrotask(() => {
        if (reveal !== target || mounted.getSnapshot() !== target.session) return
        if (target.item !== 'conversation') {
          const hash = '#symphonai-' + target.item
          const oldURL = location.href
          if (location.hash !== hash) history.replaceState(history.state, '', hash)
          ctx.sidebarRight.openTab('symphonai-agents')
          window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: location.href }))
        }
        reveal = undefined
      })
    }
    const stopActions = bridge.receive(action => {
      if (action.type !== 'open' || !action.reveal) return
      reveal = { session: action.sessionId, item: action.reveal }
      revealInConversation()
    })
    const stopMounted = mounted.subscribe(revealInConversation)
    const stopSessions = sessions.subscribe(publish)
    publish()
    return () => { reveal = undefined; stopActions(); stopMounted(); stopSessions() }
  })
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
    <header className="symphonai-settings-heading"><h2>SymphonAI</h2>
      {harnessVersion && <span>Harness {harnessVersion}</span>}
    </header>
    {<ComputerSettings/>}<RolesSettings form={form}/><NotchSettings/>{hub.remote && <Phones/>}{remoteSettings() && <AwakeSetting/>}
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
  const providers = new Map<string, CatalogModel[]>()
  for (const model of catalogFailed ? [] : catalog.values()) {
    const models = providers.get(model.provider)
    if (models) models.push(model)
    else providers.set(model.provider, [model])
  }
  const modelItems = [...providers].flatMap(([provider, models]) => [
    { id: 'provider:' + provider, type: 'label' as const, text: models[0].providerName },
    ...models.map(model => ({ id: modelKey(model), label: model.name })),
  ])
  useEffect(() => {
    if (!feedback || feedback.failed) return
    const timer = setTimeout(() => setFeedback(undefined), 2200)
    return () => clearTimeout(timer)
  }, [feedback])
  const save = async (control: string, op: Parameters<RolesForm['mutate']>[0][number]) => {
    if (window.symphonaiShell?.readOnlyPreview || writing.current || hub.unavailable) return false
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
  const loading = !(hub.id && hub.unavailable) && !catalogFailed &&
    (state.status === 'loading' || (state.status === 'ready' && (!directory || (bridged && !hubRoles))))
  const reason = hub.unavailable ? (hub.remote && !remoteSettings() ? 'Managed by Home. Home is offline.' : 'Home is offline') : hub.remote && !remoteSettings() ? 'Managed by Home' : undefined
      return <section aria-labelledby="symphonai-settings-roles">
        <header className="symphonai-settings-heading"><h3 id="symphonai-settings-roles">Roles
          <InlineWarning message={state.status !== 'ready' && state.status !== 'loading' ? 'Settings are unavailable.'
            : catalogFailed || directory?.partial ? 'Some models could not be loaded. Unavailable choices fall back to Leader.' : undefined}/>
        </h3></header>
        <LoadingStatus active={loading}>Loading roles</LoadingStatus>
        <div className="symphonai-settings-table-frame" aria-busy={loading}><table className="symphonai-settings-table"><thead><tr><th className="symphonai-settings-role-column" scope="col">Role</th><th scope="col">Model</th><th className="symphonai-settings-limit-column" scope="col">Limit</th></tr></thead>
          <tbody>{roles.map(role => {
            const label = role[0].toUpperCase() + role.slice(1)
            if (loading) return <tr key={role}>
              <th scope="row">{label}</th>
              <td><div className="symphonai-skeleton-control"><Skeleton width="128px"/></div></td>
              <td><div className="symphonai-skeleton-control"><Skeleton width="24px"/></div></td>
            </tr>
            const current = values[role].model
            const key = current === '' ? '' : modelKey(current)
            const selectedModel = catalog.get(key)
            const missing = current !== '' && !selectedModel
            const modelLabel = current === '' ? 'Same as Leader' :
              selectedModel ? selectedModel.name : `${current.model} (unavailable)`
            const modelControl = role + '-model'
            const limitControl = role + '-limit'
            return <tr key={role}><th scope="row">{label}</th>
              <td><div className="symphonai-settings-cell"><SettingsSelect label={label + ' model'} disabled={disabled} value={key}
                reason={reason}
                items={[
                  { id: '', label: 'Same as Leader' },
                  ...(missing ? [{ id: key, label: modelLabel, disabled: true }] : []),
                  ...modelItems,
                ]} onSelect={id => {
                  const selected = catalog.get(id)
                  void save(modelControl, { op: 'set', path: ['roles', role, 'model'],
                    value: selected ? { provider: selected.provider, model: selected.model } : '' })
                }}/>{result(modelControl)}</div></td>
              <td><div className="symphonai-settings-cell"><SettingsSelect label={label + ' limit'} disabled={disabled} value={String(values[role].limit)}
                reason={reason} items={(role === 'reviewer' ? ['0', '1', '2', '3'] : ['1', '2', '3']).map(id => ({ id, label: id }))}
                onSelect={id => { void save(limitControl, { op: 'set', path: ['roles', role, 'limit'], value: Number(id) }) }}/>
                {result(limitControl)}</div></td>
            </tr>
          })}</tbody>
        </table></div>
      </section>
}

export function registerSettings(ctx: Context): void {
  registerRemoteSettings(ctx)
  registerNotchActivity(ctx)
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
    }, ({ keys }: { keys: ProviderKeys }) => <div className="symphonai-settings" aria-label="Providers settings"><ProvidersSettings keys={keys}/></div>))
  })
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'symphonai-usage-overview', label: 'Usage', order: 32,
  }, UsageOverviewSettings))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id,
  }, SymphonAIMark))
}
