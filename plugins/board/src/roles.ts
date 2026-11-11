export const roles = ['implementer', 'explorer', 'reviewer', 'planner'] as const
export type Role = typeof roles[number]
export type ModelRoute = { provider: string; model: string }
export type RoleSetting = { model: '' | ModelRoute; limit: number }
export type RoleSettings = Record<Role, RoleSetting>
export interface ModelChoice extends ModelRoute { name: string; providerName: string }
export const roleDefaults = (): RoleSettings => ({ implementer: { model: '', limit: 3 }, explorer: { model: '', limit: 1 }, reviewer: { model: '', limit: 1 }, planner: { model: '', limit: 1 } })
export const modelKey = (route: ModelRoute) => JSON.stringify([route.provider, route.model])
