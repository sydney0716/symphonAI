import { requireNativeModule } from 'expo'
import { PermissionsAndroid } from 'react-native'
import type { EventFrame } from '../../../plugins/board/src/mobile/protocol'
import { RequestError, type Stream, type Transport } from './transport'

type Result<T> = { value: T } | { error: string; status: number }
type NativeEvent = { kind: 'open' | 'close' | 'frame' | 'network'; value?: string }
const native = requireNativeModule<Pick<Transport, 'settings' | 'rememberConversation' | 'loadDraft' | 'saveDraft' | 'isFolded' | 'setFolded' | 'pairingAddress' | 'scan'> & {
  pair(link: string): Promise<Result<string>>
  removePairing(): Promise<Result<boolean>>
  request(method: string, path: string, body: string | null): Promise<Result<string>>
  startEvents(after: number | null): Promise<Result<boolean>>
  stopEvents(): void
  saveSequence(seq: number): void
  shouldRequestPushPermission(): boolean
  refreshPush(): void
  clearPush(computer: string, session: string): void
  addListener(name: 'onMobileStream', listener: (event: NativeEvent) => void): { remove(): void }
}>('SymphonAISecure')

function unwrap<T>(result: Result<T>): T {
  if ('error' in result) throw new RequestError(result.error, result.status)
  return result.value
}

export const transport: Transport = {
  settings: () => native.settings(),
  rememberConversation: route => native.rememberConversation(route),
  loadDraft: route => native.loadDraft(route),
  saveDraft: (route, text) => native.saveDraft(route, text),
  isFolded: section => native.isFolded(section),
  setFolded: (section, folded) => native.setFolded(section, folded),
  pairingAddress: link => native.pairingAddress(link),
  pair: async link => unwrap(await native.pair(link)),
  scan: () => native.scan(),
  removePairing: async () => unwrap(await native.removePairing()),
  async preparePush() {
    if (native.shouldRequestPushPermission()) await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
    native.refreshPush()
  },
  clearPush: (computer, session) => native.clearPush(computer, session),
  request: async (method, path, body) => JSON.parse(unwrap(await native.request(method, path, body === undefined ? null : JSON.stringify(body)))),
  events(listener: (event: Stream) => void) {
    let sequence: number | null = null
    let retry: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    let closed = false
    const lost = (value?: string) => {
      if (closed) return
      listener({ kind: 'close', value })
      if (retry !== undefined) return
      retry = setTimeout(() => { retry = undefined; start() }, Math.min(1000 * 2 ** attempts++, 30_000))
    }
    const start = () => {
      void native.startEvents(sequence).then(unwrap).catch(error => lost(error.message))
    }
    const subscription = native.addListener('onMobileStream', event => {
      if (event.kind === 'network') {
        clearTimeout(retry)
        retry = undefined
        attempts = 0
        listener({ kind: 'close' })
        start()
        return
      }
      if (event.kind === 'open') { attempts = 0; listener({ kind: 'open' }); return }
      if (event.kind === 'close') { lost(event.value); return }
      let frame: EventFrame
      try { frame = JSON.parse(event.value ?? '') } catch { return }
      if (!Number.isSafeInteger(frame.seq) || !frame.event || (frame.event.type !== 'resync' && sequence !== null && frame.seq <= sequence)) return
      sequence = frame.seq
      native.saveSequence(sequence)
      listener({ kind: 'frame', frame })
    })
    start()
    return () => {
      closed = true
      clearTimeout(retry)
      subscription.remove()
      native.stopEvents()
    }
  },
}
