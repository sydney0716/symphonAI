import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
import { modelKey, type ModelRoute } from './roles.js'
import { builtInPrice, officialPrice, tokenFields } from './prices.js'
import { currentLivePrices, startLivePrices } from './live-prices.js'
import type { BoardSnapshot, Entry } from './work.js'

export { tokenFields } from './prices.js'
export type Prices = Partial<Record<typeof tokenFields[number], number>>
export type PriceOverride = ModelRoute & { prices: Prices }
export type PriceSource = { kind: 'override' | 'catalog' } | { kind: 'built-in'; source: string; as_of: string }
type ModelPrices = { prices: Prices; sources: Partial<Record<typeof tokenFields[number], PriceSource>> }
export type UsageTotal = Required<Prices> & { steps: number; unknownSteps: number; estimated: number | null; priceSources: PriceSource[] }
export type ModelUsage = ModelRoute & UsageTotal
export type RoleModelUsage = ModelUsage & { role: string }
export type LoopUsage = UsageTotal & { byRoleModel: RoleModelUsage[] }
export interface UsageResponse {
  total: UsageTotal
  items: Record<string, UsageTotal>
  loops: Record<string, LoopUsage>
  roles: Record<string, UsageTotal>
  models: ModelUsage[]
}

export function emptyUsage(): UsageTotal {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 0, unknownSteps: 0, estimated: 0, priceSources: [] }
}
export function addUsage(total: UsageTotal, value: UsageTotal): void {
  for (const field of tokenFields) total[field] += value[field]
  total.steps += value.steps
  total.unknownSteps += value.unknownSteps
  total.estimated = total.estimated === null || value.estimated === null ? null : total.estimated + value.estimated
  for (const source of value.priceSources) addPriceSource(total.priceSources, source)
}

function addPriceSource(sources: PriceSource[], source: PriceSource) {
  if (!sources.some(value => value.kind === source.kind &&
    (value.kind !== 'built-in' || source.kind === 'built-in' && value.source === source.source && value.as_of === source.as_of))) {
    sources.push(source)
  }
}

export function catalogPrices(model: unknown): Prices | undefined {
  // Pinned rc.5 has no token price field on the public model listing.
  const raw = (model as { pricing?: Prices } | undefined)?.pricing
  if (!raw) return undefined
  const prices = Object.fromEntries(tokenFields.flatMap(field => {
    const value = raw[field]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? [[field, value]] : []
  }))
  return Object.keys(prices).length ? prices : undefined
}

export type DisplayPriceSource = { kind: 'override' | 'official' | 'OpenRouter' | 'built-in'; source?: string; as_of?: string }
export type DisplayPrices = { prices: Prices; sources: Partial<Record<typeof tokenFields[number], DisplayPriceSource>> }
export type PriceTableRow = ModelRoute & { name: string; providerName: string; prices: Prices; tier?: string }
type LiveLookup = Awaited<ReturnType<ReturnType<typeof currentLivePrices>['lookup']>>

export function priceResolver(live: LiveLookup, overrides: readonly PriceOverride[]) {
  const saved = new Map(overrides.map(row => [modelKey(row), row.prices]))
  return (route: ModelRoute, prompt = 0): DisplayPrices & { tier?: string } => {
    const override = saved.get(modelKey(route))
    const rule = officialPrice(route, prompt)
    const fromRouter = rule ? undefined : live(route)
    const fallback = builtInPrice(route)
    const result: DisplayPrices & { tier?: string } = { prices: {}, sources: {} }
    if (rule?.threshold !== undefined) result.tier = `Higher rates apply ${rule.inclusive ? 'at or above' : 'above'} ${rule.threshold.toLocaleString('en-US')} prompt tokens.`
    for (const field of tokenFields) {
      if (override?.[field] !== undefined) {
        result.prices[field] = override[field]
        result.sources[field] = { kind: 'override' }
        continue
      }
      const quote = rule ?? (fromRouter?.prices[field] !== undefined ? fromRouter : fallback)
      const rate = quote?.prices[field]
      if (rate === undefined || !quote) continue
      result.prices[field] = rate
      result.sources[field] = { kind: rule ? 'official' : quote === fromRouter ? 'OpenRouter' : 'built-in',
        source: quote.source, as_of: quote.as_of }
    }
    return result
  }
}

