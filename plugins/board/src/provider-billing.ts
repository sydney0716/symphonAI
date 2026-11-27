import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { matchesKeyHint, ProviderHttpError, readBalance, readCosts, readKeyHints, readKeySpend } from './provider-api.js'
import { billingRef, providerFor, providerIds, providers, type Provider, type ProviderEstimates, type ProviderRow } from './providers.js'
import { addUsage, emptyUsage, loadPrices, modelSteps, promptTokens, registerPriceFeed, routeFor, stepUsage, type PriceOverride } from './usage.js'

const minute = 60000
const hour = 60 * minute
const currency = z.enum(['USD', 'CNY'])
const point = z.object({ at: z.number(), amount: z.number(), currency })
const entry = point.extend({ kind: z.enum(['set', 'top-up']) })
const ledger = z.object({
  entries: z.array(entry).default([]), drops: z.array(point).default([]),
  sample: point.optional(), since: z.number().optional(), team: z.uuid().optional(), keyId: z.string().optional(),
})
const disk = z.partialRecord(z.enum(providerIds), ledger)
type Ledger = z.infer<typeof ledger>
type Charge = Omit<Awaited<ReturnType<typeof readCosts>>, 'month'> & { month?: number }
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

function inferenceReferences(ctx: Context) {
  const sections = ctx.settings?.describe({ redactSecrets: true }) ?? []
  return new Map((ctx.llm?.listConfigurableProviders() ?? []).map(profile => {
    let route: unknown = sections.find(section => section.ns === profile.settingsNs)?.value
    for (const field of profile.settingsPath) {
      route = route && typeof route === 'object' && Object.hasOwn(route, field) ? (route as Record<string, unknown>)[field] : undefined
    }
    const ref = (route as { apiKeyEnv?: unknown } | undefined)?.apiKeyEnv
    const names = profile.provider === 'deepseek-account' ? [] : typeof ref === 'string' ? [ref]
      : profile.nativeAuth?.oauth && !profile.nativeAuth.env.length ? []
      : [profile.provider === 'deepseek-official' ? 'DEEPSEEK_API_KEY'
        : profile.provider === 'moonshotai' ? 'MOONSHOT_API_KEY'
        : profile.provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_API_KEY',
      ...(profile.nativeAuth?.env ?? []).filter(name => /(?:_API_KEY|_AUTH_TOKEN)$/u.test(name) ||
        ['AWS_BEARER_TOKEN_BEDROCK', 'HF_TOKEN', 'COPILOT_GITHUB_TOKEN'].includes(name))]
    return [profile.provider, names]
  }))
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
  const choices = new Map<Provider, { id: string; name: string }[]>()
  const inferenceRevisions = new Map<Provider, string>()
  const attributionErrors = new Map<Provider, string>()
  let managedByHub = process.env.SYMPHONAI_BILLING_MANAGED === '1'
  let ledgerModified: number | undefined
  const reloadLedger = async () => {
    await queue
    const info = await stat(file).catch(() => undefined)
    if (!info) { state = {}; ledgerModified = undefined; return }
    if (info.mtimeMs === ledgerModified) return
    const parsed = disk.safeParse(JSON.parse(await readFile(file, 'utf8')))
    if (!parsed.success) throw new Error('Invalid billing ledger.')
    state = parsed.data
    ledgerModified = info.mtimeMs
  }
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
  type InferenceKey = { kind: 'ref' | 'record'; name: string }
  const inferenceKey = async (id: Provider): Promise<InferenceKey | undefined> => {
    const routes = inferenceReferences(ctx)
    const priority = id === 'deepseek' ? ['deepseek-official', id] : id === 'moonshot' ? ['moonshotai', 'moonshotai-cn', id] : [id]
    const names = [...new Set([...priority.flatMap(route => routes.get(route) ?? []), ...providers[id].apiKeys])]
    const refs = await Promise.all(names.map(async name => ({ name, info: await ctx.credentials.describe(credentialRef(name)) })))
    const ref = refs.find(row => row.info.configured)
    if (ref) return { kind: 'ref', name: ref.name }
    const records = await Promise.all(priority.map(async name => ({
      name, info: await ctx.credentials.describeRecord(credentialKey('llm-pi-ai', name)),
    })))
    const record = records.find(row => row.info.configured && row.info.kind === 'api-key')
    if (record) return { kind: 'record', name: record.name }
  }
  const metadata = async (id: Provider) => {
    const keyName = billingRef(id)
    const [api, billing] = await Promise.all([
      inferenceKey(id),
      keyName && !managedByHub ? ctx.credentials.describe(credentialRef(keyName)) : undefined,
    ])
    return { api, managed: !!billing?.configured && billing.source === 'file' }
  }
  const readInference = async (api?: InferenceKey) => {
    if (api?.kind === 'ref') return (await ctx.credentials.resolve(credentialRef(api.name)))?.value
    if (api) {
      const record = await ctx.credentials.readRecord(credentialKey('llm-pi-ai', api.name))
      if (record?.kind === 'api-key') return record.key
    }
  }
  const refreshXaiBalance = (now: number, interval: number, force: boolean) => {
    if (xaiBalanceRequest) return xaiBalanceRequest
    if (!force && now - xaiBalanceAttempt < interval) return
    xaiBalanceRequest = (async () => {
      await queue
      const team = state.xai?.team
      if (!team || managedByHub) return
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
        let report = state[id] ?? emptyLedger()
        if (isBalanceProvider(id)) {
          if (!api) return
          const secret = await readInference(api)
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
          const inference = await readInference(api)
          const revision = inference ? createHash('sha256').update(inference).digest('hex') : ''
          const previous = inferenceRevisions.get(id)
          inferenceRevisions.set(id, revision)
          if (previous !== undefined && previous !== revision && report.keyId) {
            await transaction(id, current => ({ ...current, keyId: undefined }))
            report = state[id] ?? emptyLedger()
          }
          const month = firstOfMonth(now)
          lastAttempt.set(id, now)
          if (id === 'xai') await refreshXaiBalance(now, interval, force)
          const since = id !== 'xai' || xaiManual ? anchor(report)?.at : undefined
          const account = since !== undefined ? readCosts(fetcher, id, secret.value, report.team, month, since, now, timeout) : undefined
          const attributed = async () => {
            attributionErrors.delete(id)
            choices.delete(id)
            if (!inference) { attributionErrors.set(id, 'Add an API key to see its spend.'); return }
            let keyId = report.keyId
            if (!keyId) {
              const keys = await readKeyHints(fetcher, id, secret.value, report.team, timeout)
              const matches = [...new Set(keys.filter(row => matchesKeyHint(inference, row.hint)).map(row => row.id))]
              if (matches.length !== 1) {
                choices.set(id, [...new Map(keys.map(row => [row.id, {
                  id: row.id, name: row.name && !row.name.includes(inference) && !row.name.includes(secret.value) ? row.name : row.id,
                }])).values()])
                attributionErrors.set(id, keys.length ? 'Choose the API key in Edit billing key.' : 'The billing key could not list any API keys.')
                return
              }
              keyId = matches[0]
              await transaction(id, current => ({ ...current, keyId }))
            }
            return readKeySpend(fetcher, id, secret.value, report.team, keyId, month, now, timeout)
          }
          const [manual, billed] = await Promise.allSettled([account, attributed()])
          if (billed.status === 'rejected') {
            attributionErrors.set(id, 'Billed API key spend is unavailable. Check the billing key permissions.')
          }
          spend.set(id, { time: now, month, entry: since, charge: {
            ...(manual.status === 'fulfilled' ? manual.value : undefined),
            month: billed.status === 'fulfilled' ? billed.value?.month : undefined,
            refreshedAt: billed.status === 'fulfilled' ? billed.value?.refreshedAt : undefined,
          } })
          if (manual.status === 'rejected') throw manual.reason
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
    if (managedByHub) return []
    const now = Date.now(), month = firstOfMonth(now)
    await reloadLedger()
    const credentials = await Promise.all(providerIds.map(async id => [id, await metadata(id)] as const))
    const chosen = credentials.filter(([id, key]) => key.api || key.managed || state[id]?.entries.length)
    await Promise.all(chosen.map(([id]) => refresh(id, now, id === force)))
    return chosen.map(([id, { managed }]): ProviderRow => {
      const report = state[id] ?? emptyLedger()
      const observed = report.sample
      const observationCurrency = observed?.currency
      const manualBalance = !isBalanceProvider(id) && (id !== 'xai' || xaiManual)
      const manual = id !== 'xai' || xaiManual ? anchor(report) : undefined
      const error = [status.get(id), attributionErrors.get(id), id === 'xai' ? xaiBalanceError : undefined].filter(Boolean).join(' · ') || undefined
      const current = managed ? spend.get(id) : undefined
      const charge = current?.charge
      let spent: ProviderRow['spent']
      let balance: ProviderRow['balance'] = id === 'xai' && managed ? xaiPrepaid : undefined
      let note: string | undefined
      if (isBalanceProvider(id) && observed) {
        spent = { currency: observed.currency, amount: report.drops.reduce((sum, row) =>
          row.currency === observationCurrency && row.at >= Math.max(month, report.since ?? 0) ? sum + row.amount : sum, 0),
        since: report.since, source: 'balance' }
        if (!error) balance = { ...observed, source: 'provider' }
      } else if (current && charge?.month !== undefined && current.month === month) {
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
      return { id, billingKey: managed, manualBalance, team: report.team, balance, spent, keyId: report.keyId, keyChoices: choices.get(id),
        refreshedAt: charge ? charge.refreshedAt : undefined, note, error }
    })
  }

  const operate = async (body: z.infer<typeof action>) => {
    const { id } = body
    if (managedByHub) throw new Error('Managed by Home.')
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
      lastAttempt.delete(id)
      return
    }
    const key = billingRef(id)
    if (body.action === 'api-key-changed' || body.action === 'track-key') {
      if (body.action === 'track-key' && (!key || !choices.get(id)?.some(choice => choice.id === body.keyId))) {
        throw new Error('Choose a listed API key.')
      }
      if (key) await transaction(id, current => ({ ...current, keyId: body.action === 'track-key' ? body.keyId : undefined }))
      inferenceRevisions.delete(id)
      spend.delete(id)
      lastAttempt.delete(id)
      return
    }
    if (!key) throw new Error('No billing key is required.')
    if (body.action === 'remove-key') {
      await ctx.credentials.unset(credentialRef(key))
    } else if (body.action === 'set-key') {
      if (id === 'anthropic' && !/^sk-ant-admin[A-Za-z0-9_-]+$/.test(body.key ?? '') ||
        id === 'openai' && !/^sk-admin-[A-Za-z0-9_-]+$/.test(body.key ?? '') ||
        id === 'xai' && (!body.team || !body.key && !(await metadata(id)).managed)) {
        throw new Error('Enter a valid billing key and team where required.')
      }
      if (id === 'xai') await transaction(id, current => ({ ...current, team: body.team }))
      if (body.key) await ctx.credentials.set(credentialRef(key), body.key)
    }
    await transaction(id, current => ({ ...current, keyId: undefined }))
    choices.delete(id)
    attributionErrors.delete(id)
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
    rows, operate, monthlyEstimate, setManaged: (value: boolean) => { managedByHub = value },
    background: () => {
      if (managedByHub) return Promise.resolve([])
      const now = Date.now()
      return Promise.all([...providerIds.filter(isBalanceProvider).map(id => refresh(id, now, false, hour)),
        refreshXaiBalance(now, hour, false)])
    },
  }
}

const identifier = z.enum(providerIds)
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('refresh'), id: identifier }),
  z.object({ action: z.literal('api-key-changed'), id: identifier }),
  z.object({ action: z.literal('track-key'), id: identifier, keyId: z.string().min(1).max(256) }),
  z.object({ action: z.literal('balance'), id: identifier, amount: z.number().nonnegative().max(1e9), currency }),
  z.object({ action: z.literal('top-up'), id: identifier, amount: z.number().positive().max(1e9), currency }),
  z.object({ action: z.literal('remove-key'), id: identifier }),
  z.object({ action: z.literal('set-key'), id: identifier, key: z.string().regex(/^[A-Za-z0-9_-]{8,1024}$/).optional(), team: z.uuid().optional() }),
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
  const credentialEpoch = randomUUID()
  let credentialRevision = 0
  ctx.on('credentials/reference-updated', () => { credentialRevision++ })
  registerPriceFeed(ctx, () => Object.values(ctx.symphonaiBoard.roles.settings()).flatMap(role => role.model || []), overrides)
  ctx.effect(() => {
    const update = () => { void billing.background() }
    const timer = setInterval(update, hour).unref()
    update()
    return () => clearInterval(timer)
  })
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/provider-keys',
    async handler(request, response) {
      const send = (value: unknown, status = 200) => {
        response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        response.end(JSON.stringify(value))
      }
      const denied = ctx.connection.requestRejection(request)
      if (denied !== undefined) return send({}, denied)
      try {
        const directory = ctx.llm.listConfigurableProviders()
        const refs = inferenceReferences(ctx)
        const views = ctx.settings.describe({ redactSecrets: true })
        const available = await Promise.all(directory.map(async profile => {
          const section = views.find(row => row.ns === profile.settingsNs)
          const candidates = refs.get(profile.provider) ?? []
          const described = await Promise.all(candidates.map(async name => ({
            name, info: await ctx.credentials.describe(credentialRef(name)),
          })))
          const selected = described.find(row => row.info.configured) ?? described[0]
          const profileValue = profile.settingsPath.reduce<unknown>((value, field) =>
            value && typeof value === 'object' && Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined, section?.value)
          return { id: profile.provider, name: profile.displayName, ref: selected?.name,
            credential: selected && { configured: selected.info.configured, writable: selected.info.writable, source: selected.info.source },
            priceConfigured: described.some(row => row.info.configured), profile, revision: section?.revision,
            needsProfile: !!section && profile.settingsNs === 'llm-pi-ai' && !(profileValue as { apiKeyEnv?: string } | undefined)?.apiKeyEnv }
        }))
        if (request.method === 'GET') {
          const rows = ctx.llm.listProviders().filter(row => !available.some(item => item.id === row.id))
            .map(row => ({ id: row.id, name: row.name, needsProfile: false, priceConfigured: false }))
          return send([...available, ...rows])
        }
        if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json') return send({}, 405)
        const chunks: Buffer[] = []
        let size = 0
        for await (const data of request.iterator({ destroyOnReturn: false })) {
          const chunk = Buffer.from(data)
          size += chunk.length
          if (size > 8192) { request.resume(); return send({}, 413) }
          chunks.push(chunk)
        }
        const body = z.object({ id: z.string(), ref: z.string(), value: z.string().min(1).max(4096).optional() })
          .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        const provider = available.find(row => row.id === body.id && row.ref === body.ref)
        if (!provider?.credential?.writable) return send({}, 400)
        if (body.value !== undefined && provider.needsProfile && provider.revision !== undefined) {
          await ctx.settings.mutate(provider.profile.settingsNs, [
            { op: 'set', path: [...provider.profile.settingsPath, 'apiKeyEnv'], value: body.ref },
          ], provider.revision)
        }
        if (body.value === undefined) await ctx.credentials.unset(credentialRef(body.ref))
        else await ctx.credentials.set(credentialRef(body.ref), body.value)
        const id = providerFor(body.id)
        if (id) await billing.operate({ action: 'api-key-changed', id })
        return send({})
      } catch { return send({ error: 'Provider credentials are unavailable.' }, 503) }
    },
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/billing-owner',
    async handler(request, response) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined || request.method !== 'POST') { response.writeHead(rejection ?? 405).end(); return }
      const managed = new URL(request.url ?? '/', 'http://localhost').searchParams.get('managed') === 'true'
      billing.setManaged(managed)
      process.env.SYMPHONAI_BILLING_MANAGED = managed ? '1' : '0'
      response.writeHead(204).end()
    },
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/inference-references',
    async resource(request) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) return new Response(null, { status: rejection })
      const names = [...new Set([...providerIds.flatMap(id => [...providers[id].apiKeys]),
        ...[...inferenceReferences(ctx).values()].flat()])]
      const revision = new URL(request.url ?? '/', 'http://localhost').searchParams.has('revision')
      return Response.json(revision ? { names, revision: credentialEpoch + ':' + credentialRevision } : names, { headers: { 'Cache-Control': 'no-store' } })
    },
  }))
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
