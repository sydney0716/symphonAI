import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { registerProviderBilling } from './provider-billing.js'
import { addUsage, emptyUsage, loadPrices, modelSteps, promptTokens, routeFor, stepUsage, type PriceOverride, type UsageTotal } from './usage.js'

const admin = credentialRef('SYMPHONAI_ANTHROPIC_ADMIN_KEY')
const hour = 3_600_000
const day = 24 * hour
const timestamp = z.iso.datetime({ offset: true })
const amount = z.string().regex(/^-?\d+(\.\d{1,6})?$/).max(30).transform(value => Number(`${value}e-2`))
const bucket = z.object({
  starting_at: timestamp,
  group: z.object({ model: z.string().max(200).nullable(), api_key_id: z.string().nullable().optional() }),
})
const usageRow = bucket.extend({ usage: z.object({ total_tokens: z.number().int().nonnegative() }) })
const costRow = bucket.extend({ cost: z.object({ amount, list_amount: amount, currency: z.literal('USD') }) })
const pageSchema = <T extends z.ZodType>(row: T) => z.object({
  data: z.array(row),
  data_refreshed_at: timestamp.nullable(),
  has_more: z.boolean(),
  next_page: z.string().nullable(),
})

const billedRow = z.object({
  date: z.iso.date(), model: z.string().nullable(),
  billed: z.number().nullable(), list: z.number().nullable(), tokens: z.number().int().nonnegative().nullable(),
})
const cacheSchema = z.object({
  apiKeyId: z.string(), checkedAt: z.number(),
  startingAt: timestamp, endingAt: timestamp,
  data_refreshed_at: timestamp.nullable(),
  rows: z.array(billedRow),
})
type Cache = z.infer<typeof cacheSchema>
type BilledRow = z.infer<typeof billedRow>
export type BillingRow = BilledRow & { estimated: number | null; different: boolean }
export interface BillingView {
  scope: "Harness's API key" | 'Whole organization'
  rows: BillingRow[]
  data_refreshed_at: string | null
  message?: string
}

const noData = 'Billing data is not available yet.'
const unavailable = 'Billing data could not be loaded.'
const refused = 'The admin key was refused.'
const throttled = 'Anthropic rate-limited billing requests. Try again later.'
class BillingError extends Error {}

