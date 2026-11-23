import { writeFile } from 'node:fs/promises'
import { connect as connectTLS } from 'node:tls'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, shell } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installPreview, registerPreviewIpc } from './preview.js'
import { Harness } from './harness.js'
import { HomeMigrationError } from './home-data.js'
import { localComputer, readComputers, saveComputers, sshAliases } from './computers.js'
import { RemoteConnection, type Computer } from './remote-connection.js'
import { copyCredentials, planCredentialCopy, RemoteError, sshArguments } from './remote-install.js'

app.setName('SymphonAI')
const actionScheme = 'symphonai-computer:'
const html = (text: string) => text.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
const page = (content: string) => 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<meta charset="utf-8"><meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action symphonai-computer:">
<title>SymphonAI</title><style>body{font:menu;display:grid;place-content:center;min-height:85vh;padding:12px}a{color:inherit;margin-right:1em}input{min-width:16em}</style>${content}`)
const statusPage = (message: string, controls = false, remote = false, command?: string) => page(
  `<h1>${html(message)}</h1>` + (controls ? `<p><a href="${actionScheme}//retry/">${remote ? 'Reconnect' : 'Restart'}</a>
   ${remote ? `<a href="${actionScheme}//local/">Switch to This Mac</a>` : ''}</p>` : '') +
   (command ? `<form method="get" action="${actionScheme}//copy/"><button type="submit">Copy command</button></form>` : ''))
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

function phoneURL(raw: unknown) {
  const url = typeof raw === 'string' && raw.length < 1024 ? URL.parse(raw) : null
  if (url?.protocol !== 'https:' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.duckdns\.org$/.test(url.hostname) ||
      !url.port || Number(url.port) < 1024 || url.username || url.password || url.pathname !== '/') throw new Error('Invalid phone address.')
  return url
}

async function run() {
  const computerFile = join(app.getPath('userData'), 'computers.json')
  let computers = await readComputers(computerFile)
  let selected = localComputer
  let selection = 0
  let local: { runner: Harness; ready: ReturnType<Harness['start']> } | undefined
  let remote: RemoteConnection | undefined
  let window: BrowserWindow | undefined
  let addWindow: BrowserWindow | undefined
  let hostOrigin: string | undefined
  let keyPlan: { selection: number; plan: Awaited<ReturnType<typeof planCredentialCopy>> } | undefined
  let preview: ReturnType<typeof installPreview> | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  let lostAt = 0
  let waking = false
  let manualReconnect = false
  let connecting: number | undefined
  let quitting = false
  let quitAllowed = false
  registerPreviewIpc(() => preview)

  ipcMain.handle('symphonai:computers', event => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame ||
        !hostOrigin || originOf(event.senderFrame.url) !== hostOrigin) throw new Error('Computer settings access refused.')
    return { ...computers, selected: selected.id }
  })

  ipcMain.handle('symphonai:phone', async (event, action: unknown, data: unknown) => {
    if (!window || !selected.remote || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame ||
        !hostOrigin || originOf(event.senderFrame.url) !== hostOrigin) throw new Error('Remote settings access refused.')
    if (action === 'keys-plan') {
      const current = selection
      keyPlan = undefined
      const plan = await planCredentialCopy(selected.id)
      if (current !== selection) throw new Error('The connected computer changed.')
      keyPlan = { selection: current, plan }
      return plan
    }
    if (action === 'keys-copy' && (data === 'new' || data === 'replace')) {
      const pending = keyPlan
      if (!pending || pending.selection !== selection) throw new Error('Review the API key names again before copying.')
      const host = selected
      keyPlan = undefined
      const { plan } = pending
      const overwrite = data === 'replace'
      const sections = [
        ...(plan.added.length ? ['Add: ' + plan.added.join(', ')] : []),
        ...(overwrite && plan.replace.length ? ['Replace: ' + plan.replace.join(', ')] : []),
      ]
      if (!sections.length) return { added: [], replaced: [], skipped: [] }
      const { response } = await dialog.showMessageBox(window, {
        type: 'question', message: `Copy API keys to ${host.label}?`, detail: sections.join('\n'),
        buttons: ['Cancel', overwrite ? 'Copy and replace' : 'Copy'], defaultId: 0, cancelId: 0,
      })
      if (response !== 1) { if (selection === pending.selection) keyPlan ??= pending; return { canceled: true } }
      if (selection !== pending.selection) throw new Error('The connected computer changed.')
      return copyCredentials(host.id, plan, overwrite)
    }
    if (action === 'reconnect') { remote?.disconnect(); return }
    if (action === 'save') {
      if (typeof data !== 'string' || data.length > 65_536) throw new Error('Invalid device certificate.')
      let bundle: { name?: unknown; p12?: unknown }
      try { bundle = JSON.parse(data) ?? {} }
      catch { throw new Error('Invalid device certificate.') }
      const { name, p12 } = bundle
      if (typeof name !== 'string' || !name.trim() || name.length > 80 ||
          typeof p12 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(p12)) throw new Error('Invalid device certificate.')
      const contents = Buffer.from(p12, 'base64')
      if (contents[0] !== 0x30 || contents.toString('base64') !== p12) throw new Error('Invalid device certificate.')
      const fileName = name.trim().replace(/[<>:"/\\|?*\p{Cc}]/gu, '-')
      const result = await dialog.showSaveDialog(window, {
        defaultPath: `SymphonAI-${fileName}.p12`, filters: [{ name: 'PKCS #12 (.p12)', extensions: ['p12'] }],
      })
      if (result.filePath && !result.canceled) { await writeFile(result.filePath, contents, { mode: 0o600 }); return true }
      return false
    }
    const url = phoneURL(data)
    if (action === 'check' && !url.search && !url.hash) {
      return new Promise<boolean>(resolve => {
        const socket = connectTLS({ host: url.hostname, port: Number(url.port), servername: url.hostname })
        const finish = (result: boolean) => { socket.destroy(); resolve(result) }
        socket.once('secureConnect', () => finish(true))
        socket.once('error', error => finish(/certificate required|bad certificate/i.test(error.message)))
        socket.setTimeout(5000, () => finish(false))
      })
    }
    throw new Error('Invalid phone settings request.')
  })

  const known = () => [localComputer, ...computers.hosts]
  async function setDefault(id: string) {
    await saveComputers(computerFile, { ...computers, defaultId: id })
    computers = { ...computers, defaultId: id }
    menu()
  }

  function menu() {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' },
      { label: 'Computer', submenu: [
        ...known().map(computer => ({ label: computer.label, type: 'radio' as const, checked: selected.id === computer.id,
          click: () => select(computer) })),
        { type: 'separator' },
        { label: 'Add computer…', click: () => { void addComputer() } },
        { label: 'Default computer', submenu: known().map(computer => ({ label: computer.label, type: 'radio' as const,
          checked: computers.defaultId === computer.id, click: () => { void setDefault(computer.id).catch(() => dialog.showErrorBox('SymphonAI', 'Could not save the default computer.')) } })) },
      ] }, { role: 'windowMenu' },
    ]))
  }

  async function addComputer() {
    if (addWindow) { addWindow.focus(); return }
    const aliases = await sshAliases()
    if (addWindow || quitting) return
    const form = new BrowserWindow({ width: 460, height: 280, title: 'Add computer', parent: window,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } })
    addWindow = form
    form.once('closed', () => { if (addWindow === form) addWindow = undefined })
    const render = (error?: string) => form.loadURL(page(`<h1>Add computer</h1>
      ${error ? `<p role="alert">${html(error)}</p>` : ''}
      <form method="get" action="${actionScheme}//add/">
      <label>SSH host <input name="host" list="ssh-hosts" placeholder="user@host" autofocus required></label>
      <datalist id="ssh-hosts">${aliases.map(alias => `<option value="${html(alias)}"></option>`).join('')}</datalist>
      <button type="submit">Add</button></form>`))
    form.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    form.webContents.on('will-navigate', event => {
      event.preventDefault()
      const url = URL.parse(event.url)
      if (url?.protocol !== actionScheme || url.hostname !== 'add') return
      const id = url.searchParams.get('host')?.trim() ?? ''
      try { sshArguments(id); if (id === 'local') throw new Error() }
      catch { void render('Enter a valid SSH host or user@host.'); return }
      const existing = computers.hosts.find(computer => computer.id === id)
      const computer = existing ?? { id, label: id, remote: true }
      const next = existing ? computers : { hosts: [...computers.hosts, computer],
        defaultId: computers.hosts.length ? computers.defaultId : id }
      void saveComputers(computerFile, next).then(() => {
        computers = next
        form.close()
        select(computer)
      }, () => { void render('Could not save the computer.') })
    })
    await render()
  }

  function show(url: string, origin?: string, copyCommand?: string) {
    const previous = window
    const next = new BrowserWindow({
      ...(previous && !previous.isDestroyed() ? previous.getBounds() : { width: 1400, height: 900 }),
      title: 'SymphonAI — ' + selected.label,
      webPreferences: {
        contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: true, preload,
        additionalArguments: origin ? ['--symphonai-host-origin=' + origin, '--symphonai-computer=' + JSON.stringify(selected)] : [],
      },
    })
    window = next
    hostOrigin = origin
    next.on('page-title-updated', event => event.preventDefault())
    const contents = next.webContents
    contents.session.setPermissionCheckHandler((sender, permission, requestingOrigin, details) =>
      Boolean(origin && sender === contents && !contents.isDestroyed() && originOf(contents.getURL()) === origin
        && requestingOrigin === origin && details.isMainFrame && allowedPermission(permission)))
    contents.session.setPermissionRequestHandler((sender, permission, callback, details) =>
      callback(Boolean(origin && sender === contents && !contents.isDestroyed() && originOf(contents.getURL()) === origin
        && originOf(details.requestingUrl) === origin && details.isMainFrame && allowedPermission(permission))))
    previous?.destroy()
    if (origin) preview = installPreview(contents, origin, remote)
    else { preview = undefined; contents.on('will-attach-webview', event => event.preventDefault()) }
    contents.on('will-navigate', event => {
      const { url } = event
      if (origin && originOf(url) === origin) return
      event.preventDefault()
      if (contents.getURL().startsWith('data:text/html;') && url.startsWith(actionScheme)) {
        const action = new URL(url).hostname
        if (action === 'retry') select(selected)
        if (action === 'local') select(localComputer)
        if (action === 'copy' && copyCommand) clipboard.writeText(copyCommand)
      } else external(url)
    })
    contents.on('will-redirect', event => {
      const { url, isMainFrame } = event
      if (isMainFrame && originOf(url) !== origin) { event.preventDefault(); external(url) }
    })
    contents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' } })
    void next.loadURL(url).catch(() => {})
  }

  async function stopIdle() {
    clearTimeout(idle)
    const instance = local
    if (!instance || !selected.remote || quitting) return
    try {
      const { url } = await instance.ready
      if (!selected.remote || local !== instance || quitting) return
      const admission = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) })
      const cookie = admission.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
      const response = await fetch(new URL('/symphonai/host-busy', url), { headers: { Cookie: cookie }, signal: AbortSignal.timeout(3000) })
      if (response.ok && (await response.json() as { busy: boolean }).busy === false && selected.remote && local === instance) {
        local = undefined
        await instance.runner.dispose()
        return
      }
    } catch { /* Retain the host if its state could not be verified. */ }
    if (local === instance && selected.remote && !quitting) idle = setTimeout(() => { void stopIdle() }, 3000)
  }

  function scheduleReconnect(seq: number, computer: Computer, reason?: string, install = false) {
    if (quitting || seq !== selection) return
    lostAt ||= Date.now()
    const stalled = Date.now() - lostAt >= 120_000
    const message = `Reconnecting to ${computer.label}…`
    show(statusPage(reason ? message + ' ' + reason : message, stalled || !!reason, true))
    clearTimeout(reconnect)
    const seconds = waking ? 0 : ([1, 2, 5, 10][retries++] ?? 30)
    waking = false
    reconnect = setTimeout(() => { void connectRemote(seq, computer, install) }, seconds * 1000)
  }

  async function connectRemote(seq: number, computer: Computer, install: boolean) {
    const connection = remote
    if (!connection || quitting || seq !== selection || connecting === seq) return
    connecting = seq
    let linger: string | undefined
    try {
      const host = await connection.connect(install, step => {
        if (step.startsWith('To keep ')) { linger = step; return }
        if (seq === selection && !quitting) show(statusPage(`${step} · ${computer.label}`))
      })
      if (quitting || seq !== selection) return
      retries = 0
      lostAt = 0
      show(host.url.href, host.url.origin)
      if (linger) void dialog.showMessageBox({ type: 'info', message: linger })
      void host.closed.then(() => scheduleReconnect(seq, computer))
    } catch (error) {
      if (quitting || seq !== selection) return
      const message = error instanceof Error ? error.message : 'Remote connection failed.'
      if (error instanceof RemoteError && error.kind === 'network') {
        scheduleReconnect(seq, computer, message, install)
      } else {
        manualReconnect = true
        clearTimeout(reconnect)
        if (error instanceof RemoteError && error.kind === 'auth') {
          const key = error.keyPath
          const argument = key && (/^[A-Za-z0-9_./~-]+$/.test(key) && !key.startsWith('-') ? key : "'" + key.replaceAll("'", "'\\''") + "'")
          const command = key ? 'ssh-add --apple-use-keychain ' + (key.startsWith('-') ? '-- ' : '') + argument : 'ssh-copy-id ' + computer.id
          const guidance = key
            ? `Your SSH key ${key} has a passphrase, and SymphonAI can't type it. In Terminal, run ${command} once, then Reconnect.`
            : `The Ubuntu account doesn't know any of this Mac's SSH keys. In Terminal, run ${command}, then Reconnect.`
          show(statusPage(guidance, true, true, command), undefined, command)
        } else show(statusPage(message, true, true))
      }
    } finally { if (connecting === seq) connecting = undefined }
  }

  function select(computer: Computer) {
    if (quitting) return
    const seq = ++selection
    selected = computer
    keyPlan = undefined
    clearTimeout(reconnect)
    clearTimeout(idle)
    remote?.dispose()
    remote = undefined
    retries = 0
    lostAt = 0
    waking = false
    manualReconnect = false
    menu()
    if (computer.remote) {
      remote = new RemoteConnection(computer)
      show(statusPage(`Connecting · ${computer.label}`))
      void stopIdle()
      void connectRemote(seq, computer, true)
      return
    }
    show(statusPage('Starting Harness…'))
    if (!local) {
      const runner = new Harness(app.isPackaged ? process.resourcesPath : undefined)
      const ready = runner.start(message => dialog.showMessageBox({ type: 'info', message, buttons: ['Continue'] }))
      const instance = { runner, ready }
      local = instance
      void ready.then(host => host.exited).catch(() => {}).then(() => {
        if (local !== instance) return
        local = undefined
        void runner.dispose()
        if (!selected.remote && !quitting && seq !== selection) show(statusPage('Harness stopped', true))
      })
    }
    const chosen = local
    void chosen.ready.then(host => {
      if (!quitting && seq === selection) {
        show(host.url.href, host.url.origin)
        void host.exited.then(() => { if (!quitting && seq === selection) show(statusPage('Harness stopped', true)) })
      }
    }, error => {
      if (!quitting && seq === selection) show(statusPage(error instanceof HomeMigrationError ? error.message : 'Harness stopped', true))
    })
  }

  powerMonitor.on('resume', () => {
    if (!selected.remote || quitting || manualReconnect || connecting === selection) return
    if (lostAt) {
      clearTimeout(reconnect)
      void connectRemote(selection, selected, false)
    } else {
      waking = true
      remote?.disconnect()
    }
  })
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus() })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', event => {
    if (quitAllowed) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    clearTimeout(idle)
    clearTimeout(reconnect)
    remote?.dispose()
    void Promise.resolve(local?.runner.dispose()).finally(() => { quitAllowed = true; app.quit() })
  })
  process.on('SIGTERM', () => app.quit())
  process.on('SIGINT', () => app.quit())
  select(known().find(computer => computer.id === computers.defaultId) ?? localComputer)
}

if (app.requestSingleInstanceLock()) void app.whenReady().then(run)
else app.quit()
