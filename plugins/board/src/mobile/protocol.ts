// The v1 phone protocol. This file has no server or platform dependencies.
export type Computer = 'ubuntu' | 'mac'
export type Device = { id: Computer; title: string; state: 'connected' | 'offline' }
export type Info = { apiVersion: number; serverVersion: string; computers: Device[] }
export type Workspace = { id: string; title: string; available?: boolean }
export type Conversation = { id: string; title: string; updatedAt: number; running: boolean; waiting: boolean; available?: boolean }
export type TranscriptItem = {
  id: string; time: number; kind: 'user' | 'assistant' | 'tool' | 'agent' | 'error'
  text?: string; name?: string; summary?: string; state?: string; excerpt?: string; turn?: number
}
export type Transcript = { items: TranscriptItem[]; before?: string; running: boolean; live?: TranscriptItem; activity?: TurnActivity[] }
export type PhoneDecision = {
  id: string; session: string; time: number; kind: 'question' | 'tool' | 'plan' | 'merge'; title: string
  options: { label: string; description?: string }[]; custom: boolean; multi: boolean; customOption?: string
  conversation?: string; specs?: string[]; detail?: string; tool?: string; reason?: string; summary?: string
}
export type Answer = { selected: string[]; custom?: string }
export type Agent = { id: string; title: string; state: string; label?: string; spec?: string; workId?: string; running?: boolean; since?: number }
export const agentName = (agent: { role?: string; label?: string }) =>
  agent.role === 'leader' ? 'Leader' : 'Implementer'
