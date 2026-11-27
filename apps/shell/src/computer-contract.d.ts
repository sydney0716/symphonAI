export interface ConversationRow {
  id: string
  title: string
  running: boolean
  waiting: boolean
  updatedAt: number
}

export interface WorkspaceRow {
  id: string
  title: string
  conversations: ConversationRow[]
}

export interface ComputerCatalog {
  workspaces: WorkspaceRow[]
  ungrouped: ConversationRow[]
}

export interface ComputerRow {
  id: string
  label: string
  remote: boolean
  addedAt?: string
  state: 'connected' | 'reconnecting' | 'offline'
  catalog?: ComputerCatalog
  error?: string
  settingsError?: string
  canCopy?: boolean
  collapsed: boolean
}

export interface ComputerSnapshot {
  computers: ComputerRow[]
  selected: string
  defaultId: string
}

export type ComputerAction =
  | { type: 'open'; sessionId: string }
  | { type: 'new'; draft: string }

export interface ComputerEstimate {
  id: string
  label: string
  estimate?: { month: number; amounts: Record<string, number | null>; partial: boolean }
}

export interface ComputersBridge {
  snapshot(): Promise<ComputerSnapshot>
  providerEstimates(): Promise<ComputerEstimate[]>
  publishConversationIds(ids: string[]): Promise<void>
  subscribe(listener: () => void): () => void
  receive(listener: (action: ComputerAction) => void): () => void
  ready(): Promise<void>
  activeConversation(id: string, title: string): Promise<void>
  openConfiguration(): Promise<void>
  openConversation(computerId: string, sessionId: string): Promise<void>
  activate(computerId: string): Promise<void>
  start(computerId: string, draft: string): Promise<void>
  reconnect(computerId: string): Promise<void>
  copyCommand(computerId: string): Promise<void>
  setCollapsed(computerId: string, collapsed: boolean): Promise<void>
  add(): Promise<void>
  rename(computerId: string, label: string): Promise<void>
  remove(computerId: string): Promise<void>
  makeDefault(computerId: string): Promise<void>
  providerBilling(): Promise<unknown>
  hubSettings(path: string, body?: unknown): Promise<unknown>
}
