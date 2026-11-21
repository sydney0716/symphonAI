import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent'
import z from '@deepseek-ai/schemastery'
import { roleDefaults, type RoleSettings, type Role, type ModelChoice } from './roles.js'

import { catalogPrices, type PriceOverride, type Prices } from './usage.js'

export interface Config { roles: Volatile<RoleSettings>; prices: Volatile<{ overrides: PriceOverride[] }>; billing: Volatile<{ apiKeyId: string }> }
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
  roles: z.object({ implementer: roleSchema(3), explorer: roleSchema(1), reviewer: roleSchema(1) }).default(roleDefaults()).volatile(),
  prices: z.object({ overrides: z.array(priceOverride).default([]) }).default({ overrides: [] }).volatile(),
  billing: z.object({ apiKeyId: z.string().pattern(/^(?:apikey_[A-Za-z0-9_-]{1,120})?$/).default('') }).default({ apiKeyId: '' }).volatile(),
})

export function roleService(ctx: Context, config: Config) {
  ctx.inject(['settings'], scope => { scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber)) })
  const settings = (): RoleSettings => { const saved = config.roles.get(); return { implementer: saved.implementer, explorer: saved.explorer, reviewer: saved.reviewer } }
  const catalog = async (): Promise<{ models: (ModelChoice & { prices?: Prices })[]; partial: boolean }> => {
    const providers = ctx.llm.listProviders()
    const results = await Promise.allSettled(providers.map(async provider => (await ctx.llm.listModels(provider.id)).map(model => ({ provider: provider.id, model: model.id, name: model.name, providerName: provider.name, prices: catalogPrices(model) }))))
    return { models: results.flatMap(result => result.status === 'fulfilled' ? result.value : []), partial: results.some(result => result.status === 'rejected') }
  }
  return {
    settings,
    catalog,
    async select(role: Role, parent: Agent, signal: AbortSignal): Promise<{ agentOptions?: AgentOptions; model?: ModelChoice }> {
      const choice = settings()[role].model
      const parentOptions = parentAgentOptionsForDelegation(parent)
      const directory = await catalog()
      signal.throwIfAborted()
      const selected = choice === '' ? undefined : directory.models.find(model => model.provider === choice.provider && model.model === choice.model)
      if (selected) {
        // The public LLM resolver validates the exact route and applies its own
        // effort defaults, matching the stock tool's child-route preflight.
        const resolved = await ctx.llm.resolveCallConfig({ provider: selected.provider, model: selected.model,
          ...(selected.provider === parentOptions.provider && selected.model === parentOptions.model && parentOptions.reasoningEffort !== undefined ? { reasoningEffort: parentOptions.reasoningEffort } : {}) }, signal)
        signal.throwIfAborted()
        // Re-read availability after the asynchronous preflight: a removed
        // provider must not remain a saved route for a newly started child.
        if (ctx.llm.listProviders().some(provider => provider.id === selected.provider)) return {
          agentOptions: { provider: selected.provider, model: selected.model, ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }) }, model: selected,
        }
      }
      const inherited = directory.models.find(model => model.provider === parentOptions.provider && model.model === parentOptions.model)
      return { model: inherited ?? (parentOptions.provider && parentOptions.model ? { provider: parentOptions.provider, model: parentOptions.model, name: parentOptions.model, providerName: parentOptions.provider } : undefined) }
    },
  }
}
