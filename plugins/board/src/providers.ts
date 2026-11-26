export const providers = {
  deepseek: { name: 'DeepSeek', apiKeys: ['DEEPSEEK_API_KEY'] },
  moonshot: { name: 'Moonshot', apiKeys: ['MOONSHOT_API_KEY', 'KIMI_API_KEY', 'MOONSHOT_CN_API_KEY'] },
  anthropic: { name: 'Anthropic', apiKeys: ['ANTHROPIC_API_KEY'], billingKey: 'SYMPHONAI_ANTHROPIC_ADMIN_KEY' },
  openai: { name: 'OpenAI', apiKeys: ['OPENAI_API_KEY'], billingKey: 'SYMPHONAI_OPENAI_ADMIN_KEY' },
  xai: { name: 'xAI', apiKeys: ['XAI_API_KEY'], billingKey: 'SYMPHONAI_XAI_MANAGEMENT_KEY' },
} as const

export type Provider = keyof typeof providers
export const providerIds = Object.keys(providers) as Provider[]
export function providerFor(id: string): Provider | undefined {
  if (id === 'deepseek-official' || id === 'deepseek') return 'deepseek'
  if (id === 'moonshotai' || id === 'moonshotai-cn' || id === 'moonshot' || id === 'kimi' || id === 'kimi-coding') return 'moonshot'
  if (id === 'anthropic' || id === 'openai' || id === 'xai') return id
}
export function billingRef(id: Provider): string | undefined {
  const row = providers[id]
  return 'billingKey' in row ? row.billingKey : undefined
}
export type ProviderEstimates = { month: number; amounts: Record<Provider, number | null>; partial: boolean }

export type Money = { amount: number; currency: 'USD' | 'CNY' }
export interface ProviderRow {
  id: Provider
  billingKey: boolean
  manualBalance?: boolean
  team?: string
  balance?: Money & { source: 'provider' | 'entry'; at: number }
  spent?: Money & { source: 'billed' | 'balance'; since?: number }
  refreshedAt?: string
  keyId?: string
  keyChoices?: { id: string; name: string }[]
  note?: string
  error?: string
}