export async function loadPrices(_ctx: Context, _routes: readonly ModelRoute[], overrides: readonly PriceOverride[]) {
  const lookup = priceResolver(await currentLivePrices().lookup(), overrides)
  return (route: ModelRoute, prompt = 0): ModelPrices => {
    const { prices, sources } = lookup(route, prompt)
    const adapted: ModelPrices['sources'] = {}
    for (const field of tokenFields) {
      const source = sources[field]
      if (!source) continue
      adapted[field] = source.kind === 'built-in' ? { kind: 'built-in', source: source.source!, as_of: source.as_of! }
        : { kind: source.kind === 'override' ? 'override' : 'catalog' }
    }
    return { prices, sources: adapted }
  }
}

export function registerPriceFeed(ctx: Context, _roles: () => readonly ModelRoute[], overrides: () => readonly PriceOverride[]) {
  ctx.effect(startLivePrices)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/prices',
    async resource(request) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) return new Response(null, { status: rejection })
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
      try {
        const selected = new Set(new URL(request.url).searchParams.getAll('provider'))
        const active = ctx.llm.listProviders().filter(provider => selected.has(provider.id))
        const activeIds = new Set(active.map(provider => provider.id))
        const dormant = ctx.llm.listConfigurableProviders().filter(provider =>
          selected.has(provider.provider) && !activeIds.has(provider.provider)
          && provider.settingsNs === 'llm-pi-ai' && provider.declared === false)
        const catalog = [
          ...active.map(provider => ({ ...provider, models: () => ctx.llm.listModels(provider.id) })),
          ...dormant.map(({ provider: id, displayName: name, settingsNs }) => ({
            id, name, models: () => ctx.llm.discoverModels(settingsNs, { provider: id }, request.signal),
          })),
        ]
        const lookup = priceResolver(await currentLivePrices().lookup(), overrides())
        const groups = await Promise.allSettled(catalog.map(async provider => {
          const models = await provider.models()
          return [...new Map(models.map(model => [model.id, model])).values()].flatMap(model => {
            const route = { provider: provider.id, model: model.id }
            const base: PriceTableRow = { ...route, name: model.name ?? model.id, providerName: provider.name, prices: lookup(route).prices }
            const rule = officialPrice(route)
            if (rule?.threshold === undefined) return [base]
            const count = rule.threshold % 1000 === 0 ? `${rule.threshold / 1000}k` : rule.threshold.toLocaleString('en-US')
            const tier = rule.inclusive ? `${count} and up` : `over ${count}`
            const prompt = rule.threshold + (rule.inclusive ? 0 : 1)
            return [base, { ...base, tier, prices: lookup(route, prompt).prices }]
          })
        }))
        const rows = groups.flatMap(group => group.status === 'fulfilled' ? group.value : [])
        if (groups.length && groups.every(group => group.status === 'rejected')) {
          return Response.json({ error: 'Prices are unavailable.' }, { status: 503 })
        }
        return Response.json(rows, { headers: { 'Cache-Control': 'no-store' } })
      } catch { return Response.json({ error: 'Prices are unavailable.' }, { status: 503 }) }
    },
  }))
}

type Event = SessionLogSnapshot['events'][number]
type Assistant = Extract<Event, { type: 'assistant/message' }>
export function promptTokens(event: Assistant) {
  const { inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 } = event.data.usage ?? {}
  return inputTokens + cacheReadTokens + cacheWriteTokens
}

export function stepUsage(event: Assistant, rates: ModelPrices): UsageTotal {
  const value = emptyUsage()
  value.steps = 1
  if (!event.data.usage) return { ...value, unknownSteps: 1, estimated: null }
  if (!Object.keys(rates.prices).length) value.estimated = null
  for (const field of tokenFields) {
    const tokens = event.data.usage[field] ?? 0
    value[field] = tokens
    const price = rates.prices[field]
    const source = rates.sources[field]
    if (tokens && source) addPriceSource(value.priceSources, source)
    if (tokens && price === undefined) value.estimated = null
    else if (value.estimated !== null) value.estimated += tokens * (price ?? 0) / 1_000_000
  }
  return value
}

