import { app, BrowserWindow, dialog, shell } from 'electron'
import { fileURLToPath } from 'node:url'
import { installPreview, registerPreviewIpc } from './preview.js'
import { Harness } from './harness.js'
import { HomeMigrationError } from './home-data.js'

app.setName('SymphonAI')
const restart = 'symphonai-restart://now/'
const statusPage = (message: string, retry: boolean) => 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<meta charset="utf-8"><meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>SymphonAI</title><style>body{font:menu;display:grid;place-content:center;min-height:90vh;text-align:center}a{color:inherit}</style>
<h1>${message}</h1>${retry ? `<p><a role="button" href="${restart}">Restart</a></p>` : ''}`)
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url))
const allowedPermission = (name: string) => ['clipboard-read', 'clipboard-sanitized-write', 'notifications'].includes(name)
const originOf = (raw: string) => {
  try { return new URL(raw).origin } catch { return undefined }
}
const external = (raw: string) => {
  try {
    const url = new URL(raw)
    if (['http:', 'https:', 'mailto:'].includes(url.protocol)) void shell.openExternal(url.href).catch(() => {})
  } catch { /* An invalid URL is not an external destination. */ }
}

function run() {
  const harness = new Harness(app.isPackaged ? process.resourcesPath : undefined)
  let window: BrowserWindow | undefined
  let preview: ReturnType<typeof installPreview> | undefined
  registerPreviewIpc(() => preview)
  let starting = false
  let quitting = false
  let quitAllowed = false

  function show(url: string, origin?: string) {
    const previous = window
    const next = new BrowserWindow({
      ...(previous && !previous.isDestroyed() ? previous.getBounds() : { width: 1400, height: 900 }),
      title: 'SymphonAI',
      webPreferences: {
        contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: true, preload,
        additionalArguments: origin ? ['--symphonai-host-origin=' + origin] : [],
      },
    })
    window = next
    const contents = next.webContents
    contents.session.setPermissionCheckHandler((sender, permission, requestingOrigin, details) =>
      Boolean(origin && sender === contents && !contents.isDestroyed() && originOf(contents.getURL()) === origin
        && requestingOrigin === origin && details.isMainFrame && allowedPermission(permission)))
    contents.session.setPermissionRequestHandler((sender, permission, callback, details) =>
      callback(Boolean(origin && sender === contents && !contents.isDestroyed() && originOf(contents.getURL()) === origin
        && originOf(details.requestingUrl) === origin && details.isMainFrame && allowedPermission(permission))))
    if (origin) preview = installPreview(contents, origin)
    else { preview = undefined; contents.on('will-attach-webview', event => event.preventDefault()) }
    contents.on('will-navigate', event => {
      const { url } = event
      if (origin && originOf(url) === origin) return
      event.preventDefault()
      if (url === restart && contents.getURL().startsWith('data:text/html;')) void start()
      else external(url)
    })
    contents.on('will-redirect', event => {
      const { url, isMainFrame } = event
      if (isMainFrame && originOf(url) !== origin) { event.preventDefault(); external(url) }
    })
    contents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' } })
    void next.loadURL(url).catch(() => {})
    previous?.destroy()
  }

  async function start() {
    if (starting || quitting) return
    starting = true
    show(statusPage('Starting Harness…', false))
    try {
      const host = await harness.start(message => dialog.showMessageBox({ type: 'info', message, buttons: ['Continue'] }))
      if (quitting) return
      show(host.url.href, host.url.origin)
      void host.exited.then(() => { if (!quitting) show(statusPage('Harness stopped', true)) })
    } catch (error) {
      if (!quitting) show(statusPage(error instanceof HomeMigrationError ? error.message : 'Harness stopped', true))
    } finally { starting = false }
  }

  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus() })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', event => {
    if (quitAllowed) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    void harness.dispose().finally(() => { quitAllowed = true; app.quit() })
  })
  process.on('SIGTERM', () => app.quit())
  process.on('SIGINT', () => app.quit())
  void app.whenReady().then(start)
}

if (app.requestSingleInstanceLock()) run()
else app.quit()
