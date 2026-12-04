// The v1 phone protocol. This file has no server or platform dependencies.
export type Computer = 'ubuntu' | 'mac'
export type Device = { id: Computer; title: string; state: 'connected' | 'offline' }
export type Info = { apiVersion: number; serverVersion: string; computers: Device[] }
export type Workspace = { id: string; title: string; available?: boolean }
export type Conversation = { id: string; title: string; updatedAt: number; running: boolean; waiting: boolean; available?: boolean }
export type TranscriptItem = {
  id: string; time: number; kind: 'user' | 'assistant' | 'tool' | 'agent' | 'error'
  text?: string; name?: string; summary?: string; state?: string; excerpt?: string
}
export type Transcript = { items: TranscriptItem[]; before?: string; running: boolean; live?: TranscriptItem }
export type PhoneDecision = {
  id: string; session: string; time: number; kind: 'question' | 'tool' | 'plan' | 'merge'; title: string
  options: { label: string; description?: string }[]; custom: boolean; multi: boolean; customOption?: string
  conversation?: string; specs?: string[]; detail?: string; tool?: string; reason?: string; summary?: string
}
export type Answer = { selected: string[]; custom?: string }
export type Agent = { id: string; title: string; role?: string; model?: string; state: string; spec?: string; parent?: string }
export type Agents = { agents: Agent[]; phaseRuns: { id: string; title: string; state: string; specs: { id: string; title: string; state: string }[] }[] }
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
  | [`${Owner}/workspaces`, { workspaces: Workspace[] }]
  | [`${Owner}/workspaces/${string}/conversations`, { conversations: Conversation[] }]
  | [`${Owner}/conversations/${string}`, Transcript]
  | [`${Owner}/decisions`, { decisions: PhoneDecision[] }]
  | [`${Owner}/agents`, Agents]
  | [`${Owner}/previews`, { previews: Preview[] }]
export type PostRoutes =
  | [`${Owner}/conversations`, SendBody & { workspace: string }, { id: string }]
  | [`${Owner}/conversations/${string}/messages`, SendBody, unknown]
  | [`${Owner}/conversations/${string}/stop`, Record<string, never>, unknown]
  | [`${Owner}/decisions/${string}`, { answer: Answer }, { ok: true }]
