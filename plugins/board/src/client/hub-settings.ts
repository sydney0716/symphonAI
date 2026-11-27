import { computerBridge, useComputerSnapshot } from './computers.js'

export function useHubSettings() {
  const bridge = computerBridge()
  const snapshot = useComputerSnapshot(bridge)
  const hub = snapshot?.computers.find(computer => computer.id === snapshot.defaultId)
  return { id: hub?.id, remote: hub?.remote === true, unavailable: !!bridge && hub?.state !== 'connected' }
}

export async function hubSettings<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const bridge = computerBridge()
  if (bridge?.hubSettings) return await bridge.hubSettings(path, body) as T
  const response = await fetch(new URL(path, document.baseURI), {
    method: body === undefined ? 'GET' : 'POST', cache: 'no-store', signal,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) throw new Error('Settings are unavailable.')
  return await response.json() as T
}
