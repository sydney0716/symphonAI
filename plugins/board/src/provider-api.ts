import { z } from 'zod'
import type { Money } from './providers.js'

const date = z.iso.datetime({ offset: true })
const numeric = z.union([z.number(), z.string().regex(/^-?\d+(\.\d+)?$/).max(32).transform(Number)])
const currency = z.enum(['USD', 'CNY'])
const day = 86400000

export class ProviderHttpError extends Error {
  constructor(readonly status: number) { super(String(status)) }
}

async function request<T>(fetcher: typeof fetch, url: URL, schema: z.ZodType<T>, init: RequestInit) {
  const response = await fetcher(url, { ...init, redirect: 'error' })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new ProviderHttpError(response.status)
  }
  return schema.parse(await response.json())
}

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` })

const deepseek = z.object({ balance_infos: z.array(z.object({ currency, total_balance: numeric })) })
const moonshot = z.object({ data: z.object({ available_balance: z.number() }) })

export async function readBalance(fetcher: typeof fetch, id: 'deepseek' | 'moonshot', key: string, ref: string, signal: AbortSignal): Promise<Money> {
  const init = { headers: bearer(key), signal }
  if (id === 'deepseek') {
    const { balance_infos: balances } = await request(fetcher, new URL('https://api.deepseek.com/user/balance'), deepseek, init)
    const balance = balances.find(value => value.currency === 'USD') ?? balances[0]
    if (!balance) throw new Error('No balance')
    return { amount: balance.total_balance, currency: balance.currency }
  }
  const read = async (region: 'ai' | 'cn'): Promise<Money> => {
    const result = await request(fetcher, new URL(`https://api.moonshot.${region}/v1/users/me/balance`), moonshot, init)
    return { amount: result.data.available_balance, currency: region === 'ai' ? 'USD' : 'CNY' }
  }
  if (ref === 'MOONSHOT_CN_API_KEY') return read('cn')
  try { return await read('ai') }
  catch (error) {
    if (!(error instanceof ProviderHttpError) || ![401, 403].includes(error.status)) throw error
    return read('cn')
  }
}

type Costs = { month: number; sinceEntry?: number; refreshedAt?: string; note?: string }
type CostPoint = { at: number; amount: number }
const sum = (points: CostPoint[], since: number) => points.reduce((total, point) => point.at >= since ? total + point.amount : total, 0)
const iso = (time: number) => new Date(time).toISOString()

const anthPage = z.object({
  data: z.array(z.object({ starting_at: date, results: z.array(z.object({ amount: numeric, currency: z.literal('USD') })) })),
  has_more: z.boolean(), next_page: z.string().nullable(), data_refreshed_at: date.nullish(),
})
const openPage = z.object({
  data: z.array(z.object({ start_time: z.number(), results: z.array(z.object({
    amount: z.object({ value: z.number(), currency: z.string().refine(value => value.toUpperCase() === 'USD') }),
  })) })),
  has_more: z.boolean(), next_page: z.string().nullable(), data_refreshed_at: date.nullish(),
})
const xaiPage = z.object({ timeSeries: z.array(z.object({
  dataPoints: z.array(z.object({ timestamp: date, values: z.array(z.number()).min(1) })),
})).default([]), data_refreshed_at: date.nullish() })

async function paginated<T extends { has_more: boolean; next_page: string | null; data_refreshed_at?: string | null }>(
  fetcher: typeof fetch, url: URL, schema: z.ZodType<T>, init: RequestInit, pointsOf: (page: T) => CostPoint[],
) {
  const points: CostPoint[] = []
  let refreshedAt: string | undefined
  const pages = new Set<string>()
  for (;;) {
    const page = await request(fetcher, url, schema, init)
    points.push(...pointsOf(page))
    if (page.data_refreshed_at) refreshedAt = page.data_refreshed_at
    if (!page.has_more) return { points, refreshedAt }
    if (!page.next_page || pages.has(page.next_page)) throw new Error('Incomplete billing report')
    pages.add(page.next_page)
    url.searchParams.set('page', page.next_page)
  }
}

async function dailyCosts(fetcher: typeof fetch, id: 'anthropic' | 'openai', key: string, month: number, entry: number | undefined, now: number, signal: AbortSignal): Promise<Costs> {
  // Both cost reports return UTC-day buckets. Omit the day that straddles a manual balance entry.
  const since = entry === undefined ? undefined : Math.ceil(entry / day) * day
  const start = Math.min(month, since ?? month)
  const end = Math.ceil(now / day) * day
  let value
  if (id === 'anthropic') {
    const url = new URL('https://api.anthropic.com/v1/organizations/cost_report')
    url.search = new URLSearchParams({ starting_at: iso(start), ending_at: iso(end), bucket_width: '1d', limit: '31' }).toString()
    value = await paginated(fetcher, url, anthPage, { signal, headers: {
      'x-api-key': key, 'anthropic-version': '2026-10-21',
    } }, page => page.data.flatMap(bucket => bucket.results.map(result => ({ at: Date.parse(bucket.starting_at), amount: result.amount / 100 }))))
  } else {
    const url = new URL('https://api.openai.com/v1/organization/costs')
    url.search = new URLSearchParams({ start_time: String(start / 1000), end_time: String(Math.floor(now / 1000)), bucket_width: '1d', limit: '31' }).toString()
    value = await paginated(fetcher, url, openPage, { signal, headers: bearer(key) },
      page => page.data.flatMap(bucket => bucket.results.map(result => ({ at: bucket.start_time * 1000, amount: result.amount.value }))))
  }
  return {
    month: sum(value.points, month), sinceEntry: since === undefined ? undefined : sum(value.points, since),
    refreshedAt: value.refreshedAt,
    note: entry !== undefined && entry !== since ? 'Balance excludes usage on the UTC day of your entry.' : undefined,
  }
}

export async function readCosts(
  fetcher: typeof fetch, id: 'anthropic' | 'openai' | 'xai', key: string, team: string | undefined,
  month: number, entry: number | undefined, now: number, signal: AbortSignal,
): Promise<Costs> {
  if (id !== 'xai') return dailyCosts(fetcher, id, key, month, entry, now, signal)
  if (!team) throw new Error('Missing team')
  const url = new URL(`https://management-api.x.ai/v1/billing/teams/${encodeURIComponent(team)}/usage`)
  const time = (at: number) => iso(at).slice(0, 19).replace('T', ' ')
  const read = async (start: number) => {
    if (Math.floor(start / 1000) >= Math.floor(now / 1000)) return { amount: 0, refreshedAt: undefined }
    const page = await request(fetcher, url, xaiPage, { method: 'POST', signal, headers: {
      ...bearer(key), 'Content-Type': 'application/json',
    }, body: JSON.stringify({ analyticsRequest: {
      timeRange: { startTime: time(start), endTime: time(now), timezone: 'Etc/UTC' },
      timeUnit: 'TIME_UNIT_DAY', values: [{ name: 'usd', aggregation: 'AGGREGATION_SUM' }],
    } }) })
    return {
      amount: page.timeSeries.reduce((total, series) => total + series.dataPoints.reduce((value, point) => value + point.values[0], 0), 0),
      refreshedAt: page.data_refreshed_at ?? undefined,
    }
  }
  const [monthly, manual] = await Promise.all([read(month), entry === undefined ? undefined : read(entry)])
  return { month: monthly.amount, sinceEntry: manual?.amount, refreshedAt: monthly.refreshedAt }
}
