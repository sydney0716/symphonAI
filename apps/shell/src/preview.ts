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

export function installPreview(embedder: WebContents, hostOrigin: string, remote: RemoteConnection | undefined,
  partition: string, appGuest: { preload: string; computer: string }) {
  const permits = new Map<string, { target: string; until: number; own: boolean }>()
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
  const ownPartition = 'symphonai-app-preview-' + randomUUID()
  const ownSession = session.fromPartition(ownPartition)
  const ownAddress = (raw: string) => {
    const url = URL.parse(raw)
    if (!url || url.username || url.password) return false
    if (url.protocol === 'ws:') url.protocol = 'http:'
    else if (url.protocol === 'wss:') url.protocol = 'https:'
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === hostOrigin
  }
  ownSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  ownSession.setPermissionCheckHandler(() => false)
  ownSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !ownAddress(details.url) }))
  const canNavigate = (guest: WebContents, url: string) => guest.session === ownSession ? ownAddress(url) : allowed(url)
  const safeAppPage = (raw: string) => {
    const url = new URL(raw)
    // The nested renderer can change routes and fragments, but the desktop
    // must never publish a login link or its query parameters.
    return url.origin + url.pathname
  }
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
    const guestPartition = permit.own ? ownPartition : partition
    params.partition = guestPartition
    delete preferences.preload
    delete params.preload
    Object.assign(preferences, {
      partition: guestPartition, contextIsolation: true, sandbox: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webviewTag: false, plugins: false, webSecurity: true, allowRunningInsecureContent: false, additionalArguments: [],
    })
    if (permit.own) {
      preferences.preload = appGuest.preload
      preferences.additionalArguments = ['--symphonai-read-only-preview', '--symphonai-host-origin=' + hostOrigin,
        '--symphonai-computer=' + appGuest.computer]
    }
    delete params.allowpopups
  })
  embedder.on('did-attach-webview', (_event, guest) => {
    if (!trusted() || (guest.session !== isolated && guest.session !== ownSession)) { guest.close(); return }
    const id = guest.id
    guests.set(id, guest)
    guest.setWindowOpenHandler(() => ({ action: 'deny' }))
    guest.on('will-frame-navigate', event => {
      const url = httpUrl(event.url)
      if (guest.session === ownSession ? !ownAddress(event.url) :
        (event.isMainFrame && !allowed(event.url)) || (url && harnessAddress(url))) event.preventDefault()
    })
    guest.on('will-redirect', event => { if (event.isMainFrame && !canNavigate(guest, event.url)) event.preventDefault() })
    guest.on('did-navigate', (_event, url) => { if (guest.session !== ownSession) remote?.usePreview(id, new URL(url)) })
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
      void recordPick(guest, params.backendNodeId, point).then(async element => {
        const extras = await copyDetails(guest, element.selector, !element.boundary).catch(() => ({}))
        Object.assign(element, extras)
        if (picking.get(id) !== activity) return
        stop(guest)
        if (guest.session === ownSession) element.page = safeAppPage(element.page)
        else if (remote) element.page = remote.remotePreviewAddress(element.page)
        send({ id, type: 'picked', element })
      }, () => { if (picking.get(id) === activity) stop(guest, 'failed') })
    })
    guest.once('destroyed', () => { picking.delete(id); guests.delete(id); remote?.usePreview(id) })
  })
  const embedderSession = embedder.session
  embedder.once('destroyed', () => {
    for (const guest of guests.values()) stop(guest)
    isolated.webRequest.onBeforeRequest(null)
    for (const guest of guests.values()) if (!guest.isDestroyed() && guest.session === ownSession) guest.close()
    void ownSession.clearStorageData().catch(() => {})
    if (remote) embedderSession.webRequest.onBeforeRequest(null)
  })

  return {
    async authorize(raw: string) {
      const own = raw === 'symphonai:this-app'
      if (!own && !allowed(raw)) throw new Error('Preview address refused.')
      const target = new URL(own ? hostOrigin : raw)
      if (own) {
        // HTTP-only cookies remain in Electron's session store. Project guests
        // use a different partition and continue to reject the Harness origin.
        const cookies = await embedder.session.cookies.get({ url: target.href })
        await Promise.all(cookies.filter(cookie => cookie.httpOnly).map(cookie => ownSession.cookies.set({
          url: target.href, name: cookie.name, value: cookie.value, path: cookie.path,
          httpOnly: true, secure: cookie.secure, sameSite: cookie.sameSite, expirationDate: cookie.expirationDate,
        })))
      }
      const destination = !own && remote && previewPort(target) ? await remote.previewAddress(target, sessions) : target.href
      const now = Date.now()
      for (const [address, grant] of permits) if (grant.until <= now) permits.delete(address)
      // The attach event exposes the embedder WebContents, not the initiating
      // frame. A single-use marker from admitted IPC covers that gap.
      const launch = new URL(target)
      launch.hash = 'symphonai-attach-' + randomUUID()
      permits.set(launch.href, { target: destination, until: now + 30_000, own })
      return launch.href
    },
    authorized(event: IpcMainInvokeEvent) {
      return trusted() && event.sender === embedder && event.senderFrame === embedder.mainFrame
        && httpUrl(event.senderFrame.url)?.origin === hostOrigin
    },
    ownsAppGuest(event: IpcMainInvokeEvent) {
      const guest = event.sender
      return trusted() && !guest.isDestroyed() && guests.get(guest.id) === guest && guest.session === ownSession
        && event.senderFrame === guest.mainFrame && httpUrl(event.senderFrame.url)?.origin === hostOrigin
    },
    publishComputers() {
      if (!trusted()) return
      for (const guest of guests.values()) {
        if (!guest.isDestroyed() && guest.session === ownSession && httpUrl(guest.getURL())?.origin === hostOrigin) {
          guest.send('symphonai:computers-change')
        }
      }
    },
    async pick(id: number, enabled: boolean) {
      const guest = guests.get(id)
      if (!guest || guest.isDestroyed() || !canNavigate(guest, guest.getURL())) throw new Error('Preview page unavailable.')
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
      if (!guest || !canNavigate(guest, url)) throw new Error('Preview page unavailable.')
      return guest.session === ownSession ? safeAppPage(url) : remote?.remotePreviewAddress(url) ?? url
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

// Reuse the picker's top-document selector so clipboard HTML can have its own
// limit without changing the shorter HTML carried by the Leader chip.
async function copyDetails(guest: WebContents, selector: string, readComponent: boolean) {
  const debug = guest.debugger
  const { root } = await debug.sendCommand('DOM.getDocument', { depth: 0 }) as { root: { nodeId: number } }
  const { nodeId } = await debug.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector }) as { nodeId: number }
  if (!nodeId) return {}
  const { outerHTML } = await debug.sendCommand('DOM.getOuterHTML', { nodeId }) as { outerHTML: string }
  let component: string | undefined
  if (readComponent) {
    try {
      const { object } = await debug.sendCommand('DOM.resolveNode', { nodeId, objectGroup: 'preview-copy' }) as { object: { objectId?: string } }
      if (object.objectId) {
        const { result } = await debug.sendCommand('Runtime.callFunctionOn', {
          objectId: object.objectId, returnByValue: true,
          functionDeclaration: `function () {
            const key = Object.keys(this).find(key => key.startsWith('__reactFiber$'));
            for (let fiber = key ? this[key] : null, depth = 0; fiber && depth < 64; fiber = fiber.return, depth++) {
              const type = fiber.type;
              if (!type || !['function', 'object'].includes(typeof type)) continue;
              const name = type.displayName || type.name || type.render?.displayName || type.render?.name;
              if (typeof name === 'string' && name.length <= 100) return name;
            }
          }`,
        }) as { result: { value?: unknown } }
        if (typeof result.value === 'string' && result.value.length <= 100) component = result.value
      }
    } catch { /* React names are optional. */ }
    finally { await debug.sendCommand('Runtime.releaseObjectGroup', { objectGroup: 'preview-copy' }).catch(() => {}) }
  }
  return { copyHtml: outerHTML.slice(0, 16_384), component }
}
