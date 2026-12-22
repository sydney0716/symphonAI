import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { roleDefaults, slotNumber, type RoleSettings, type ModelChoice, type ModelRoute, type PlanLeft, type SlotModel, type SlotModels } from './roles.js'
import { cliModels, cliPlanUsage, isCliProvider, resolveCliModel, type CliProviderId } from './cli-agent.js'
import type { WorkStore } from './store.js'
import type { BoardSnapshot } from './work.js'

import { catalogPrices, type PriceOverride, type Prices } from './usage.js'

export interface Config { roles: Volatile<RoleSettings>; prices: Volatile<{ overrides: PriceOverride[] }> }
const roleSchema = (limit: number) => z.object({
  model: z.union([z.const(''), z.object({ provider: z.string().min(1).required(), model: z.string().min(1).required() })]).default(''),
  limit: z.number().step(1).min(1).max(3).default(limit),
})
const price = z.number().min(0)
const priceOverride = z.object({
  provider: z.string().min(1).required(), model: z.string().min(1).required(),
  prices: z.object({ inputTokens: price, outputTokens: price, cacheReadTokens: price, cacheWriteTokens: price }).required(),
})
export const Config: z<Config> = z.object({
  roles: z.object({ implementer: roleSchema(3) }).default(roleDefaults()).volatile(),
  prices: z.object({ overrides: z.array(priceOverride).default([]) }).default({ overrides: [] }).volatile(),
})

const MAX_SLOTS = 3
const slotModelZod = zod.union([
  zod.literal(''),
  zod.object({ provider: zod.string().min(1), model: zod.string().min(1) }),
])
const slotModelsZod = zod.record(zod.string().regex(/^[1-9]\d*$/u), slotModelZod)

export function roleService(ctx: Context, config: Config, store: WorkStore) {
  ctx.inject(['settings'], scope => { scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber)) })
  const settings = (): RoleSettings => {
    const saved = config.roles.get()
    return { implementer: saved.implementer ?? roleDefaults().implementer }
  }
  const slotModelsFile = dshHomePath('symphonai', 'slot-models.json')
  let lastMade: SlotModels | undefined
  let loadedLastMade = false
  let slotQueue: Promise<unknown> = Promise.resolve()

  const loadLastMade = async (): Promise<SlotModels | undefined> => {
    if (loadedLastMade) return lastMade
    try {
      const raw = await readFile(slotModelsFile, 'utf8')
      lastMade = slotModelsZod.parse(JSON.parse(raw))
    } catch {
      lastMade = undefined
    }
    loadedLastMade = true
    return lastMade
  }

  const saveLastMade = async (models: SlotModels) => {
    await mkdir(dirname(slotModelsFile), { recursive: true, mode: 0o700 })
    const temp = `${slotModelsFile}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify(models) + '\n', { flag: 'wx', mode: 0o600, flush: true })
      await rename(temp, slotModelsFile)
      lastMade = models
      loadedLastMade = true
    } finally {
      await rm(temp, { force: true })
    }
  }

  const resolveSlots = (saved: SlotModels | undefined, defaults: SlotModels | undefined): SlotModels => {
    const fallback = settings().implementer.model
    const resolved: SlotModels = {}
    for (let slot = 1; slot <= MAX_SLOTS; slot++) {
      const key = String(slot)
      resolved[key] = saved?.[key] ?? defaults?.[key] ?? fallback
    }
    return resolved
  }

  const slotModels = async (root: string, snapshot?: Pick<BoardSnapshot, 'slot_models'>): Promise<SlotModels> => {
    const [defaults, saved] = await Promise.all([
      loadLastMade(),
      snapshot ? Promise.resolve(snapshot.slot_models) : store.read(root).then(value => value.slot_models),
    ])
    return resolveSlots(saved, defaults)
  }

  const setSlotModel = (root: string, slot: number, model: SlotModel): Promise<SlotModels> => {
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) throw new Error('Invalid implementer slot.')
    const validModel = slotModelZod.parse(model)
    const run = slotQueue.catch(() => {}).then(async () => {
      const defaults = await loadLastMade()
      const next = await store.transact(root, current => {
        const base = resolveSlots(current.slot_models, defaults)
        const updated = { ...base, [String(slot)]: validModel }
        return { data: { ...current, slot_models: updated }, result: updated }
      })
      await saveLastMade(next)
      return next
    })
    slotQueue = run.catch(() => {})
    return run
  }

  const catalog = async (options?: { planUsage?: boolean; signal?: AbortSignal }): Promise<{
    models: (ModelChoice & { prices?: Prices })[]; partial: boolean; planUsage?: Partial<Record<CliProviderId, PlanLeft>>
  }> => {
    const providers = ctx.llm.listProviders()
    const [results, cli] = await Promise.all([
      Promise.allSettled(providers.map(async provider => (await ctx.llm.listModels(provider.id)).map(model => ({ provider: provider.id, model: model.id, name: model.name, providerName: provider.name, prices: catalogPrices(model) })))),
      cliModels({ signal: options?.signal }),
    ])
    const models = [...results.flatMap(result => result.status === 'fulfilled' ? result.value : []), ...cli.models]
    const partial = results.some(result => result.status === 'rejected') || cli.failed
    if (!options?.planUsage) return { models, partial }
    const cliProviders = cli.models.map(model => model.provider).filter(isCliProvider)
    const planUsage = cliProviders.length ? await cliPlanUsage(cliProviders, options.signal) : {}
    return { models, partial, planUsage }
  }

  return {
    settings,
    slotNumber,
    slotModels,
    setSlotModel,
    catalog,
    async select(choice: ModelRoute, parent: Agent, signal: AbortSignal): Promise<{ agentOptions: AgentOptions; model: ModelChoice }> {
      if (isCliProvider(choice.provider)) {
        const selected = await resolveCliModel(choice.provider, choice.model, signal)
        signal.throwIfAborted()
        if (!ctx.llm.listProviders().some(provider => provider.id === selected.provider)) {
          throw new Error(`${selected.providerName} provider is unavailable.`)
        }
        return {
          agentOptions: { provider: selected.provider, model: selected.model },
          model: selected,
        }
      }
      const parentOptions = parentAgentOptionsForDelegation(parent)
      const directory = await catalog({ signal })
      signal.throwIfAborted()
      const selected = directory.models.find(model => model.provider === choice.provider && model.model === choice.model)
      if (!selected) {
        throw new Error(`Model "${choice.model}" on provider "${choice.provider}" is no longer available.`)
      }
      // The public LLM resolver validates the exact route and applies its own
      // effort defaults, matching the stock tool's child-route preflight.
      const resolved = await ctx.llm.resolveCallConfig({ provider: selected.provider, model: selected.model,
        ...(selected.provider === parentOptions.provider && selected.model === parentOptions.model && parentOptions.reasoningEffort !== undefined ? { reasoningEffort: parentOptions.reasoningEffort } : {}) }, signal)
      signal.throwIfAborted()
      // Re-read availability after the asynchronous preflight: a removed
      // provider must not remain a saved route for a newly started child.
      if (!ctx.llm.listProviders().some(provider => provider.id === selected.provider)) {
        throw new Error(`Provider "${selected.providerName}" is no longer available.`)
      }
      return {
        agentOptions: { provider: selected.provider, model: selected.model, ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }) },
        model: selected,
      }
    },
  }
}
