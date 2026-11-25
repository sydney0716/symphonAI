import type { ModelRoute } from './roles.js'
import type { Prices } from './usage.js'

export const tokenFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const

interface VendorPrices {
  source: string
  as_of: string
  models: Readonly<Record<string, Prices>>
}

const flash = { inputTokens: 0.30, outputTokens: 1.20, cacheReadTokens: 0.006 }
// Claude figures are the first-party standard API rates with five-minute
// cache writes. Per-request premiums, discounts and one-hour writes vary.
const claude = (inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number): Prices =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
const opus4 = claude(5, 25, 0.50, 6.25)
const sonnet4 = claude(3, 15, 0.30, 3.75)
const haiku4 = claude(1, 5, 0.10, 1.25)

export const builtInPrices: Readonly<Record<string, VendorPrices>> = {
  'deepseek-official': {
    source: 'https://api-docs.deepseek.com/quick_start/pricing/',
    as_of: '2026-11-21',
    models: {
      // Published peak rates are the standard baseline. Off-peak hours and
      // Chinese public holidays have a discount. No separate cache-write rate is published.
      'deepseek-flash': flash,
      'deepseek-v4-flash': flash,
      'deepseek-v4-flash-vision-exp': flash,
      'deepseek-v4-pro': { inputTokens: 1.32, outputTokens: 3.96, cacheReadTokens: 0.044 },
    },
  },
  anthropic: {
    source: 'https://platform.claude.com/docs/en/about-claude/pricing?m=1',
    as_of: '2026-11-21',
    models: {
      'claude-fable-5-2': claude(8, 40, 0.20, 10),
      'claude-mythos-5-2': claude(8, 40, 0.20, 10),
      'claude-fable-5-1': claude(10, 50, 0.25, 12.50),
      'claude-mythos-5-1': claude(10, 50, 0.25, 12.50),
      'claude-fable-5': claude(10, 50, 1, 12.50),
      'claude-mythos-5': claude(10, 50, 1, 12.50),
      'claude-opus-5-5': claude(4, 20, 0.20, 5),
      'claude-opus-5': opus4,
      'claude-opus-4-8': opus4,
      'claude-opus-4-7': opus4,
      'claude-opus-4-6': opus4,
      'claude-opus-4-5': opus4,
      'claude-opus-4-5-20251101': opus4,
      'claude-sonnet-5-5': claude(2, 10, 0.10, 2.50),
      'claude-sonnet-5': claude(2, 10, 0.20, 2.50),
      'claude-sonnet-4-6': sonnet4,
      'claude-sonnet-4-5': sonnet4,
      'claude-sonnet-4-5-20250929': sonnet4,
      // Haiku 5.5 publishes higher rates for prompts over 100k tokens.
      'claude-haiku-5-5': claude(0.10, 0.50, 0.01, 0.125),
      'claude-haiku-4-5': haiku4,
      'claude-haiku-4-5-20251001': haiku4,
    },
  },
}

export function builtInPrice(route: ModelRoute) {
  if (!Object.hasOwn(builtInPrices, route.provider)) return undefined
  const { source, as_of, models } = builtInPrices[route.provider]
  return Object.hasOwn(models, route.model) ? { source, as_of, prices: models[route.model] } : undefined
}

export const pricingPages: Readonly<Record<string, string>> = {
  anthropic: 'https://platform.claude.com/docs/en/about-claude/pricing',
  deepseek: 'https://api-docs.deepseek.com/quick_start/pricing/',
  moonshotai: 'https://platform.kimi.ai/docs/pricing/chat',
  openai: 'https://openai.com/api/pricing/',
  'x-ai': 'https://docs.x.ai/developers/pricing',
  google: 'https://ai.google.dev/gemini-api/docs/pricing',
}

const authors: Readonly<Record<string, string>> = {
  anthropic: 'anthropic', 'deepseek-official': 'deepseek', deepseek: 'deepseek',
  moonshotai: 'moonshotai', 'moonshotai-cn': 'moonshotai', moonshot: 'moonshotai', kimi: 'moonshotai', 'kimi-coding': 'moonshotai',
  openai: 'openai', 'openai-codex': 'openai', xai: 'x-ai', 'x-ai': 'x-ai', google: 'google', gemini: 'google',
}
const modelAliases: Readonly<Record<string, string>> = {
  'deepseek/deepseek-flash': 'deepseek-v4.1-flash-1017',
  'deepseek/deepseek-v4-flash': 'deepseek-v4.1-flash-1017',
  'deepseek/deepseek-v4-flash-vision-exp': 'deepseek-v4.1-flash-1017',
  'deepseek/deepseek-v4.1-flash-20261017': 'deepseek-v4.1-flash-1017',
}

export function routerId(route: ModelRoute): string | undefined {
  const raw = route.model.toLowerCase().split(':', 1)[0]
  const directAuthor = raw.split('/', 1)[0]
  const author = route.provider === 'openrouter' && raw.includes('/') ? directAuthor
    : Object.hasOwn(authors, route.provider) ? authors[route.provider] : route.provider
  if (!/^[a-z0-9-]+$/.test(author)) return
  const model = raw.startsWith(author + '/') ? raw.slice(author.length + 1) : raw
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(model)) return
  const slug = author === 'anthropic' ? model.replace(/-(\d+)-(\d+)(?=-|$)/, '-$1.$2') : model
  const id = author + '/' + slug
  return Object.hasOwn(modelAliases, id) ? author + '/' + modelAliases[id] : id
}

export const providerPricingPage = (route: ModelRoute) => pricingPages[routerId(route)?.split('/')[0] ?? '']

type Rule = { prices: Prices; threshold?: number; inclusive?: boolean; long?: Prices }
const xaiStandard: Prices = { inputTokens: 2, outputTokens: 6, cacheReadTokens: 0.5 }
const xaiLong: Prices = { inputTokens: 4, outputTokens: 12, cacheReadTokens: 1 }
const grok: Rule = { prices: xaiStandard, threshold: 200_000, inclusive: true, long: xaiLong }
const rules: Readonly<Record<string, Rule>> = {
  'anthropic/claude-haiku-5.5': {
    prices: claude(0.10, 0.50, 0.01, 0.125), threshold: 100_000, long: claude(0.50, 2.50, 0.05, 0.625),
  },
  'x-ai/grok-4.6': grok,
  'x-ai/grok-4.7': grok,
  'deepseek/deepseek-v4.1-flash-1017': { prices: flash },
  'deepseek/deepseek-v4-pro': { prices: { inputTokens: 1.32, outputTokens: 3.96, cacheReadTokens: 0.044 } },
  'moonshotai/kimi-k3.1-pro': { prices: claude(2, 10, 0.20, 2) },
  'moonshotai/kimi-k3.1-pro-highspeed': { prices: claude(4, 20, 0.20, 4) },
  'moonshotai/kimi-k3': { prices: claude(3, 15, 0.30, 3) },
  'moonshotai/kimi-k2.7-code': { prices: { inputTokens: 0.95, outputTokens: 4, cacheReadTokens: 0.19 } },
}

export function officialPrice(route: ModelRoute, prompt = 0) {
  const id = routerId(route)
  if (!id) return
  const key = id.replace(/-20\d{6}$/, '')
  if (!Object.hasOwn(rules, key)) return
  const { prices, threshold, inclusive, long } = rules[key]
  const above = threshold !== undefined && (inclusive ? prompt >= threshold : prompt > threshold)
  return { prices: above && long ? long : prices, source: pricingPages[key.split('/')[0]], as_of: '2026-11-25', threshold, inclusive, long }
}
