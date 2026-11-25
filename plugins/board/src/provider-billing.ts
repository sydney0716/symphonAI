import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { ProviderHttpError, readBalance, readCosts } from './provider-api.js'
import { billingRef, providerFor, providerIds, providers, type Provider, type ProviderEstimates, type ProviderRow } from './providers.js'
import { addUsage, emptyUsage, loadPrices, modelSteps, promptTokens, registerPriceFeed, routeFor, stepUsage, type PriceOverride } from './usage.js'

const minute = 60000
const hour = 60 * minute
const currency = z.enum(['USD', 'CNY'])
const point = z.object({ at: z.number(), amount: z.number(), currency })
const entry = point.extend({ kind: z.enum(['set', 'top-up']) })
const ledger = z.object({
  entries: z.array(entry).default([]), drops: z.array(point).default([]),
  sample: point.optional(), since: z.number().optional(), team: z.uuid().optional(),
})
const disk = z.partialRecord(z.enum(providerIds), ledger)
type Ledger = z.infer<typeof ledger>
type Charge = Awaited<ReturnType<typeof readCosts>>
type Current = { time: number; month: number; entry?: number; charge: Charge }
const firstOfMonth = (now: number) => {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
}
const unknownEstimates = () => Object.fromEntries(providerIds.map(id => [id, null])) as Record<Provider, null>
const emptyLedger = (): Ledger => ({ entries: [], drops: [] })
const anchor = (data: Ledger) => data.entries.findLast(item => item.kind === 'set') ?? data.entries[0]
const isBalanceProvider = (id: Provider): id is 'deepseek' | 'moonshot' => id === 'deepseek' || id === 'moonshot'

export async function estimateProviders(ctx: Context, overrides: readonly PriceOverride[], month: number) {
  const readPrice = await loadPrices(ctx, [], overrides)
  const totals = new Map(providerIds.map(id => [id, emptyUsage()]))
  const sessions = await ctx.sessionQuery.listSessions()
  const ids = [...new Set(sessions.map(session => session.header.id))]
  const now = Date.now()
  let partial = false
  for (let index = 0; index < ids.length; index += 8) {
    await Promise.all(ids.slice(index, index + 8).map(async id => {
      const log = await ctx.sessionQuery.readSession(id).catch(() => { partial = true; return undefined })
      if (!log) return
      for (const event of modelSteps(log)) {
        if (event.time < month || event.time > now) continue
        const route = routeFor(event)
        const provider = providerFor(route.provider)
        if (provider) addUsage(totals.get(provider)!, stepUsage(event, readPrice(route, promptTokens(event))))
      }
    }))
  }
  return { amounts: Object.fromEntries([...totals].map(([id, total]) => [id, total.estimated])) as Record<Provider, number | null>, partial }
}

const xaiPrepaidResponse = z.object({
  total: z.object({ val: z.string().regex(/^-?\d+$/).max(16) }).nullish(),
})
async function readXaiPrepaid(fetcher: typeof fetch, team: string, key: string, signal: AbortSignal) {
  const url = new URL(`https://management-api.x.ai/v1/billing/teams/${encodeURIComponent(team)}/prepaid/balance`)
  const response = await fetcher(url, { redirect: 'error', signal, headers: { Authorization: `Bearer ${key}` } })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new ProviderHttpError(response.status)
  }
  const { total } = xaiPrepaidResponse.parse(await response.json())
  if (!total) return
  const cents = Number(total.val)
  if (!Number.isSafeInteger(cents)) throw new Error('Invalid prepaid total')
  // xAI records credits as negative integer cents in its billing ledger.
  return { amount: cents === 0 ? 0 : -cents / 100, currency: 'USD', at: Date.now(), source: 'provider' } as const
}

