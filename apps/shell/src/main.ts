import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { connect as connectTLS } from 'node:tls'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, shell, WebContentsView, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ComputerAction, ComputerCatalog, ComputerEstimate, ComputerRow, ComputerSnapshot } from './computer-contract.js'
import { installPreview, registerPreviewIpc } from './preview.js'
import { Harness } from './harness.js'
import { HomeMigrationError } from './home-data.js'
import { localComputer, readComputers, saveComputers, sshAliases, type Computers } from './computers.js'
import { freeLocalPort, RemoteConnection, type Computer } from './remote-connection.js'
import { copyCredentials, macCredentialSnapshot, planCredentialCopy, RemoteError, syncCredentials, sshArguments } from './remote-install.js'

app.setName('SymphonAI')
const actionScheme = 'symphonai-computer:'
const billedProviders = [
  'deepseek', 'moonshot', 'anthropic', 'openai', 'xai',
]
const html = (text: string) => text.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
const page = (content: string) => 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<meta charset="utf-8"><meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action symphonai-computer:">
<title>SymphonAI</title><style>body{font:menu;display:grid;place-content:center;min-height:85vh;padding:12px}a{color:inherit;margin-right:1em}input{min-width:16em}</style>${content}`)
const statusPage = (message: string) => page(`<h1>${html(message)}</h1>`)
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
  if (url?.protocol !== 'https:' || !url.port || Number(url.port) < 1024 || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid phone address.')
  return url
}

function pairingQR(address: URL, code: string) {
  const link = `symphonai://pair?u=${address.origin}&c=${code}`
  // Pass the link on stdin so the code is absent from process arguments.
  const script = `
ObjC.import('Foundation')
ObjC.import('AppKit')
ObjC.import('CoreImage')
const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
const filter = $.CIFilter.filterWithName('CIQRCodeGenerator')
filter.setValueForKey(input, 'inputMessage')
filter.setValueForKey($('M'), 'inputCorrectionLevel')
const code = filter.outputImage
const rect = code.extent
const image = $.NSImage.alloc.initWithSize(rect.size)
image.lockFocus
code.drawAtPointFromRectOperationFraction(rect.origin, rect, $.NSCompositingOperationCopy, 1)
const bitmap = $.NSBitmapImageRep.alloc.initWithFocusedViewRect(rect)
image.unlockFocus
ObjC.unwrap(bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary).base64EncodedStringWithOptions(0))
`
  return new Promise<string>((resolve, reject) => {
    const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 5000 }, (error, stdout) => {
      const png = stdout.trim()
      if (error || !/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(png)) reject(new Error('Could not draw the pairing code.'))
      else resolve(png)
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(link)
  })
}

type Machine = {
  computer: Computer
  state: ComputerRow['state']
  view?: WebContentsView
  preview?: ReturnType<typeof installPreview>
  origin?: string
  cookie?: string
  remote?: RemoteConnection
  catalog?: ComputerCatalog
  conversationIds?: ReadonlySet<string>
  socketError?: string
  settingsError?: string
  credentialAttempt?: string
  credentialError?: string
  credentialReplacement?: string
  sharedSettings?: string
  command?: string
  generation: number
  retries: number
  timer?: ReturnType<typeof setTimeout>
  ready: boolean
  connecting?: boolean
  startupUnavailable?: boolean
  pending?: ComputerAction
}