type Endpoint = 'usage' | 'cost'
async function analytics<T extends z.ZodType>(origin: string, endpoint: Endpoint, schema: T, params: URLSearchParams, secret: string, signal: AbortSignal) {
  const url = new URL(`/v1/organizations/analytics/${endpoint}`, origin)
  url.search = params.toString()
  const read = pageSchema(schema)
  const data: z.output<T>[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  let refreshed: string | null = null
  do {
    if (cursor) url.searchParams.set('page', cursor)
    const response = await fetch(url, {
      redirect: 'error', signal,
      headers: { 'x-api-key': secret, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'analytics-usage-cost-2026-08-24' },
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new BillingError(response.status === 401 || response.status === 403 ? refused : response.status === 429 ? throttled : unavailable)
    }
    const page = read.parse(await response.json())
    refreshed = page.data_refreshed_at
    data.push(...page.data)
    cursor = page.has_more ? page.next_page : null
    if (page.has_more && (!cursor || seen.has(cursor))) throw new BillingError(unavailable)
    if (cursor) seen.add(cursor)
  } while (cursor)
  return { data, refreshed }
}

const rowKey = (date: string, model: string | null) => JSON.stringify([date, model])
const dayOf = (date: string | number) => new Date(date).toISOString().slice(0, 10)
function dateRange(now: number) {
  const end = Math.floor(now / day) * day
  return {
    startingAt: new Date(Math.max(end - 31 * day, Date.UTC(2026, 0, 1))).toISOString(),
    endingAt: new Date(end).toISOString(),
  }
}

async function fetchBilling(origin: string, secret: string, apiKeyId: string, now: number): Promise<Cache> {
  const { startingAt, endingAt } = dateRange(now)
  const params = new URLSearchParams({ starting_at: startingAt, ending_at: endingAt, time_bucket_width: '1d', limit: '1000' })
  params.append('group_by[]', 'model')
  if (apiKeyId) {
    params.append('group_by[]', 'api_key_id')
    params.append('api_key_ids[]', apiKeyId)
  }
  const signal = AbortSignal.timeout(30000)
  const [usageResult, costResult] = await Promise.allSettled([
    analytics(origin, 'usage', usageRow, params, secret, signal),
    analytics(origin, 'cost', costRow, params, secret, signal),
  ])
  if (usageResult.status === 'rejected') throw usageResult.reason
  if (costResult.status === 'rejected') throw costResult.reason
  const usage = usageResult.value, cost = costResult.value
  const rows = new Map<string, BilledRow>()
  const getRow = (row: z.infer<typeof bucket>) => {
    // Only keep the requested dimensions and numeric metrics. A key is never
    // part of a saved row, and response text is never surfaced as an error.
    if (apiKeyId && row.group.api_key_id !== apiKeyId) return
    const date = dayOf(row.starting_at), model = row.group.model
    if (date < dayOf(startingAt) || date >= dayOf(endingAt) || model?.includes(secret)) return
    const key = rowKey(date, model)
    if (!rows.has(key)) rows.set(key, { date, model, billed: null, list: null, tokens: null })
    return rows.get(key)!
  }
  for (const row of usage.data) {
    const target = getRow(row)
    if (target) target.tokens = (target.tokens ?? 0) + row.usage.total_tokens
  }
  for (const row of cost.data) {
    const target = getRow(row)
    if (target) {
      target.billed = (target.billed ?? 0) + row.cost.amount
      target.list = (target.list ?? 0) + row.cost.list_amount
    }
  }
  const data_refreshed_at = usage.refreshed && cost.refreshed
    ? new Date(Math.min(Date.parse(usage.refreshed), Date.parse(cost.refreshed))).toISOString() : null
  return { apiKeyId, checkedAt: now, startingAt, endingAt, data_refreshed_at, rows: [...rows.values()] }
}

async function estimateDays(ctx: Context, range: ReturnType<typeof dateRange>, overrides: readonly PriceOverride[]) {
  const sessions = await ctx.sessionQuery.listSessions()
  const start = Date.parse(range.startingAt), end = Date.parse(range.endingAt)
  let prices: ReturnType<typeof loadPrices> | undefined
  const estimates = new Map<string, { date: string; model: string; total: UsageTotal }>()
  let partial = false
  const ids = [...new Set(sessions.map(session => session.header.id))]
  for (let index = 0; index < ids.length; index += 8) {
    await Promise.all(ids.slice(index, index + 8).map(async id => {
      const log = await ctx.sessionQuery.readSession(id).catch(() => { partial = true; return undefined })
      if (!log) return
      for (const event of modelSteps(log)) {
        if (event.time < start || event.time >= end) continue
        const route = routeFor(event)
        if (route.provider !== 'anthropic') continue
        prices ??= loadPrices(ctx, [route], overrides)
        const price = await prices
        const date = dayOf(event.time), key = rowKey(date, route.model)
        if (!estimates.has(key)) estimates.set(key, { date, model: route.model, total: emptyUsage() })
        addUsage(estimates.get(key)!.total, stepUsage(event, price(route, promptTokens(event))))
      }
    }))
  }
  return { estimates, partial }
}

export function createBilling(ctx: Context, settings: () => { apiKeyId: string; overrides: readonly PriceOverride[] }, origin = 'https://api.anthropic.com') {
  registerProviderBilling(ctx, () => settings().overrides)
  const file = dshHomePath('symphonai', 'billing', 'anthropic.json')
  const saved = readFile(file, 'utf8').then(text => cacheSchema.parse(JSON.parse(text))).catch(() => undefined)
  let latest: Cache | undefined
  let lastAttempt = 0
  let lastError: string | undefined
  let inFlight: Promise<void> | undefined
  let local: { key: string; time: number; value: ReturnType<typeof estimateDays> } | undefined
  const describe = async () => {
    if (process.env.SYMPHONAI_BILLING_MANAGED === '1') return { configured: false, writable: false }
    const state = await ctx.credentials.describe(admin)
    // Local managed credentials are 'file'. Exclude the provider's inherited
    // environment and dotenv sources from billing.
    return { configured: state.configured && state.source === 'file', writable: state.writable }
  }
  const update = async (apiKeyId: string, now: number) => {
    lastAttempt = now
    try {
      if (!(await describe()).configured) { lastError = 'Set an Anthropic admin key to load billing.'; return }
      const credential = await ctx.credentials.resolve(admin)
      if (credential?.source !== 'file') throw new BillingError(refused)
      const value = await fetchBilling(origin, credential.value, apiKeyId, now)
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx', flush: true })
        await rename(temporary, file)
      } finally { await rm(temporary, { force: true }) }
      latest = value
      lastError = undefined
    } catch (error) { lastError = error instanceof BillingError ? error.message : unavailable }
  }
  const view = async (force = false): Promise<BillingView> => {
    const now = Date.now()
    const { overrides } = settings()
    const apiKeyId = ''
    const scope = 'Whole organization' as const
    const stored = await saved
    if (!(await describe()).configured) return { scope, rows: [], data_refreshed_at: null, message: 'Set an Anthropic admin key to load billing.' }
    if (!inFlight && (force || now - Math.max(lastAttempt, latest?.checkedAt ?? stored?.checkedAt ?? 0) >= hour)) {
      inFlight = update(apiKeyId, now).finally(() => { inFlight = undefined })
    }
    await inFlight
    const cache = latest ?? stored
    if (!cache || cache.apiKeyId !== apiKeyId) return { scope, rows: [], data_refreshed_at: null, message: lastError ?? noData }
    if (!(await describe()).configured) return { scope, rows: [], data_refreshed_at: null, message: 'Set an Anthropic admin key to load billing.' }
    const { data_refreshed_at } = cache
    const range = dateRange(now)
    const localKey = JSON.stringify([range, overrides])
    if (!local || local.key !== localKey || now - local.time >= 60000) {
      local = { key: localKey, time: now, value: estimateDays(ctx, range, overrides) }
    }
    const comparison = await local.value.catch(() => ({ estimates: new Map<string, { date: string; model: string; total: UsageTotal }>(), partial: true }))
    const rows = new Map(cache.rows.filter(row => row.date >= dayOf(range.startingAt)).map(row => [rowKey(row.date, row.model), row]))
    for (const [key, { date, model }] of comparison.estimates) {
      if (!rows.has(key)) rows.set(key, { date, model, billed: null, list: null, tokens: null })
    }
    return {
      scope,
      data_refreshed_at,
      message: lastError ?? (!data_refreshed_at ? noData : comparison.partial ? 'Some session estimates are unavailable.' : undefined),
      rows: [...rows].map(([key, row]) => {
        const estimate = comparison.estimates.get(key)
        const estimated = estimate ? estimate.total.estimated : comparison.partial ? null : 0
        const end = Date.parse(row.date) + day
        const complete = Boolean(data_refreshed_at && end <= Date.parse(data_refreshed_at) && end <= Date.parse(cache.endingAt) && row.date >= dayOf(cache.startingAt))
        const billed = row.billed ?? (complete ? 0 : null)
        const different = complete && !comparison.partial && billed !== null && estimated !== null && Math.abs(billed - estimated) > Math.abs(billed) * 0.1 + 1e-10
        return { ...row, billed, list: row.list ?? (complete ? 0 : null), tokens: row.tokens ?? (complete ? 0 : null), estimated, different }
      }).sort((a, b) => b.date.localeCompare(a.date) || (a.model ?? '').localeCompare(b.model ?? '')),
    }
  }
  return { view, describe, set: (value: string) => ctx.credentials.set(admin, value), unset: () => ctx.credentials.unset(admin) }
}

const keyInput = z.object({ key: z.string().trim().regex(/^sk-ant-admin[A-Za-z0-9_-]+$/).max(1024) })
type Billing = ReturnType<typeof createBilling>
export function billingHandler(billing: Billing, reject: (request: IncomingMessage) => number | undefined, credential = false) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify(value))
    }
    const rejection = reject(request)
    if (rejection !== undefined) return send(rejection, { message: 'Access refused.' })
    try {
      if (!credential && (request.method === 'GET' || request.method === 'POST')) return send(200, await billing.view(request.method === 'POST'))
      if (credential && request.method === 'GET') return send(200, await billing.describe())
      if (credential && request.method === 'DELETE') {
        await billing.unset()
        return send(200, await billing.describe())
      }
      if (credential && request.method === 'POST') {
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return send(415, { message: 'Use application/json.' })
        let size = 0
        const chunks: Buffer[] = []
        for await (const data of request.iterator({ destroyOnReturn: false })) {
          const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
          size += chunk.length
          if (size > 4096) { request.resume(); return send(413, { message: 'The credential input is too large.' }) }
          chunks.push(chunk)
        }
        let body: unknown
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return send(400, { message: 'Enter a valid Anthropic admin key.' }) }
        const parsed = keyInput.safeParse(body)
        if (!parsed.success) return send(400, { message: 'Enter a valid Anthropic admin key.' })
        await billing.set(parsed.data.key)
        return send(200, await billing.describe())
      }
      response.setHeader('Allow', credential ? 'GET, POST, DELETE' : 'GET, POST')
      return send(405, { message: 'Method not allowed.' })
    } catch { return send(503, { message: credential ? 'The credential store is unavailable.' : unavailable }) }
  }
}
