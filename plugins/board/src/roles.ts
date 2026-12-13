export const roles = ['implementer', 'reviewer'] as const
export type Role = typeof roles[number]
export type ModelRoute = { provider: string; model: string }
export type RoleSetting = { model: '' | ModelRoute; limit: number }
export type RoleSettings = Record<Role, RoleSetting>
export interface ModelChoice extends ModelRoute { name: string; providerName: string }
export const roleDefaults = (): RoleSettings => ({ implementer: { model: '', limit: 3 }, reviewer: { model: '', limit: 1 } })
export const slotNumber = (agent: { number?: number; label?: string }, index: number) =>
  agent.number ?? (Number(agent.label?.match(/^(?:Implementer|Reviewer) ([1-9]\d*)\b/u)?.[1]) || index + 1)
export const modelKey = (route: ModelRoute) => JSON.stringify([route.provider, route.model])