export function createProviderBilling(ctx: Context, overrides: () => readonly PriceOverride[], fetcher: typeof fetch = fetch,
  file = dshHomePath('symphonai', 'billing', 'providers.json')) {
  const initial = readFile(file, 'utf8').then(data => disk.parse(JSON.parse(data))).catch(() => ({} as z.infer<typeof disk>))
  let state: z.infer<typeof disk> = {}
  let queue = initial.then(data => { state = data })
  let xaiPrepaid: Awaited<ReturnType<typeof readXaiPrepaid>>
  let xaiManual = false
  let xaiBalanceError: string | undefined
  let xaiBalanceAttempt = 0
  let xaiBalanceRequest: Promise<void> | undefined
  const status = new Map<Provider, string>()
  const spend = new Map<Provider, Current>()
  const lastAttempt = new Map<Provider, number>()
  const running = new Map<Provider, Promise<void>>()
  let estimate: { at: number; month: number; prices: string; result: ReturnType<typeof estimateProviders> } | undefined
  const transaction = (id: Provider, update: (current: Ledger) => Ledger) => {
    const work = queue.then(async () => {
      const next = { ...state, [id]: update(state[id] ?? emptyLedger()) }
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const temp = file + '.' + randomUUID()
      try {
        await writeFile(temp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx', flush: true })
        await rename(temp, file)
        state = next
      } finally { await rm(temp, { force: true }) }
    })
    queue = work.catch(() => {})
    return work
  }
  type InferenceKey = { kind: 'ref' | 'record'; name: string; copyable: boolean }
  const inferenceKey = async (id: Provider): Promise<InferenceKey | undefined> => {
    const names = providers[id].apiKeys
    const refs = await Promise.all(names.map(async name => ({ name, info: await ctx.credentials.describe(credentialRef(name)) })))
    const ref = refs.find(row => row.info.configured)
    if (ref) return { kind: 'ref', name: ref.name, copyable: refs.some(row => row.info.configured && row.info.source === 'file') }
    const routes = id === 'moonshot' ? ['moonshotai', 'moonshotai-cn'] : [id]
    const records = await Promise.all(routes.map(async name => ({
      name, info: await ctx.credentials.describeRecord(credentialKey('llm-pi-ai', name)),
    })))
    const record = records.find(row => row.info.configured && row.info.kind === 'api-key')
    if (record) return { kind: 'record', name: record.name, copyable: false }
  }
  const metadata = async (id: Provider) => {
    const keyName = billingRef(id)
    const [api, billing] = await Promise.all([
      inferenceKey(id),
      keyName ? ctx.credentials.describe(credentialRef(keyName)) : undefined,
    ])
    return { api, managed: !!billing?.configured && billing.source === 'file' }
  }
  const refreshXaiBalance = (now: number, interval: number, force: boolean) => {
    if (xaiBalanceRequest) return xaiBalanceRequest
    if (!force && now - xaiBalanceAttempt < interval) return
    xaiBalanceRequest = (async () => {
      await queue
      const team = state.xai?.team
      if (!team) return
      try {
        const secret = await ctx.credentials.resolve(credentialRef(billingRef('xai')!))
        if (secret?.source !== 'file') return
        xaiBalanceAttempt = now
        xaiPrepaid = await readXaiPrepaid(fetcher, team, secret.value, AbortSignal.timeout(12000))
        xaiManual = xaiPrepaid === undefined
        xaiBalanceError = undefined
      } catch (error) {
        xaiBalanceError = `xAI balance unavailable${error instanceof ProviderHttpError ? ': ' + error.status : '.'}`
      }
    })().finally(() => { xaiBalanceRequest = undefined })
    return xaiBalanceRequest
  }
  const refresh = async (id: Provider, now: number, force = false, interval = 15 * minute) => {
    const current = running.get(id)
    if (current) return current
    if (!force && now - (lastAttempt.get(id) ?? 0) < interval) return
    const task = (async () => {
      await queue
      try {
        const { api, managed } = await metadata(id)
        const timeout = AbortSignal.timeout(25000)
        const report = state[id] ?? emptyLedger()
        if (isBalanceProvider(id)) {
          if (!api) return
          const secret = api.kind === 'ref' ? (await ctx.credentials.resolve(credentialRef(api.name)))?.value
            : await ctx.credentials.readRecord(credentialKey('llm-pi-ai', api.name)).then(record => record?.kind === 'api-key' ? record.key : undefined)
          if (!secret) return
          const name = api.name === 'moonshotai-cn' ? 'MOONSHOT_CN_API_KEY' : api.name
          lastAttempt.set(id, now)
          const value = await readBalance(fetcher, id, secret, name, timeout)
          await transaction(id, previous => {
            const at = Date.now()
            const comparable = previous.sample?.currency === value.currency
            const decline = comparable ? previous.sample!.amount - value.amount : 0
            return { ...previous, sample: { ...value, at }, since: comparable ? previous.since ?? at : at,
              drops: [...previous.drops, ...(decline > 0 ? [{ at, amount: decline, currency: value.currency }] : [])] }
          })
        } else {
          if (!managed || id === 'xai' && !report.team) return
          const secret = await ctx.credentials.resolve(credentialRef(billingRef(id)!))
          if (secret?.source !== 'file') return
          const month = firstOfMonth(now)
          lastAttempt.set(id, now)
          if (id === 'xai') await refreshXaiBalance(now, interval, force)
          const since = id !== 'xai' || xaiManual ? anchor(report)?.at : undefined
          const charge = await readCosts(fetcher, id, secret.value, report.team, month, since, now, timeout)
          spend.set(id, { time: now, month, entry: since, charge })
        }
        status.delete(id)
      } catch (error) {
        status.set(id, `${providers[id].name} ${isBalanceProvider(id) ? 'balance' : 'costs'} unavailable${error instanceof ProviderHttpError ? ': ' + error.status : '.'}`)
      }
    })().finally(() => running.delete(id))
    running.set(id, task)
    return task
  }

  const monthlyEstimate = async (now = Date.now()): Promise<ProviderEstimates> => {
    const month = firstOfMonth(now)
    const priceOverrides = overrides()
    const prices = JSON.stringify(priceOverrides)
    if (!estimate || estimate.month !== month || estimate.prices !== prices || now - estimate.at > minute) {
      estimate = { at: now, month, prices, result: estimateProviders(ctx, priceOverrides, month).catch(() => ({ amounts: unknownEstimates(), partial: true })) }
    }
    return { month, ...await estimate.result }
  }

  const rows = async (force?: Provider) => {
    const now = Date.now(), month = firstOfMonth(now)
    await queue
    const credentials = await Promise.all(providerIds.map(async id => [id, await metadata(id)] as const))
    const chosen = credentials.filter(([id, key]) => key.api || key.managed || state[id]?.entries.length)
    const [, local] = await Promise.all([Promise.all(chosen.map(([id]) => refresh(id, now, id === force))), monthlyEstimate(now)])
    return chosen.map(([id, { api, managed }]): ProviderRow => {
      const report = state[id] ?? emptyLedger()
      const observed = report.sample
      const observationCurrency = observed?.currency
      const manualBalance = id !== 'xai' || xaiManual
      const manual = manualBalance ? anchor(report) : undefined
      const error = [status.get(id), id === 'xai' ? xaiBalanceError : undefined].filter(Boolean).join(' · ') || undefined
      const current = managed && spend.get(id)
      const charge = current && current.charge
      let spent: ProviderRow['spent']
      let balance: ProviderRow['balance'] = id === 'xai' && managed ? xaiPrepaid : undefined
      let note = local.partial ? 'Some session estimates are unavailable.' : undefined
      if (isBalanceProvider(id) && observed) {
        spent = { currency: observed.currency, amount: report.drops.reduce((sum, row) =>
          row.currency === observationCurrency && row.at >= Math.max(month, report.since ?? 0) ? sum + row.amount : sum, 0),
        since: report.since, source: 'balance' }
        if (!error) balance = { ...observed, source: 'provider' }
      } else if (current && charge && current.month === month) {
        spent = { currency: 'USD', amount: charge.month, source: 'billed' }
      }
      if (!balance && manual) {
        const topUps = report.entries.reduce((sum, row) => row.kind === 'top-up' && row !== manual &&
          row.currency === manual.currency && row.at >= manual.at ? sum + row.amount : sum, 0)
        const deduction = isBalanceProvider(id) ? report.drops.reduce((sum, row) =>
          row.currency === manual.currency && row.at >= manual.at ? sum + row.amount : sum, 0)
          : current && charge && current.entry === manual.at ? charge.sinceEntry : undefined
        balance = { amount: manual.amount + topUps - (deduction ?? 0), currency: manual.currency, at: manual.at, source: 'entry' }
        note = (current && charge && charge.note) || (deduction === undefined ? 'Balance is waiting for billed usage.' : note)
      }
      return { id, copyable: api?.copyable === true, billingKey: managed, manualBalance, team: report.team, balance, spent,
        refreshedAt: charge ? charge.refreshedAt : undefined, estimate: local.amounts?.[id] ?? null, note, error }
    })
  }

  const operate = async (body: z.infer<typeof action>) => {
    const { id } = body
    if (body.action === 'refresh') { await refresh(id, Date.now(), true); return }
    await running.get(id)
    if (id === 'xai') await xaiBalanceRequest
    if (body.action === 'balance' || body.action === 'top-up') {
      if (id === 'xai' && !xaiManual) throw new Error('xAI provides its prepaid balance.')
      const at = Date.now()
      await transaction(id, current => ({
        ...current,
        entries: [...current.entries, { at, amount: body.amount, currency: body.currency, kind: body.action === 'balance' ? 'set' : 'top-up' }],
      }))
      return
    }
    const key = billingRef(id)
    if (!key) throw new Error('No billing key is required.')
    if (body.action === 'remove-key') {
      await ctx.credentials.unset(credentialRef(key))
    } else if (body.action === 'set-key') {
      if (id === 'anthropic' && !/^sk-ant-admin[A-Za-z0-9_-]+$/.test(body.key) ||
        id === 'openai' && !/^sk-admin-[A-Za-z0-9_-]+$/.test(body.key) ||
        id === 'xai' && !body.team) throw new Error('Enter a valid billing key and team where required.')
      if (id === 'xai') await transaction(id, current => ({ ...current, team: body.team }))
      await ctx.credentials.set(credentialRef(key), body.key)
    }
    if (id === 'xai') {
      xaiPrepaid = undefined
      xaiManual = false
      xaiBalanceError = undefined
      xaiBalanceAttempt = 0
    }
    spend.delete(id)
    status.delete(id)
    lastAttempt.delete(id)
  }
  return {
    rows, operate, monthlyEstimate,
    background: () => {
      const now = Date.now()
      return Promise.all([...providerIds.filter(isBalanceProvider).map(id => refresh(id, now, false, hour)),
        refreshXaiBalance(now, hour, false)])
    },
  }
}

const identifier = z.enum(providerIds)
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('refresh'), id: identifier }),
  z.object({ action: z.literal('balance'), id: identifier, amount: z.number().nonnegative().max(1e9), currency }),
  z.object({ action: z.literal('top-up'), id: identifier, amount: z.number().positive().max(1e9), currency }),
  z.object({ action: z.literal('remove-key'), id: identifier }),
  z.object({ action: z.literal('set-key'), id: identifier, key: z.string().regex(/^[A-Za-z0-9_-]{8,1024}$/), team: z.uuid().optional() }),
])

