import type { EventFrame } from '../../../plugins/board/src/mobile/protocol'

export type Stream = { kind: 'open' } | { kind: 'close'; value?: string } | { kind: 'frame'; frame: EventFrame }
export type Transport = {
  settings(): { address?: string | null; lastConversation?: string | null }
  rememberConversation(route: string | null): void
  loadDraft(route: string): string
  saveDraft(route: string, text: string): void
  isFolded(section: string): boolean
  setFolded(section: string, folded: boolean): void
  pairingAddress(link: string): string | null
  pair(link: string): Promise<string>
  scan(): Promise<string | null>
  removePairing(): Promise<unknown>
  preparePush?(): Promise<void>
  clearPush?(computer: string, session: string): void
  request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown>
  events(listener: (event: Stream) => void): () => void
}
export class RequestError extends Error {
  constructor(message: string, readonly status = 0) { super(message) }
}
