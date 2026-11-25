import type { Context } from '@deepseek-ai/cordis'
import type { LlmConfigurableProvider, LlmProviderInfo } from '@deepseek-ai/dsh-llm'
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client'

type Reply<T> = { ok: true; value: T } | { ok: false }
type Credential = { configured: boolean; writable: boolean; source?: string }
type ProviderRemote = {
  llm: {
    listProviders(): Promise<Reply<LlmProviderInfo[]>>
    listConfigurableProviders(): Promise<Reply<LlmConfigurableProvider[]>>
  }
  credentials: {
    describe(refs: string[]): Promise<Reply<Record<string, Credential>>>
    set(ref: string, value: string): Promise<Reply<unknown>>
    unset(ref: string): Promise<Reply<unknown>>
  }
  settings: {
    mutate(ns: string, ops: { op: 'set'; path: string[]; value: string }[],
      revision: number): Promise<Reply<Parameters<SettingsDescribeFace['acceptView']>[0]>>
  }
  $on(event: string, listener: () => void): () => void
}

export type KeyProvider = {
  id: string
  name: string
  ref?: string
  credential?: Credential
  profile?: LlmConfigurableProvider
  needsProfile: boolean
  revision?: number
}

function readPath(value: unknown, path: readonly string[]): unknown {
  for (const part of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return
    value = (value as Record<string, unknown>)[part]
  }
  return value
}

export function providerKeys(ctx: Context, settings: SettingsDescribeFace) {
  // Browser Remote contracts from the pinned Models page. No credential value is returned by describe.
  const remote = ctx.get('remote') as ProviderRemote
  const load = async (): Promise<KeyProvider[]> => {
    const [active, declared] = await Promise.all([
      remote.llm.listProviders(), remote.llm.listConfigurableProviders(), settings.ensure(),
    ])
    const view = settings.getSnapshot().view
    if (!active.ok || !declared.ok || !view) throw new Error('Provider directory unavailable.')
    const rows = new Map<string, KeyProvider>(active.value.map(row =>
      [row.id, { id: row.id, name: row.name, needsProfile: false }]))
    const candidates = new Map<string, string[]>()
    for (const profile of declared.value) {
      const { provider: id, displayName: name, nativeAuth } = profile
      const section = view.namespaces.find(row => row.ns === profile.settingsNs)
      const named = readPath(section?.value, [...profile.settingsPath, 'apiKeyEnv'])
      const derived = id.toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_API_KEY'
      const explicit = typeof named === 'string' && named.length > 0
      const refs = id === 'deepseek-account' ? [] : explicit ? [named]
        : nativeAuth?.oauth && !nativeAuth.env.length ? []
        : id === 'deepseek-official' ? ['DEEPSEEK_API_KEY']
        : [id === 'moonshotai' ? 'MOONSHOT_API_KEY' : derived, ...nativeAuth?.env ?? []]
      candidates.set(id, refs)
      rows.set(id, { id, name, profile, revision: section?.revision,
        needsProfile: section !== undefined && !explicit && profile.settingsNs === 'llm-pi-ai' })
    }
    const refs = [...new Set([...candidates.values()].flat())]
    const info = new Map<string, Credential>()
    for (let index = 0; index < refs.length; index += 64) {
      const response = await remote.credentials.describe(refs.slice(index, index + 64))
      if (!response.ok) throw new Error('Credential status unavailable.')
      for (const [key, value] of Object.entries(response.value)) info.set(key, value)
    }
    return [...rows.values()].map(row => {
      const refs = candidates.get(row.id) ?? []
      const ref = refs.find(ref => info.get(ref)?.configured) ?? refs[0]
      return { ...row, ref, credential: ref ? info.get(ref) : undefined }
    })
  }
  const write = async (provider: KeyProvider, value?: string) => {
    if (!provider.ref || !provider.credential?.writable) throw new Error('Credential is read-only.')
    if (value !== undefined && provider.needsProfile && provider.profile && provider.revision !== undefined) {
      const profile = provider.profile
      const response = await remote.settings.mutate(profile.settingsNs, [
        { op: 'set', path: [...profile.settingsPath, 'apiKeyEnv'], value: provider.ref },
      ], provider.revision)
      if (!response.ok) throw new Error('Provider settings could not be changed.')
      settings.acceptView(response.value)
    }
    const response = value === undefined
      ? await remote.credentials.unset(provider.ref)
      : await remote.credentials.set(provider.ref, value)
    if (!response.ok) throw new Error('Credential could not be changed.')
  }
  const subscribe = (listener: () => void) => {
    const disposers = ['settings/document-updated', 'credentials/reference-updated', 'llm/adapters-updated']
      .map(event => remote.$on(event, listener))
    disposers.push(ctx.on('connection/reset', listener))
    return () => { for (const dispose of disposers) dispose() }
  }
  return { load, write, subscribe }
}

export type ProviderKeys = ReturnType<typeof providerKeys>
