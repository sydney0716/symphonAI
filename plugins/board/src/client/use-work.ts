import { useSyncExternalStore } from 'react'
import type { WorkResponse } from '../work.js'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
interface State { snapshot?: WorkResponse; unavailable: boolean }
const empty: State = { unavailable: false }
const inactive = { subscribe: (_listener: () => void) => () => {}, getSnapshot: () => empty }
const sources = new Map<string, ReturnType<typeof createSource>>()
function createSource(root: SessionId) {
  let state = empty
  const listeners = new Set<() => void>()
  let controller: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const publish = (value: State) => { state = value; for (const listener of listeners) listener() }
  const start = () => {
    const active = new AbortController()
    controller = active
    const poll = async (): Promise<void> => {
      try {
        const url = new URL('symphonai/work', document.baseURI)
        url.searchParams.set('session', root)
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: active.signal })
        if (!response.ok) throw new Error('Work route unavailable')
        const snapshot = await response.json() as WorkResponse
        if (snapshot.version !== 1 || !Array.isArray(snapshot.agents)) throw new Error('Invalid work response')
        if (!active.signal.aborted) publish({ snapshot, unavailable: false })
      } catch { if (!active.signal.aborted) publish({ ...state, unavailable: true }) }
      finally { if (!active.signal.aborted) timer = setTimeout(() => { void poll() }, 2000) }
    }
    void poll()
  }
  return {
    refresh() { controller?.abort(); clearTimeout(timer); if (listeners.size) start() },
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) start()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) { controller?.abort(); clearTimeout(timer); state = empty }
      }
    },
  }
}
export function useWork(root: SessionId, enabled = true): State {
  if (enabled && !sources.has(root)) sources.set(root, createSource(root))
  const source = enabled ? sources.get(root)! : inactive
  return useSyncExternalStore(source.subscribe, source.getSnapshot, () => empty)
}

export function refreshWork(root: string) { sources.get(root)?.refresh() }