export const routeFor = (event: Assistant): ModelRoute => {
  const { provider, model } = event.data.message.source
  return { provider, model }
}
export const ownEvents = (log: SessionLogSnapshot) => log.events.slice(log.inheritedEventCount)
export const modelSteps = (log: SessionLogSnapshot) => ownEvents(log).filter(event => event.type === 'assistant/message')
const itemId = (entry: Entry) => entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id ?? entry.id

function childAssignments(log: SessionLogSnapshot, entries: Entry[], root: SessionId) {
  const pending = entries.filter(entry => entry.spec || entry.follow_up || entry.review || entry.question)
  const starts: { seq?: number; time: number; entry: Entry }[] = []
  let firstPrompt = true
  for (const event of ownEvents(log)) {
    if (event.type !== 'user/message') continue
    const source: { kind: string; senderSessionId?: string } = event.data.source
    const initial = source.kind === 'user' && firstPrompt
    if (source.kind === 'user') firstPrompt = false
    if (!initial && !(source.kind === 'agent-message' && source.senderSessionId === root)) continue
    const blocks = event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
    const eligible = pending.filter(entry => (entry.created_at ?? -Infinity) <= event.time)
    const matchesId = (entry: Entry) => {
      const id = entry.spec_id ?? entry.review_id ?? entry.question_id
      return id && blocks.some(text => new RegExp(`^(?:Spec |New spec |Question |Review )${id}(?:[ .·]|$)|^Follow-up to [^\\n]+ \\(${id}\\)\\.`, 'm').test(text))
    }
    const entry = eligible.find(matchesId) ?? eligible.find(entry => {
      const kind = entry.review ? 'review request' : entry.question ? 'question' : 'spec'
      return entry.deliveries?.some(delivery => delivery.kind === kind && blocks.some(text => text.length === delivery.characters))
    }) ?? (initial ? eligible[0] : undefined)
    if (!entry) continue
    pending.splice(pending.indexOf(entry), 1)
    starts.push({ seq: event.seq, time: event.time, entry })
  }
  // Older work may lack delivery measurements. A saved delivery time is the
  // fallback only when the store records that the request was sent.
  for (const entry of pending) {
    if (entry.created_at !== undefined && entry.deliveries?.some(delivery => ['spec', 'question', 'review request'].includes(delivery.kind))) starts.push({ time: entry.created_at, entry })
  }
  return starts.sort((a, b) => a.time - b.time)
}

function leaderWindows(log: SessionLogSnapshot, snapshot: BoardSnapshot) {
  const results = new Map<string, number>()
  const finishes = new Map<string, number>()
  const calls = new Set<string>()
  for (const event of ownEvents(log)) {
    if (event.type === 'tool/call' && event.data.name === 'propose_plan') calls.add(event.data.callId)
    if (event.type === 'tool/result' && calls.has(event.data.message.source.callId)) {
      const text = event.data.message.content[0]
      if (text?.type !== 'text') continue
      try {
        const result = JSON.parse(text.text) as { planId?: string }
        if (typeof result.planId === 'string') results.set(result.planId, event.time)
      } catch { /* a failed tool result does not establish a decision */ }
    }
    if (event.type === 'user/message' && event.data.source.kind === 'symphonai-queue') {
      const block = event.data.content[0]
      const match = block?.type === 'text' && /^(L\d+) (?:finished on |kept on |discarded:|cancelled, )/.exec(block.text)
      if (match && !finishes.has(match[1])) finishes.set(match[1], event.time)
    }
  }
  const plans = snapshot.agents.filter(agent => agent.id === log.session.id).flatMap(agent => agent.entries).filter(entry => entry.plan_id && entry.plan && entry.created_at !== undefined)
  return {
    plans: plans.map(entry => ({ id: entry.plan_id!, start: entry.created_at!, end: results.get(entry.plan_id!) ?? (entry.plan?.decision ? entry.created_at! : Infinity) })),
    loops: (snapshot.loops ?? []).map(loop => {
      const start = results.get(loop.plan_id) ?? snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.loop_id === loop.id)?.created_at
      const pausedAt = loop.state === 'paused' && snapshot.stop?.active ? snapshot.stop.time : undefined
      const end = finishes.get(loop.id) ?? loop.merged?.time ?? pausedAt ?? (['kept', 'discarded', 'cancelled'].includes(loop.state) ? start : Infinity)
      return { id: loop.id, start: start ?? Infinity, end: end ?? Infinity }
    }),
  }
}