async function run() {
  const computerFile = join(app.getPath('userData'), 'computers.json')
  let computers = await readComputers(computerFile)
  const window = new BrowserWindow({ width: 1400, height: 900, title: 'SymphonAI — This Mac',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const machines = new Map<string, Machine>()
  const senderMachine = new Map<WebContents, Machine>()
  const mobile = { port: await freeLocalPort(), secret: randomBytes(32).toString('hex') }
  const mobileDirectory = await mkdtemp(join(tmpdir(), 'symphonai-mobile-'))
  const secretFile = join(mobileDirectory, 'secret')
  await writeFile(secretFile, mobile.secret, { mode: 0o600, flag: 'wx' })
  process.env.SYMPHONAI_MOBILE = JSON.stringify({ port: mobile.port, secretFile, computer: 'mac', version: app.getVersion() })
  const local = new Harness(app.isPackaged ? process.resourcesPath : undefined)
  let addWindow: BrowserWindow | undefined
  let selected = 'local'
  let startup: string | undefined = computers.defaultId
  let selection = 0
  let keyPlan: { selection: number; plan: Awaited<ReturnType<typeof planCredentialCopy>> } | undefined
  let quitting = false
  let quitAllowed = false
  let refreshing = false
  let lastPoll = Number.NEGATIVE_INFINITY
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  // Leave time for the request and renderer update within the five-second target.
  const catalogInterval = 4750

  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]))
  void window.loadURL(statusPage('Starting Harness…')).catch(() => {})
  registerPreviewIpc(contents => senderMachine.get(contents)?.preview)

  function publish() {
    for (const machine of machines.values()) {
      const contents = machine.view?.webContents
      if (contents && !contents.isDestroyed()) contents.send('symphonai:computers-change')
    }
  }

  function checkSender(event: IpcMainInvokeEvent) {
    const machine = senderMachine.get(event.sender)
    if (!machine?.origin || event.senderFrame !== event.sender.mainFrame ||
        originOf(event.senderFrame.url) !== machine.origin) throw new Error('Computer settings access refused.')
    return machine
  }

  function snapshot(): ComputerSnapshot {
    return { selected, defaultId: computers.defaultId, computers: [...machines.values()].map(machine => {
      const visible = (row: { id: string }) => machine.conversationIds?.has(row.id) === true
      const catalog = machine.catalog && {
        workspaces: machine.catalog.workspaces.map(workspace => ({ ...workspace, conversations: workspace.conversations.filter(visible) })),
        ungrouped: machine.catalog.ungrouped.filter(visible),
      }
      return { ...machine.computer, state: machine.state, catalog,
        error: machine.socketError, settingsError: [machine.settingsError, machine.credentialError, machine.credentialReplacement].filter(Boolean).join(' · ') || undefined, canCopy: !!machine.command, collapsed: computers.collapsed?.[machine.computer.id] === true }
    }) }
  }

  function resize() {
    const { width, height } = window.getContentBounds()
    for (const machine of machines.values()) machine.view?.setBounds({ x: 0, y: 0, width, height })
  }
  window.on('resize', resize)

  function choose(machine: Machine) {
    if (!machine.view) return
    if (selected !== machine.computer.id) {
      selected = machine.computer.id
      selection++
      keyPlan = undefined
    }
    window.setTitle('SymphonAI — ' + machine.computer.label)
    for (const view of machines.values()) view.view?.setVisible(view === machine)
    machine.view.webContents.focus()
    publish()
  }

  function detach(machine: Machine) {
    const view = machine.view
    machine.view = undefined
    machine.origin = undefined
    machine.ready = false
    if (!view) return
    senderMachine.delete(view.webContents)
    window.contentView.removeChildView(view)
    view.webContents.close({ waitForBeforeUnload: false })
  }

  function configureView(machine: Machine, origin: string) {
    if (machine.view && machine.origin === origin) return machine.view
    detach(machine)
    const partition = createHash('sha256').update(machine.computer.id).digest('hex').slice(0, 20)
    const view = new WebContentsView({ webPreferences: {
      contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: true, preload,
      partition: 'persist:symphonai-host-' + partition,
      additionalArguments: ['--symphonai-host-origin=' + origin, '--symphonai-computer=' + JSON.stringify(machine.computer)],
    } })
    machine.view = view
    machine.origin = origin
    const contents = view.webContents
    senderMachine.set(contents, machine)
    contents.session.setPermissionCheckHandler((sender, permission, requestingOrigin, details) =>
      Boolean(sender === contents && !contents.isDestroyed() && originOf(contents.getURL()) === origin &&
        requestingOrigin === origin && details.isMainFrame && allowedPermission(permission)))
    contents.session.setPermissionRequestHandler((sender, permission, callback, details) =>
      callback(Boolean(sender === contents && !contents.isDestroyed() && originOf(contents.getURL()) === origin &&
        originOf(details.requestingUrl) === origin && details.isMainFrame && allowedPermission(permission))))
    machine.preview = installPreview(contents, origin, machine.remote, 'persist:symphonai-preview-' + partition)
    contents.on('will-navigate', event => {
      if (originOf(event.url) !== origin) { event.preventDefault(); external(event.url) }
    })
    contents.on('will-redirect', event => {
      if (event.isMainFrame && originOf(event.url) !== origin) { event.preventDefault(); external(event.url) }
    })
    contents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' } })
    contents.on('did-start-navigation', event => {
      if (event.isMainFrame && !event.isSameDocument) machine.ready = false
    })
    window.contentView.addChildView(view)
    resize()
    view.setVisible(selected === machine.computer.id)
    return view
  }

  function deliver(machine: Machine) {
    if (machine.ready && machine.pending && machine.view && machine.state === 'connected') {
      machine.view.webContents.send('symphonai:computer-action', machine.pending)
      machine.pending = undefined
    }
  }

  function open(machine: Machine, command?: ComputerAction) {
    if (machine.state !== 'connected' || !machine.view) return
    startup = undefined
    if (command) machine.pending = command
    choose(machine)
    deliver(machine)
  }

  async function fetchCatalog(machine: Machine) {
    const { origin, cookie, generation } = machine
    if (!origin || !cookie || machine.state !== 'connected') return
    try {
      const response = await fetch(origin + '/symphonai/sessions', {
        headers: { Cookie: cookie }, redirect: 'error', signal: AbortSignal.timeout(3500),
      })
      if (!response.ok || machine.generation !== generation || machine.state !== 'connected') return
      const data = await response.json() as ComputerCatalog
      if (Array.isArray(data.workspaces) && Array.isArray(data.ungrouped) && machine.generation === generation &&
          machine.state === 'connected' && JSON.stringify(data) !== JSON.stringify(machine.catalog)) {
        machine.catalog = data
        publish()
      }
    } catch { /* Retain the last catalogue during transport failures. */ }
  }

  async function fetchProviderEstimate(machine: Machine): Promise<ComputerEstimate | undefined> {
    const { origin, cookie, generation, computer } = machine
    if (machine.state !== 'connected') return
    const result = { id: computer.id, label: computer.label }
    if (!origin || !cookie) return result
    try {
      const response = await fetch(origin + '/symphonai/provider-estimates', {
        headers: { Cookie: cookie }, redirect: 'error', signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) return result
      const data = await response.json() as NonNullable<ComputerEstimate['estimate']>
      if (!Number.isSafeInteger(data.month) || typeof data.partial !== 'boolean' || !data.amounts) return result
      const amounts: Record<string, number | null> = {}
      for (const id of billedProviders) {
        const amount = data.amounts[id]
        if (amount !== null && !(typeof amount === 'number' && Number.isFinite(amount))) return result
        amounts[id] = amount
      }
      if (machine.generation !== generation || machine.state !== 'connected' || machines.get(computer.id) !== machine) return
      return { ...result, estimate: { month: data.month, partial: data.partial, amounts } }
    } catch { return result }
  }

  async function poll() {
    clearTimeout(pollTimer)
    if (quitting || refreshing || !window.isFocused()) return
    const delay = lastPoll + catalogInterval - Date.now()
    if (delay > 0) {
      pollTimer = setTimeout(() => { void poll() }, delay)
      return
    }
    refreshing = true
    lastPoll = Date.now()
    try { await Promise.all([...machines.values()].map(fetchCatalog)) }
    finally {
      refreshing = false
      if (!quitting && window.isFocused()) {
        pollTimer = setTimeout(() => { void poll() }, Math.max(0, lastPoll + catalogInterval - Date.now()))
      }
    }
  }

  const settingsURL = '/symphonai/shared-settings'
  let syncing = false
  async function syncSettings() {
    if (syncing || quitting || localMachine.state !== 'connected' || !localMachine.origin || !localMachine.cookie) return
    const peers = [...machines.values()].filter(peer => peer.remote && peer.state === 'connected' && peer.origin && peer.cookie)
    if (!peers.length) return
    syncing = true
    try {
      const source = await fetch(localMachine.origin + settingsURL, {
        headers: { Cookie: localMachine.cookie }, redirect: 'error', signal: AbortSignal.timeout(3500),
      })
      if (!source.ok) return
      const body = JSON.stringify(await source.json())
      await Promise.all(peers.map(async peer => {
        if (peer.sharedSettings === body || peer.state !== 'connected' || !peer.origin || !peer.cookie) return
        const generation = peer.generation
        const update = async () => {
          try {
            const response = await fetch(peer.origin + settingsURL, {
              method: 'POST', headers: { Cookie: peer.cookie!, 'Content-Type': 'application/json' },
              body, redirect: 'error', signal: AbortSignal.timeout(12000),
            })
            if (response.ok) return
            const result = await response.json().catch(() => undefined) as { error?: unknown } | undefined
            return typeof result?.error === 'string' ? result.error.slice(0, 500) : 'The remote rejected shared settings.'
          } catch { return 'The remote could not receive shared settings.' }
        }
        const error = await update()
        if (generation !== peer.generation || peer.state !== 'connected') return
        if (!error) peer.sharedSettings = body
        if (error !== peer.settingsError) { peer.settingsError = error; publish() }
      }))
    } catch { /* The next poll reads the Mac's current profile again. */ }
    finally { syncing = false }
  }

  let syncingCredentials = false
  async function syncApiKeys() {
    if (syncingCredentials || quitting || localMachine.state !== 'connected' || !localMachine.origin || !localMachine.cookie) return
    const peers = [...machines.values()].filter(peer => peer.remote && peer.state === 'connected')
    if (!peers.length) return
    syncingCredentials = true
    try {
      const response = await fetch(localMachine.origin + '/symphonai/inference-references', {
        headers: { Cookie: localMachine.cookie }, redirect: 'error', signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error('This Mac’s provider key names are unavailable.')
      const snapshot = await macCredentialSnapshot(await response.json())
      const revision = createHash('sha256').update(snapshot).digest('hex')
      await Promise.all(peers.map(async peer => {
        if (peer.state !== 'connected' || peer.credentialAttempt === revision) return
        const generation = peer.generation
        peer.credentialAttempt = revision
        try {
          const replaced = await syncCredentials(peer.computer.id, snapshot)
          if (peer.generation !== generation || peer.state !== 'connected') return
          peer.credentialError = undefined
          if (replaced.length) peer.credentialReplacement = 'Replaced with the Mac’s API keys: ' + replaced.join(', ')
        } catch (error) {
          if (peer.generation !== generation || peer.state !== 'connected') return
          peer.credentialError = error instanceof Error ? error.message : 'Could not sync API keys to Ubuntu.'
        }
        publish()
      }))
    } catch (error) {
      for (const peer of peers) peer.credentialError = error instanceof Error ? error.message : 'Could not read this Mac’s API keys.'
      publish()
    } finally { syncingCredentials = false }
  }

  function linked(machine: Machine, url: URL, cookie: string) {
    const view = configureView(machine, url.origin)
    machine.state = 'connected'
    machine.cookie = cookie
    machine.sharedSettings = undefined
    machine.credentialAttempt = undefined
    machine.credentialReplacement = undefined
    machine.command = undefined
    machine.socketError = undefined
    machine.retries = 0
    machine.startupUnavailable = false
    machine.ready = false
    void view.webContents.loadURL(url.href).catch(() => {})
    if (startup === machine.computer.id || selected === machine.computer.id) choose(machine)
    if (startup === machine.computer.id) startup = undefined
    publish()
    void fetchCatalog(machine)
    void syncSettings()
    void syncApiKeys()
  }

  function retry(machine: Machine, install: boolean, immediate = false) {
    if (quitting) return
    clearTimeout(machine.timer)
    machine.state = machine.startupUnavailable ? 'offline' : 'reconnecting'
    const seconds = immediate ? 0 : ([1, 2, 5, 10][machine.retries++] ?? 30)
    machine.timer = setTimeout(() => { void connect(machine, install) }, seconds * 1000)
    publish()
  }

  async function connect(machine: Machine, install: boolean) {
    if (quitting || !machine.remote || machine.connecting) return
    machine.connecting = true
    clearTimeout(machine.timer)
    machine.timer = undefined
    const generation = ++machine.generation
    machine.state = machine.startupUnavailable ? 'offline' : 'reconnecting'
    publish()
    let linger: string | undefined
    try {
      const host = await machine.remote.connect(install, step => {
        if (step.startsWith('To keep ')) linger = step
      })
      if (quitting || generation !== machine.generation) return
      linked(machine, host.url, host.cookie)
      if (linger) void dialog.showMessageBox(window, { type: 'info', message: linger })
      void host.closed.then(() => {
        if (generation !== machine.generation || quitting) return
        retry(machine, false)
      })
    } catch (error) {
      if (quitting || generation !== machine.generation) return
      if (startup === machine.computer.id) {
        startup = undefined
        machine.startupUnavailable = true
      }
      machine.socketError = error instanceof Error ? error.message : 'Remote connection failed.'
      machine.command = undefined
      if (error instanceof RemoteError && error.kind === 'network') {
        retry(machine, install)
        return
      }
      if (error instanceof RemoteError && error.kind === 'auth') {
        const key = error.keyPath
        const argument = key && (/^[A-Za-z0-9_./~-]+$/.test(key) && !key.startsWith('-') ? key : "'" + key.replaceAll("'", "'\\''") + "'")
        const command = key ? 'ssh-add --apple-use-keychain ' + (key.startsWith('-') ? '-- ' : '') + argument : 'ssh-copy-id ' + machine.computer.id
        machine.command = command
        machine.socketError = key
          ? `Your SSH key ${key} has a passphrase, and SymphonAI can't type it. In Terminal, run ${command} once, then Reconnect.`
          : `The Ubuntu account doesn't know any of this Mac's SSH keys. In Terminal, run ${command}, then Reconnect.`
      }
      machine.state = 'offline'
      publish()
    } finally { machine.connecting = false }
  }

  function addRemote(computer: Computer) {
    const machine: Machine = { computer, remote: new RemoteConnection(computer, mobile), generation: 0,
      retries: 0, ready: false, state: 'reconnecting' }
    machines.set(computer.id, machine)
    void connect(machine, true)
  }

  const localMachine: Machine = { computer: localComputer, generation: 0, retries: 0, ready: false, state: 'reconnecting' }
  machines.set('local', localMachine)
  async function startLocal() {
    localMachine.generation++
    try {
      const host = await local.start(message => dialog.showMessageBox(window, { type: 'info', message, buttons: ['Continue'] }))
      if (quitting) return
      const admission = await fetch(host.url, { redirect: 'manual', signal: AbortSignal.timeout(4000) })
      if (quitting) return
      linked(localMachine, host.url, admission.headers.getSetCookie().map(line => line.split(';')[0]).join('; '))
      await host.exited
      if (quitting) return
      localMachine.state = 'reconnecting'
      localMachine.socketError = 'The local Harness host stopped.'
      publish()
      localMachine.timer = setTimeout(() => { void startLocal() }, 1000)
    } catch (error) {
      if (quitting) return
      localMachine.state = 'offline'
      localMachine.socketError = error instanceof HomeMigrationError ? error.message : 'The local Harness host could not start.'
      void window.loadURL(statusPage(localMachine.socketError)).catch(() => {})
      publish()
    }
  }
  void startLocal()
  for (const computer of computers.hosts) addRemote(computer)

  let storeWrites = Promise.resolve()
  function changeComputers(update: (current: Computers) => Computers) {
    const operation = storeWrites.then(async () => {
      const next = update(computers)
      if (next === computers) return
      await saveComputers(computerFile, next)
      computers = next
    })
    storeWrites = operation.catch(() => {})
    return operation
  }

  async function addComputer() {
    if (addWindow) { addWindow.focus(); return }
    const aliases = await sshAliases()
    if (addWindow || quitting) return
    const form = new BrowserWindow({ width: 460, height: 280, title: 'Add computer', parent: window, modal: true,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } })
    addWindow = form
    let submitting = false
    form.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault()
        form.close()
      }
    })
    form.once('closed', () => { if (addWindow === form) addWindow = undefined })
    const render = (error?: string) => form.loadURL(page(`<h1>Add computer</h1>
      ${error ? `<p role="alert">${html(error)}</p>` : ''}
      <form method="get" action="${actionScheme}//add/">
      <label>SSH host <input name="host" list="ssh-hosts" placeholder="user@host" autofocus required></label>
      <datalist id="ssh-hosts">${aliases.map(alias => `<option value="${html(alias)}"></option>`).join('')}</datalist>
      <button type="submit">Add</button> <a href="${actionScheme}//cancel/">Cancel</a></form>`))
    form.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    form.webContents.on('will-navigate', event => {
      event.preventDefault()
      const url = URL.parse(event.url)
      if (url?.protocol !== actionScheme) return
      if (url.hostname === 'cancel') { form.close(); return }
      if (url.hostname !== 'add' || submitting) return
      const id = url.searchParams.get('host')?.trim() ?? ''
      try { sshArguments(id); if (id === 'local') throw new Error() }
      catch { void render('Enter a valid SSH host or user@host.'); return }
      submitting = true
      const computer = { id, label: id, remote: true, addedAt: new Date().toISOString() }
      void changeComputers(current => form.isDestroyed() || current.hosts.some(row => row.id === id) ? current : {
        ...current, hosts: [...current.hosts, computer], defaultId: current.hosts.length ? current.defaultId : id,
      }).then(() => {
        if (!form.isDestroyed()) form.close()
        if (computers.hosts.some(host => host.id === id) && !machines.has(id)) addRemote(computer)
        publish()
      }, () => {
        submitting = false
        if (!form.isDestroyed()) void render('Could not save the computer.')
      })
    })
    await render()
  }

  ipcMain.handle('symphonai:computers', async (event, action: unknown, id: unknown, value: unknown) => {
    const source = checkSender(event)
    if (action === 'snapshot') return snapshot()
    if (action === 'ready') { source.ready = true; deliver(source); return }
    if (action === 'conversation-ids') {
      if (!Array.isArray(id) || id.some(item => typeof item !== 'string')) {
        throw new Error('Invalid conversation list.')
      }
      const ids = new Set<string>(id)
      if (source.conversationIds?.size === ids.size && [...ids].every(item => source.conversationIds?.has(item))) return
      source.conversationIds = ids
      publish()
      return
    }
    if (source.computer.id !== selected) throw new Error('Switch to this computer before making changes.')
    if (action === 'open-configuration') {
      if (!localMachine.origin || !localMachine.cookie) throw new Error('The Mac configuration is unavailable.')
      const response = await fetch(localMachine.origin + '/symphonai/configuration-document', {
        method: 'POST', headers: { Cookie: localMachine.cookie }, redirect: 'error', signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error('The Mac configuration is unavailable.')
      const { path } = await response.json() as { path?: string }
      if (!path || !isAbsolute(path)) throw new Error('The Mac configuration path is unavailable.')
      await new Promise<void>((resolve, reject) => {
        execFile('/usr/bin/open', ['-t', path], { timeout: 5000 }, error => error ? reject(error) : resolve())
      })
      return
    }
    if (action === 'provider-billing') {
      if (!localMachine.origin || !localMachine.cookie) throw new Error('Mac billing is unavailable.')
      const response = await fetch(localMachine.origin + '/symphonai/providers', {
        headers: { Cookie: localMachine.cookie }, redirect: 'error', signal: AbortSignal.timeout(60_000),
      })
      if (!response.ok) throw new Error('Mac billing is unavailable.')
      return response.json()
    }
    if (action === 'provider-estimates') {
      const current = selection
      const reports = await Promise.all([...machines.values()].map(fetchProviderEstimate))
      return current === selection ? reports.filter(row => row !== undefined) : []
    }
    if (action === 'add') { await addComputer(); return }
    const machine = typeof id === 'string' ? machines.get(id) : undefined
    if (!machine) throw new Error('Computer is unavailable.')
    if (action === 'open') {
      if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new Error('Invalid conversation.')
      open(machine, { type: 'open', sessionId: value })
    } else if (action === 'new') {
      if (machine.state !== 'connected' || !machine.view) throw new Error('Computer is unavailable.')
      if (typeof value !== 'string' || value.length > 1_000_000) throw new Error('Invalid conversation draft.')
      open(machine, { type: 'new', draft: value })
    } else if (action === 'activate') open(machine)
    else if (action === 'copy' && machine.command) clipboard.writeText(machine.command)
    else if (action === 'retry' && machine.remote && machine.state !== 'connected') {
      machine.retries = 0
      void connect(machine, true)
    } else if (action === 'collapse' && typeof value === 'boolean') {
      await changeComputers(current => ({ ...current, collapsed: { ...current.collapsed, [machine.computer.id]: value } }))
      publish()
    } else if (action === 'default') {
      await changeComputers(current => ({ ...current, defaultId: machine.computer.id }))
      publish()
    } else if (action === 'rename' && machine.remote && typeof value === 'string' && value.trim() && value.trim().length <= 80) {
      const label = value.trim()
      await changeComputers(current => ({ ...current, hosts: current.hosts.map(host =>
        host.id === machine.computer.id ? { ...host, label } : host) }))
      machine.computer = { ...machine.computer, label }
      if (selected === machine.computer.id) window.setTitle('SymphonAI — ' + label)
      publish()
    } else if (action === 'remove' && machine.remote) {
      await changeComputers(current => ({ ...current, hosts: current.hosts.filter(host => host.id !== machine.computer.id),
        defaultId: current.defaultId === machine.computer.id ? 'local' : current.defaultId }))
      machine.generation++
      clearTimeout(machine.timer)
      machine.remote.dispose()
      detach(machine)
      machines.delete(machine.computer.id)
      if (selected === machine.computer.id) {
        selected = 'local'
        selection++
        keyPlan = undefined
        choose(localMachine)
      }
      publish()
    }
  })

  ipcMain.handle('symphonai:phone', async (event, action: unknown, data: unknown) => {
    const source = checkSender(event)
    if (!source.remote || source.computer.id !== selected) throw new Error('Remote settings access refused.')
    if (action === 'keys-plan') {
      const current = selection
      keyPlan = undefined
      const plan = await planCredentialCopy(source.computer.id)
      if (current !== selection) throw new Error('The connected computer changed.')
      keyPlan = { selection: current, plan }
      return plan
    }
    if (action === 'keys-copy' && (data === 'new' || data === 'replace')) {
      const pending = keyPlan
      if (!pending || pending.selection !== selection) throw new Error('Review the API key names again before copying.')
      const host = source.computer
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
    if (action === 'reconnect') { source.remote.disconnect(); return }
    if (action !== 'pairing-qr' && action !== 'check') throw new Error('Invalid phone settings request.')
    let url: URL
    let code: string | undefined
    if (action === 'pairing-qr') {
      if (typeof data !== 'string' || data.length > 1024) throw new Error('Invalid pairing request.')
      const [address, pairingCode, ...extra] = data.split(' ')
      if (!pairingCode || !/^[A-Za-z0-9_-]{22}$/.test(pairingCode) || extra.length) throw new Error('Invalid pairing request.')
      url = phoneURL(address)
      code = pairingCode
    } else {
      url = phoneURL(data)
    }

    const { origin, cookie, generation } = source
    if (!origin || !cookie || source.state !== 'connected') throw new Error('Remote settings access refused.')
    const current = selection
    const configuration = await fetch(origin + '/symphonai/phone', {
      headers: { Cookie: cookie }, redirect: 'error', signal: AbortSignal.timeout(5000),
    }).then(response => response.ok ? response.json() : undefined).catch(() => undefined)
    if (selection !== current || source.generation !== generation || source.state !== 'connected' ||
        source.origin !== origin || !configuration || configuration.enabled !== true ||
        configuration.domain !== url.hostname || configuration.externalPort !== Number(url.port)) {
      throw new Error('The address does not match phone access on the connected computer.')
    }
    if (code) return pairingQR(url, code)
    return new Promise<boolean>(resolve => {
      const socket = connectTLS({ host: url.hostname, port: Number(url.port), servername: url.hostname })
      const finish = (result: boolean) => { socket.destroy(); resolve(result) }
      socket.once('secureConnect', () => finish(true))
      socket.once('error', error => finish(/certificate required|bad certificate/i.test(error.message)))
      socket.setTimeout(5000, () => finish(false))
    })
  })

  const sharedSettingsTimer = setInterval(() => { void syncSettings(); void syncApiKeys() }, 2000)
  window.on('focus', () => { void poll() })
  window.on('blur', () => { clearTimeout(pollTimer) })
  void poll()
  powerMonitor.on('resume', () => {
    for (const machine of machines.values()) {
      if (!machine.remote || machine.state === 'offline') continue
      if (machine.state === 'connected') machine.remote.disconnect()
      else if (machine.timer) retry(machine, !machine.view, true)
    }
  })
  app.on('second-instance', () => { if (window.isMinimized()) window.restore(); window.focus() })
  window.on('close', event => { if (!quitAllowed) { event.preventDefault(); app.quit() } })
  app.on('before-quit', event => {
    if (quitAllowed) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    clearInterval(sharedSettingsTimer)
    clearTimeout(pollTimer)
    for (const machine of machines.values()) {
      clearTimeout(machine.timer)
      machine.remote?.dispose()
      detach(machine)
    }
    void local.dispose().finally(() => rm(mobileDirectory, { recursive: true, force: true }))
      .finally(() => { quitAllowed = true; app.quit() })
  })
  process.on('SIGTERM', () => app.quit())
  process.on('SIGINT', () => app.quit())
}

if (app.requestSingleInstanceLock()) void app.whenReady().then(run)
else app.quit()