async function readAction(request: IncomingMessage) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const data of request.iterator({ destroyOnReturn: false })) {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
      size += chunk.length
      if (size > 4096) { request.resume(); return }
      chunks.push(chunk)
    }
    const parsed = action.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    return parsed.success ? parsed.data : undefined
  } catch { return undefined }
}

export function registerProviderBilling(ctx: Context, overrides: () => readonly PriceOverride[]) {
  const billing = createProviderBilling(ctx, overrides)
  registerPriceFeed(ctx, () => Object.values(ctx.symphonaiBoard.roles.settings()).flatMap(role => role.model || []), overrides)
  ctx.effect(() => {
    const update = () => { void billing.background() }
    const timer = setInterval(update, hour).unref()
    update()
    return () => clearInterval(timer)
  })
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/provider-estimates',
    async resource(request) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) return new Response(null, { status: rejection })
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
      return Response.json(await billing.monthlyEstimate(), { headers: { 'Cache-Control': 'no-store' } })
    },
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/providers',
    async handler(request, response) {
      const rejection = ctx.connection.requestRejection(request)
      const send = (value: unknown, status = 200) => {
        response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        response.end(JSON.stringify(value))
      }
      if (rejection !== undefined) return send({ error: 'Access refused.' }, rejection)
      try {
        if (request.method === 'GET') return send(await billing.rows())
        if (request.method !== 'POST') {
          response.setHeader('Allow', 'GET, POST')
          return send({ error: 'Method not allowed.' }, 405)
        }
        const body = await readAction(request)
        if (!body) return send({ error: 'Enter valid provider settings.' }, 400)
        await billing.operate(body)
        return send(await billing.rows())
      } catch { return send({ error: 'Provider settings are unavailable.' }, 503) }
    },
  }))
}