export async function conversationUsage(ctx: Context, root: SessionId, snapshot: BoardSnapshot, overrides: readonly PriceOverride[]): Promise<UsageResponse> {
  if (snapshot.error) throw new Error('Work history is unavailable.')
  const leader = await ctx.sessionQuery.readSession(root)
  const owners = new Map(snapshot.agents.map(agent => [agent.id as SessionId, agent]))
  const cataloged = new Set(ownEvents(leader).flatMap(event => event.type === 'subagent/catalog' ? [event.data.childId] : []))
  const childIds = new Set([...owners.keys(), ...cataloged])
  childIds.delete(root)
  const children = await Promise.all([...childIds].map(async id => {
    try { return await ctx.sessionQuery.readSession(id) }
    catch (error) {
      const missing = (error as { code?: string } | null)?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
      const entries = owners.get(id)?.entries ?? []
      const delivered = entries.some(entry => entry.deliveries?.length || entry.report || entry.findings || entry.answer)
      // A saved item may precede activation. It has no usage if there was
      // never a delivery or a published child session.
      if (!missing || cataloged.has(id) || delivered) throw error
      return undefined
    }
  }))
  const logs = [leader, ...children.filter(log => log !== undefined)]
  const price = await loadPrices(ctx, logs.flatMap(log => modelSteps(log).map(routeFor)), overrides)
  const items = new Map(snapshot.agents.flatMap(agent => agent.entries.map(entry => [itemId(entry), emptyUsage()] as const)))
  const roles = new Map<string, UsageTotal>()
  const models = new Map<string, ModelUsage>()
  const windows = leaderWindows(leader, snapshot)
  const planLoops = new Map(snapshot.loops?.map(loop => [loop.plan_id, loop.id]))
  const loops = new Map<string, { total: UsageTotal; rows: Map<string, RoleModelUsage> }>()
  for (const loop of snapshot.loops ?? []) loops.set(loop.id, { total: emptyUsage(), rows: new Map() })
  const total = emptyUsage()
  for (const log of logs) {
    const owner = owners.get(log.session.id)
    const isLeader = log.session.id === root
    const role = log.session.agentPreset ?? owner?.role ?? (isLeader ? 'leader' : 'unknown')
    const starts = isLeader ? [] : childAssignments(log, owner?.entries ?? [], root)
    let delivery = 0
    for (const event of modelSteps(log)) {
      const time = event.time
      while (starts[delivery] && (starts[delivery].seq !== undefined
        ? starts[delivery].seq! < event.seq : starts[delivery].time <= time)) delivery++
      const entry = starts[delivery - 1]?.entry
      const plan = isLeader ? windows.plans.findLast(window => window.start <= time && time < window.end) : undefined
      const loopId = isLeader
        ? plan ? planLoops.get(plan.id) : windows.loops.filter(window => window.start <= time && time < window.end).sort((a, b) => b.start - a.start)[0]?.id
        : entry?.loop_id
      const item = plan?.id ?? (entry ? itemId(entry) : isLeader ? loopId ? `${loopId}:leader` : 'leader' : `${log.session.id}:unassigned`)
      const route = routeFor(event)
      const key = modelKey(route)
      const usage = stepUsage(event, price(route, promptTokens(event)))
      if (!items.has(item)) items.set(item, emptyUsage())
      if (!roles.has(role)) roles.set(role, emptyUsage())
      if (!models.has(key)) models.set(key, { ...route, ...emptyUsage() })
      for (const group of [total, items.get(item)!, roles.get(role)!, models.get(key)!]) addUsage(group, usage)
      const loop = loopId ? loops.get(loopId) : undefined
      if (loop) {
        const row = JSON.stringify([role, key])
        if (!loop.rows.has(row)) loop.rows.set(row, { role, ...route, ...emptyUsage() })
        addUsage(loop.total, usage)
        addUsage(loop.rows.get(row)!, usage)
      }
    }
  }
  return { total, items: Object.fromEntries(items), roles: Object.fromEntries(roles), models: [...models.values()], loops: Object.fromEntries([...loops].map(([id, loop]) => [id, { ...loop.total, byRoleModel: [...loop.rows.values()] }])) }
}
