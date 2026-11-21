import type { ModelRoute } from './roles.js'
import type { Prices } from './usage.js'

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