export function elapsedTime(since: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
export type ModelRoute = { provider: string; model: string }
export type SlotModel = '' | ModelRoute
export type PlanLeft = { fiveHour?: number; weekly?: number }
export type ModelOption = ModelRoute & { name: string; providerName: string }
export type ModelCatalog = { models: ModelOption[]; planUsage?: Record<string, PlanLeft>; partial?: boolean }
export function providerHeading(name: string, usage?: PlanLeft): string {
  if (!usage) return name
  const windows = [
    usage.fiveHour !== undefined ? `5h ${usage.fiveHour}%` : undefined,
    usage.weekly !== undefined ? `week ${usage.weekly}%` : undefined,
  ].filter(Boolean)
  return windows.length ? `${name}, ${windows.join(', ')} left` : name
}
export type TeamSlot = {
  number: number; title: string; editable: boolean; model: SlotModel
  state: string; label?: string; spec?: string; workId?: string; running?: boolean; since?: number
}
export type Agents = { agents: Agent[]; slots?: TeamSlot[]; stopped?: boolean; phaseRuns: { id: string; title: string; state: string; specs: { id: string; title: string; state: string }[] }[] }
export type MemoryRows = Record<'person' | 'project', { id: string; title: string; type: string; text: string; age: string }[]>
export const memoryScopes = [['person', 'User'], ['project', 'Project']] as const
export type ConversationPanel = { cost?: string; memory?: MemoryRows; memoryOffline?: boolean }
export type WorkState = 'Planned' | 'Running' | 'Done'
export type RoadmapSpec = { owner: string; id: string; title: string; state: WorkState }
export type RoadmapPhase = { owner: string; id?: string; title: string; description: string; state: WorkState; specs: RoadmapSpec[] }
export type Roadmap = { phases: RoadmapPhase[]; other: RoadmapSpec[] }
export type PhaseDetail = { title: string; state: WorkState; specs: RoadmapSpec[]; actions: boolean;
  cost?: string; costs?: string[][] }
export type SpecDetail = { id: string; name: string; followUp?: string; sections: { title: string; body: string | string[] }[];
  summary?: string; criteria?: { number: number; met: boolean }[] }
export const roadmapWorkState = {
  idle: 'Planned', running: 'Running', waiting: 'Running', failed: 'Running', completed: 'Done',
} as const satisfies Record<string, WorkState>
export type UsagePlan = 'only' | 'mixed'
export function usagePlan(tokens: number, planTokens = 0, steps = 0, planSteps = 0): UsagePlan | undefined {
  if (planTokens > 0) return planTokens >= tokens ? 'only' : 'mixed'
  return tokens === 0 && planSteps > 0 && planSteps === steps ? 'only' : undefined
}
export function usageAmount(estimated: number | null, plan?: UsagePlan) {
  if (plan === 'only') return 'Plan'
  const amount = estimated === null ? 'Price unknown' : estimated > 0 && estimated < 0.01 ? '<$0.01' :
    new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(estimated)
  return plan === 'mixed' ? `${amount} + plan` : amount
}
export const usageLine = (tokens: number, estimated: number | null, plan?: UsagePlan) =>
  `Cost: ${new Intl.NumberFormat('en-US').format(tokens)} tks, ${usageAmount(estimated, plan)}`
export type Preview = { id: string; name: string; port: number; state: 'running' | 'stopped'; address?: string }
export type SendBody = { text: string; requestId: string; workspace?: string }
export type MobileChange = {
  type: 'conversation.changed' | 'list.changed' | 'decision.changed' | 'agents.changed' | 'computer.changed' | 'previews.changed'
  computer?: Computer
  session?: string
}
export type EventFrame = { seq: number; event: MobileChange | { type: 'resync' } }

type Owner = `/v1/computers/${Computer}`
export type GetRoutes =
  | ['/v1/info', Info]
  | ['/v1/push/preferences', { enabled: boolean }]
  | [`${Owner}/workspaces`, { workspaces: Workspace[] }]
  | [`${Owner}/workspaces/${string}/conversations`, { conversations: Conversation[] }]
  | [`${Owner}/conversations/${string}`, Transcript]
  | [`${Owner}/decisions`, { decisions: PhoneDecision[] }]
  | [`${Owner}/agents`, Agents]
  | [`${Owner}/models`, ModelCatalog]
  | [`${Owner}/panel/${string}`, ConversationPanel]
  | [`${Owner}/roadmap/${string}`, Roadmap]
  | [`${Owner}/phases/${string}/${string}`, PhaseDetail]
  | [`${Owner}/specs/${string}/${string}`, SpecDetail]
  | [`${Owner}/previews`, { previews: Preview[] }]
export type PostRoutes =
  | ['/v1/push/preferences', { enabled: boolean }, { enabled: boolean }]
  | [`${Owner}/conversations`, SendBody & { workspace: string }, { id: string }]
  | [`${Owner}/conversations/${string}/messages`, SendBody, unknown]
  | [`${Owner}/conversations/${string}/stop`, Record<string, never>, unknown]
  | [`${Owner}/conversations/${string}/slots`, { slot: number; model: SlotModel }, { slot_models: Record<string, SlotModel> }]
  | [`${Owner}/memory/${string}`, { scope: 'person' | 'project'; id: string }, MemoryRows]
  | [`${Owner}/phases/${string}/${string}`, { kind: 'merge' | 'leave' }, unknown]
  | [`${Owner}/decisions/${string}`, { answer: Answer }, { ok: true }]

export interface TurnActivity { turn: number; human: boolean; agentStarted: boolean; question: boolean }

export function asksPerson(text: string): boolean {
  // Fail open for question punctuation and common requests, including questions
  // without punctuation. This is deliberately conservative, not an LLM classifier.
  return /[?？؟]|\b(?:please|could you|can you|would you|should I|do you|which|what would|let me know|tell me|choose|confirm|clarify|provide|select|decide|approve|waiting for (?:you|your)|need your|I (?:need|require) (?:you|your|a|the))\b|(?:알려|선택|확인|결정|답변|승인|응답|입력).{0,40}(?:주세요|주실|할까요|해야|필요|부탁)|인가요|할까요|어떻게|어느|무엇|해도 될|请选择|请确认|请提供|请问|是否|如何|怎么|能否/i.test(text)
}

/** Recomputed from the loaded transcript and current live state, never saved. */
export function hiddenTurns(turns: readonly TurnActivity[], running: boolean, show: boolean): number[] {
  if (show) return []
  const final = new Set<number>()
  let last: number | undefined
  for (const turn of turns) {
    if (turn.human) { if (last !== undefined) final.add(last); last = undefined }
    else if (turn.agentStarted) last = turn.turn
  }
  if (last !== undefined) final.add(last)
  return turns.filter(turn => turn.agentStarted && !turn.human && !turn.question && (running || !final.has(turn.turn))).map(turn => turn.turn)
}
