import { randomUUID } from 'node:crypto'
import { ipcMain, session, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { recordPick } from './picker.js'
import { previewPort, type RemoteConnection } from './remote-connection.js'
import type { PreviewEvent } from './preview-contract.js'

const requestedPartition = 'persist:symphonai-preview'
const changed = 'symphonai:preview:event'
const httpUrl = (raw: string) => {
  try {
    const url = new URL(raw)
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url
  } catch { /* Invalid address. */ }
}

export function installPreview(embedder: WebContents, hostOrigin: string, remote?: RemoteConnection, partition = requestedPartition) {
  const permits = new Map<string, { target: string; until: number }>()
  const guests = new Map<number, WebContents>()
  const sessions = new Set<string>()
  const picking = new Map<number, { recording: boolean }>()
  const host = new URL(hostOrigin)
  const hostPort = host.port || '80'
  const harnessAddress = (url: URL) => {
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname.startsWith('127.')
    return url.origin === hostOrigin || (loopback && (url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80')) === hostPort)
  }
  const trusted = () => !embedder.isDestroyed() && httpUrl(embedder.getURL())?.origin === hostOrigin
  const allowed = (raw: string) => {
    const target = httpUrl(raw)
    return target !== undefined && !harnessAddress(target)
  }
  const send = (event: PreviewEvent) => { if (trusted()) embedder.send(changed, event) }
  const stop = (guest: WebContents, type?: 'stopped' | 'failed') => {
    if (!picking.delete(guest.id)) return
    if (!guest.isDestroyed() && guest.debugger.isAttached()) guest.debugger.detach()
    if (type) send({ id: guest.id, type })
  }

  if (remote) embedder.session.webRequest.onBeforeRequest({ urls: [hostOrigin + '/symphonai/preview-target*'] }, (details, callback) => {
    if (details.webContentsId === embedder.id) {
      const id = new URL(details.url).searchParams.get('session')
      if (id && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id)) {
        sessions.delete(id)
        sessions.add(id)
        if (sessions.size > 16) sessions.delete(sessions.values().next().value!)
      }
    }
    callback({})
  })
  const isolated = session.fromPartition(partition)
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.webRequest.onBeforeRequest((details, callback) => {
    const url = URL.parse(details.url)
    if (!url || harnessAddress(url)) { callback({ cancel: true }); return }
    const id = details.webContentsId
    if (!remote || id === undefined || details.resourceType !== 'mainFrame' || !previewPort(url) ||
        remote.ownsPreview(url)) { callback({}); return }
    void remote.previewAddress(url, sessions).then(redirectURL => callback({ redirectURL }), () => callback({ cancel: true }))
  })

  embedder.on('will-attach-webview', (event, preferences, params) => {
    const permit = permits.get(params.src)
    permits.delete(params.src)
    if (!trusted() || params.partition !== requestedPartition || !permit || permit.until < Date.now()) { event.preventDefault(); return }
    params.src = permit.target
    params.partition = partition
    delete preferences.preload
    delete params.preload
    Object.assign(preferences, {
      partition, contextIsolation: true, sandbox: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webviewTag: false, plugins: false, webSecurity: true, allowRunningInsecureContent: false, additionalArguments: [],
    })
    delete params.allowpopups
  })
  embedder.on('did-attach-webview', (_event, guest) => {
    if (!trusted() || guest.session !== isolated) { guest.close(); return }
    const id = guest.id
    guests.set(id, guest)
    guest.setWindowOpenHandler(() => ({ action: 'deny' }))
    guest.on('will-frame-navigate', event => {
      const url = httpUrl(event.url)
      if (event.isMainFrame && !allowed(event.url) || url && harnessAddress(url)) event.preventDefault()
    })
    guest.on('will-redirect', event => { if (event.isMainFrame && !allowed(event.url)) event.preventDefault() })
    guest.on('did-navigate', (_event, url) => remote?.usePreview(id, new URL(url)))
    guest.on('did-start-navigation', event => { if (event.isMainFrame && !event.isSameDocument) stop(guest, 'stopped') })
    guest.on('before-input-event', (event, input) => {
      if (input.key === 'Escape' && picking.has(id)) { event.preventDefault(); stop(guest, 'stopped') }
    })
    let point: { x: number; y: number } | undefined
    guest.on('before-mouse-event', (_event, mouse) => {
      if (picking.has(id) && (mouse.type === 'mouseMove' || mouse.type === 'mouseDown')) point = { x: mouse.x, y: mouse.y }
    })
    guest.debugger.on('detach', () => { if (picking.delete(id)) send({ id, type: 'stopped' }) })
    guest.debugger.on('message', (_event, method, params) => {
      const activity = picking.get(id)
      if (!activity) return
      if (method === 'Overlay.inspectModeCanceled' && !activity.recording) { stop(guest, 'stopped'); return }
      if (method !== 'Overlay.inspectNodeRequested' || !Number.isSafeInteger(params.backendNodeId) || activity.recording) return
      activity.recording = true
      void recordPick(guest, params.backendNodeId, point).then(element => {
        if (picking.get(id) !== activity) return
        stop(guest)
        if (remote) element.page = remote.remotePreviewAddress(element.page)
        send({ id, type: 'picked', element })
      }, () => { if (picking.get(id) === activity) stop(guest, 'failed') })
    })
    guest.once('destroyed', () => { picking.delete(id); guests.delete(id); remote?.usePreview(id) })
  })
  const embedderSession = embedder.session
  embedder.once('destroyed', () => {
    for (const guest of guests.values()) stop(guest)
    isolated.webRequest.onBeforeRequest(null)
    if (remote) embedderSession.webRequest.onBeforeRequest(null)
  })

  return {
    async authorize(raw: string) {
      if (!allowed(raw)) throw new Error('Preview address refused.')
      const target = new URL(raw)
      const destination = remote && previewPort(target) ? await remote.previewAddress(target, sessions) : target.href
      const now = Date.now()
      for (const [address, grant] of permits) if (grant.until <= now) permits.delete(address)
      // The attach event exposes the embedder WebContents, not the initiating
      // frame. A single-use marker from admitted IPC covers that gap.
      const launch = new URL(target)
      launch.hash = 'symphonai-attach-' + randomUUID()
      permits.set(launch.href, { target: destination, until: now + 30_000 })
      return launch.href
    },
    authorized(event: IpcMainInvokeEvent) {
      return trusted() && event.sender === embedder && event.senderFrame === embedder.mainFrame
        && httpUrl(event.senderFrame.url)?.origin === hostOrigin
    },
    async pick(id: number, enabled: boolean) {
      const guest = guests.get(id)
      if (!guest || guest.isDestroyed() || !allowed(guest.getURL())) throw new Error('Preview page unavailable.')
      if (!enabled) { stop(guest, 'stopped'); return }
      if (picking.has(id)) return
      const activity = { recording: false }
      guest.debugger.attach('1.3')
      picking.set(id, activity)
      try {
        await guest.debugger.sendCommand('DOM.enable')
        await guest.debugger.sendCommand('DOM.getDocument', { depth: 0 })
        await guest.debugger.sendCommand('CSS.enable')
        await guest.debugger.sendCommand('Page.enable')
        await guest.debugger.sendCommand('Overlay.enable')
        await guest.debugger.sendCommand('Overlay.setInspectMode', {
          mode: 'searchForNode',
          highlightConfig: {
            showInfo: true, contentColor: { r: 74, g: 135, b: 255, a: 0.25 },
            borderColor: { r: 74, g: 135, b: 255, a: 0.9 },
          },
        })
      } catch (error) {
        if (picking.get(id) === activity) stop(guest)
        throw error
      }
    },
    address(id: number) {
      const guest = guests.get(id)
      const url = guest && !guest.isDestroyed() ? guest.getURL() : ''
      if (!allowed(url)) throw new Error('Preview page unavailable.')
      return remote?.remotePreviewAddress(url) ?? url
    },
  }
}

export function registerPreviewIpc(current: (sender: WebContents) => ReturnType<typeof installPreview> | undefined) {
  const checkHost = (event: IpcMainInvokeEvent) => {
    const preview = current(event.sender)
    if (!preview?.authorized(event)) throw new Error('Preview access refused.')
    return preview
  }
  const admitted = (event: IpcMainInvokeEvent, id: unknown) => {
    const preview = checkHost(event)
    if (!Number.isSafeInteger(id) || Number(id) < 1) throw new Error('Preview access refused.')
    return { preview, id: id as number }
  }
  ipcMain.handle('symphonai:preview:authorize', (event, url: unknown) => {
    const preview = checkHost(event)
    if (typeof url !== 'string' || url.length > 8192) throw new Error('Invalid preview request.')
    return preview.authorize(url)
  })
  ipcMain.handle('symphonai:preview:pick', (event, id: unknown, enabled: unknown) => {
    const request = admitted(event, id)
    if (typeof enabled !== 'boolean') throw new Error('Invalid preview request.')
    return request.preview.pick(request.id, enabled)
  })
  ipcMain.handle('symphonai:preview:address', (event, id: unknown) => {
    const request = admitted(event, id)
    return request.preview.address(request.id)
  })
}
