import { providerHeading, type ModelRoute, type PlanLeft, type SlotModel } from './mobile/protocol.js'

export { providerHeading, type ModelRoute, type PlanLeft, type SlotModel }
export const roles = ['implementer'] as const
export type Role = typeof roles[number]
export type SlotModels = Record<string, SlotModel>
export type RoleSetting = { model: '' | ModelRoute; limit: number }
export type RoleSettings = Record<Role, RoleSetting>
export interface ModelChoice extends ModelRoute { name: string; providerName: string }
export const roleDefaults = (): RoleSettings => ({ implementer: { model: '', limit: 3 } })
export const slotNumber = (agent: { number?: number; label?: string }, index: number) =>
  agent.number ?? (Number(agent.label?.match(/^Implementer ([1-9]\d*)\b/u)?.[1]) || index + 1)
export const modelKey = (route: ModelRoute) => JSON.stringify([route.provider, route.model])
export const sameModel = (a: SlotModel | undefined, b: SlotModel | undefined) =>
  a === '' || b === '' ? a === b : Boolean(a && b && a.provider === b.provider && a.model === b.model)
