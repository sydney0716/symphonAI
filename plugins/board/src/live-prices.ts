import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { routerId } from './prices.js'
import type { Prices } from './usage.js'
import type { ModelRoute } from './roles.js'

export const openRouterPrices = 'https://openrouter.ai/api/v1/models'
const day = 86400000
const fields = {
  prompt: 'inputTokens', completion: 'outputTokens', input_cache_read: 'cacheReadTokens', input_cache_write: 'cacheWriteTokens',
} as const
const rawModel = z.object({ id: z.string(), canonical_slug: z.string().optional(), pricing: z.record(z.string(), z.unknown()) })
const raw = z.object({ data: z.array(z.unknown()) })
const rate = z.number().nonnegative()
const cache = z.object({
  at: z.number().positive(),
  models: z.record(z.string(), z.object({ prices: z.object({
    inputTokens: rate, outputTokens: rate, cacheReadTokens: rate.optional(), cacheWriteTokens: rate.optional(),
  }), canonical: z.string().optional() })),
})
type Snapshot = z.infer<typeof cache>

export function parseRouterPrices(value: unknown, at: number): Snapshot {
  const models: Snapshot['models'] = {}
  for (const data of raw.parse(value).data) {
    const parsed = rawModel.safeParse(data)
    if (!parsed.success) continue
    const { id, canonical_slug, pricing } = parsed.data
    if (!/^[a-z0-9-]+\/[a-z0-9.-]+$/.test(id)) continue
    const rates: Prices = {}
    for (const [remote, field] of Object.entries(fields)) {
      const value = pricing[remote]
      if (typeof value !== 'string' || !value.trim()) continue
      const converted = Number(value) * 1e6
      if (Number.isFinite(converted) && converted >= 0) rates[field] = Math.round(converted * 1e12) / 1e12
    }
    const { inputTokens, outputTokens } = rates
    if (inputTokens === undefined || outputTokens === undefined) continue
    models[id] = { prices: { ...rates, inputTokens, outputTokens },
      ...(canonical_slug?.startsWith(id.split('/')[0] + '/') && /^[a-z0-9-]+\/[a-z0-9.-]+$/.test(canonical_slug) ? { canonical: canonical_slug } : {}) }
  }
  if (!Object.keys(models).length) throw new Error('Empty model price catalog.')
  return { at, models }
}

export function createLivePrices(file: string, fetcher: typeof fetch = fetch) {
  let latest: Snapshot | undefined
  let running: Promise<void> | undefined
  let lastAttempt: number | undefined
  const loaded = readFile(file, 'utf8').then(text => { latest = cache.parse(JSON.parse(text)) }).catch(() => {})
  const update = async (now: number) => {
    try {
      const response = await fetcher(openRouterPrices, { redirect: 'error', signal: AbortSignal.timeout(12000) })
      if (!response.ok) { void response.body?.cancel().catch(() => {}); return }
      const next = parseRouterPrices(await response.json(), now)
      latest = next
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const tmp = file + '.' + randomUUID()
      try {
        await writeFile(tmp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx', flush: true })
        await rename(tmp, file)
      } finally { await rm(tmp, { force: true }) }
    } catch { /* Retain the last valid catalogue when the refresh fails. */ }
  }
  const refresh = async (now = Date.now()) => {
    await loaded
    if (running) return running
    if (now - Math.max(latest?.at ?? 0, lastAttempt ?? 0) < day) return
    lastAttempt = now
    running = update(now).finally(() => { running = undefined })
    return running
  }
  return {
    refresh,
    async lookup() {
      await loaded
      const snapshot = latest
      const byCanonical = new Map(Object.entries(snapshot?.models ?? {}).flatMap(([id, model]) => model.canonical ? [[model.canonical, id]] : []))
      return (route: ModelRoute) => {
        if (!snapshot) return
        const id = routerId(route)
        if (!id) return
        const key = Object.hasOwn(snapshot.models, id) ? id : byCanonical.get(id)
        if (!key) return
        return { id: key, source: openRouterPrices, as_of: new Date(snapshot.at).toISOString().slice(0, 10), prices: snapshot.models[key].prices }
      }
    },
  }
}

let feed: ReturnType<typeof createLivePrices> | undefined
export function currentLivePrices() {
  feed ??= createLivePrices(dshHomePath('symphonai', 'prices', 'openrouter.json'))
  return feed
}
export function startLivePrices() {
  const current = currentLivePrices()
  const update = () => { void current.refresh() }
  update()
  const timer = setInterval(update, day).unref()
  return () => clearInterval(timer)
}
