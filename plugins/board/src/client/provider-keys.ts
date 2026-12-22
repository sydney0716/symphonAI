import { hubSettings } from './hub-settings.js'
import { computerBridge } from './computers.js'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmConfigurableProvider, LlmProviderInfo } from '@deepseek-ai/dsh-llm'
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client'
import { providerFor, providers } from '../providers.js'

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
  priceConfigured: boolean
  profile?: LlmConfigurableProvider
  needsProfile: boolean
  revision?: number
}

const providerAliases: Record<string, string> = {
  'deepseek-account': 'deepseek', 'openai-codex': 'openai',
  'cloudflare-ai-gateway': 'cloudflare-workers-ai', 'google-vertex': 'google',
  'minimax-cn': 'minimax', 'opencode-go': 'opencode',
  'qwen-token-plan-cn': 'qwen-token-plan', 'qwen-token-plan-individual': 'qwen-token-plan',
  'xiaomi-token-plan-ams': 'xiaomi', 'xiaomi-token-plan-cn': 'xiaomi', 'xiaomi-token-plan-sgp': 'xiaomi',
  'zai-coding-cn': 'zai',
}

const displayNames: Record<string, string> = {
  'amazon-bedrock': 'Amazon Bedrock', 'ant-ling': 'Ant Ling', azure: 'Azure OpenAI',
  'cloudflare-workers-ai': 'Cloudflare', 'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  'deepseek-official': 'DeepSeek Official', 'deepseek-account': 'DeepSeek Account',
  fireworks: 'Fireworks AI', 'github-copilot': 'GitHub Copilot',
  google: 'Google Gemini', 'google-vertex': 'Google Vertex AI', huggingface: 'Hugging Face',
  'kimi-coding': 'Kimi Coding', minimax: 'MiniMax', 'minimax-cn': 'MiniMax China',
  moonshotai: 'Moonshot Global', 'moonshotai-cn': 'Moonshot China', nvidia: 'NVIDIA',
  'openai-codex': 'OpenAI Codex', opencode: 'OpenCode', 'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter', 'qwen-token-plan': 'Qwen Token Plan',
  'qwen-token-plan-cn': 'Qwen Token Plan China', 'qwen-token-plan-individual': 'Qwen Token Plan Individual',
  together: 'Together AI', typesafe: 'TypeSafe', 'vercel-ai-gateway': 'Vercel AI Gateway',
  'xiaomi-token-plan-ams': 'Xiaomi Token Plan Amsterdam', 'xiaomi-token-plan-cn': 'Xiaomi Token Plan China',
  'xiaomi-token-plan-sgp': 'Xiaomi Token Plan Singapore', zai: 'Z.AI', 'zai-coding-cn': 'Z.AI Coding China',
}

export const providerGroup = (id: string) => providerFor(id)
  ?? (Object.hasOwn(providerAliases, id) ? providerAliases[id] : id)

export function providerName(id: string, name?: string, fallback?: string): string {
  const billing = providerFor(id)
  if (id === billing) return providers[billing].name
  if (name && name !== id) return name
  if (Object.hasOwn(displayNames, id)) return displayNames[id]
  return fallback ?? id.split(/[-_]+/u).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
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
    if (computerBridge()?.hubSettings) return hubSettings<KeyProvider[]>('/symphonai/provider-keys')
    const [active, declared] = await Promise.all([
      remote.llm.listProviders(), remote.llm.listConfigurableProviders(), settings.ensure(),
    ])
    const view = settings.getSnapshot().view
    if (!active.ok || !declared.ok || !view) throw new Error('Provider directory unavailable.')
    const rows = new Map<string, KeyProvider>(active.value.filter(row => row.id !== 'codex-cli' && row.id !== 'agy-cli').map(row =>
      [row.id, { id: row.id, name: row.name, needsProfile: false, priceConfigured: false }]))
    const candidates = new Map<string, string[]>()
    const apiCandidates = new Map<string, string[]>()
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
      apiCandidates.set(id, explicit ? refs : refs.filter(ref =>
        /(?:_API_KEY|_AUTH_TOKEN)$/u.test(ref) || ['AWS_BEARER_TOKEN_BEDROCK', 'HF_TOKEN', 'COPILOT_GITHUB_TOKEN'].includes(ref)))
      rows.set(id, { id, name, profile, revision: section?.revision,
        priceConfigured: false,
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
      const refs = apiCandidates.get(row.id) ?? []
      const ref = refs.find(ref => info.get(ref)?.configured) ?? refs[0]
      return { ...row, ref, credential: ref ? info.get(ref) : undefined,
        priceConfigured: candidates.get(row.id)?.some(ref => info.get(ref)?.configured) ?? false }
    })
  }
  const write = async (provider: KeyProvider, value?: string) => {
    if (!provider.ref || !provider.credential?.writable) throw new Error('Credential is read-only.')
    if (computerBridge()?.hubSettings) {
      await hubSettings('/symphonai/provider-keys', { id: provider.id, ref: provider.ref, value })
      return
    }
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
