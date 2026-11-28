import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { connect as connectTLS } from 'node:tls'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, shell, WebContentsView, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ComputerAction, ComputerCatalog, ComputerEstimate, ComputerRow, ComputerSnapshot, NotchActivity, NotchPreferences } from './computer-contract.js'
import { installPreview, registerPreviewIpc } from './preview.js'
import { Harness } from './harness.js'
import { NotchHelper, islandSessions, parseNotchActivity } from './notch.js'
import { NotchAlerts } from './notch-alerts.js'
import { memoryChannel } from './memory-channel.js'
import { HomeMigrationError } from './home-data.js'
import { localComputer, readComputers, saveComputers, sshAliases, type Computers } from './computers.js'
import { freeLocalPort, RemoteConnection, type Computer } from './remote-connection.js'
import { copyCredentials, clearMacBilling, migrateHubCredentials, planCredentialCopy, pullHubCredentials, RemoteError, sshArguments } from './remote-install.js'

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
const openingPage = (label = 'Starting…', actions = '') => page(`<style>
  body{box-sizing:border-box;margin:0;min-height:100vh;text-align:center}
  main{display:grid;justify-items:center;gap:12px}
  .mark{font-size:40px;line-height:1}
  h1{margin:0;font-size:16px;font-weight:500}
  nav{display:flex;gap:8px}
  nav a{margin:0;border:1px solid color-mix(in srgb,currentColor 24%,transparent);border-radius:7px;padding:6px 10px;text-decoration:none}
  nav a:focus-visible,nav a:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
</style><main><span class="mark" aria-label="SymphonAI">♫</span><h1>${html(label)}</h1>${actions}</main>`)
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
  notchActivity?: NotchActivity[]
  notchReachable?: boolean
  notchFailures?: Map<string, number>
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
  sessionTitle?: string
  expectedOpen?: string
}

async function run() {
  const computerFile = join(app.getPath('userData'), 'computers.json')
  let computers = await readComputers(computerFile)
  const catalogFile = join(app.getPath('userData'), 'session-catalog.json')
  const catalogCache: Record<string, ComputerCatalog> = await readFile(catalogFile, 'utf8').then(JSON.parse).catch(() => ({}))
  let catalogWrites = Promise.resolve()
  const lastFile = join(app.getPath('userData'), 'last-conversation.json')
  const saved = await readFile(lastFile, 'utf8').then(JSON.parse).catch(() => undefined) as { owner?: unknown; id?: unknown } | undefined
  const last = typeof saved?.owner === 'string' && typeof saved.id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(saved.id) &&
    (saved.owner === 'local' || computers.hosts.some(host => host.id === saved.owner))
    ? { owner: saved.owner, id: saved.id } : undefined
  const window = new BrowserWindow({ width: 1400, height: 900, title: 'SymphonAI',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  let basePage = openingPage()
  void window.loadURL(basePage).catch(() => {})
  const machines = new Map<string, Machine>()
  const notchFile = join(app.getPath('userData'), 'notch.json')
  const savedNotch = await readFile(notchFile, 'utf8').then(value => JSON.parse(value)).catch(() => undefined)
  let notchPreferences: NotchPreferences = { enabled: savedNotch?.enabled !== false, sounds: savedNotch?.sounds === true }
  let notchWrites = Promise.resolve()
  const senderMachine = new Map<WebContents, Machine>()
  const mobile = { port: await freeLocalPort(), secret: randomBytes(32).toString('hex') }
  const mobileDirectory = await mkdtemp(join(tmpdir(), 'symphonai-mobile-'))
  const secretFile = join(mobileDirectory, 'secret')
  await writeFile(secretFile, mobile.secret, { mode: 0o600, flag: 'wx' })
  if (computers.defaultId !== 'local') process.env.SYMPHONAI_BILLING_MANAGED = '1'
  process.env.SYMPHONAI_MOBILE = JSON.stringify({ port: mobile.port, secretFile, computer: 'mac', version: app.getVersion() })
  const local = new Harness(app.isPackaged ? process.resourcesPath : undefined)
  let addWindow: BrowserWindow | undefined
  let selected = ''
  let startup: string | undefined = last?.owner ?? computers.defaultId
  let startupAction: ComputerAction | undefined = last ? { type: 'open', sessionId: last.id } : { type: 'new', draft: '' }
  let conversationWrites = Promise.resolve()
  let lastRecorded = last
  let switchTarget: Machine | undefined
  let switchTimer: ReturnType<typeof setTimeout> | undefined
  let offlineTarget: string | undefined
  let missingSession = false
  let selection = 0
  let keyPlan: { selection: number; plan: Awaited<ReturnType<typeof planCredentialCopy>> } | undefined
  let quitting = false
  let quitAllowed = false
  let refreshing = false
  let lastPoll = Number.NEGATIVE_INFINITY
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  // Leave time for the request and renderer update within the five-second target.
  const catalogInterval = 4750

  const notch = new NotchHelper(app.isPackaged ? process.resourcesPath : undefined, (device, conversation, reveal) => {
    const machine = machines.get(device)
    if (!machine || machine.state !== 'connected' || !machine.notchReachable) return
    open(machine, { type: 'open', sessionId: conversation, reveal })
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    app.focus({ steal: true })
  })
  const notchAlerts = new NotchAlerts(alert => notch.alert(alert),
    (device, conversation, key) => notch.clear(device, conversation, key),
    (device, conversation) => selected === device && lastRecorded?.owner === device && lastRecorded.id === conversation &&
      window.isVisible() && !window.isMinimized() && window.isFocused())
  function disconnectNotch(machine: Machine) {
    notchAlerts.disconnected(machine.computer.id)
    notch.disconnected(machine.computer.id)
    machine.notchFailures?.clear()
  }
  function publishNotch() {
    if (!notchPreferences.enabled || quitting) return
    for (const machine of machines.values()) if (machine.state !== 'connected') disconnectNotch(machine)
    notch.update(islandSessions([...machines.values()].filter(machine => machine.state === 'connected' && machine.notchReachable)
      .map(machine => {
        const conversations = [...(machine.catalog?.ungrouped ?? []),
          ...(machine.catalog?.workspaces.flatMap(workspace => workspace.conversations) ?? [])]
        const waiting = new Set(conversations.filter(row => row.waiting).map(row => row.id))
        return { ...machine.computer, activity: (machine.notchActivity ?? []).filter(agent => !waiting.has(agent.agent)) }
      })))
  }
  notch.preferences(notchPreferences)

  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]))
  registerPreviewIpc(contents => senderMachine.get(contents)?.preview)

  function publish() {
    publishNotch()
    if (offlineTarget || startup) showOffline()
    for (const machine of machines.values()) {
      const contents = machine.view?.webContents
      if (contents && !contents.isDestroyed()) contents.send('symphonai:computers-change')
      machine.preview?.publishComputers()
    }
  }

  function showOffline() {
    const id = offlineTarget || startup
    const owner = id && machines.get(id)
    if (!owner) return
    const targetId = owner.computer.id
    if (!selected) {
      const failed = !!offlineTarget || missingSession
      const label = missingSession ? 'Conversation is unavailable' :
        targetId === 'local' ? 'This Mac could not start' : targetId === computers.defaultId ? 'Home is offline' : owner.computer.label + ' is offline'
      const reconnect = actionScheme + '//retry/?owner=' + encodeURIComponent(targetId)
      const links = failed ? `<nav>${missingSession ? '' : `<a href="${html(reconnect)}">Reconnect</a>`}
        ${targetId !== 'local' || missingSession ? `<a href="${actionScheme}//open-local/">Open This Mac</a>` : ''}</nav>` : ''
      updateFallback(failed ? openingPage(label, links) : openingPage())
      return
    }
    const render = snapshot().computers.map(computer => {
      const link = (row: ComputerCatalog['ungrouped'][number]) => {
        const url = new URL(actionScheme + '//session/')
        url.searchParams.set('owner', computer.id)
        url.searchParams.set('id', row.id)
        return `<li><a href="${html(url.href)}">${html(row.title)}</a></li>`
      }
      return `<details ${computer.collapsed ? '' : 'open'} class="${computer.state === 'connected' ? '' : 'offline'}"><summary>${html(computer.label)}</summary>
        ${computer.catalog?.workspaces.map(workspace => workspace.conversations.length ?
          `<details open><summary>${html(workspace.title)}</summary><ul>${workspace.conversations.map(link).join('')}</ul></details>` : '').join('') ?? ''}
        <ul>${computer.catalog?.ungrouped.map(link).join('') ?? ''}</ul></details>`
    }).join('')
    const reconnect = new URL(actionScheme + '//retry/')
    reconnect.searchParams.set('owner', targetId)
    const label = missingSession ? 'Conversation is unavailable' :
      offlineTarget ? (targetId === computers.defaultId ? 'Home' : owner.computer.label) + ' is offline' : 'Loading…'
    const next = page(`<style>body{margin:0;display:grid;grid-template-columns:minmax(190px,260px) 1fr;place-content:stretch;padding:0;min-height:100vh}
      aside{padding:20px 12px;border-inline-end:1px solid color-mix(in srgb,currentColor 18%,transparent);overflow:auto}
      section{display:grid;place-content:center;text-align:center} ul{list-style:none;margin:0;padding:0 0 0 18px}
      summary,li{padding:4px;cursor:pointer} summary+details{margin-left:12px}.offline ul{opacity:.55}</style>
      <aside aria-label="Computers"><strong>SymphonAI</strong>${render}</aside><section><h1>${html(label)}</h1>
      ${offlineTarget && !missingSession ? `<a href="${html(reconnect.href)}">Reconnect</a>` : ''}</section>`)
    updateFallback(next)
  }

  function updateFallback(next: string) {
    if (basePage !== next) {
      basePage = next
      void window.loadURL(next).catch(() => {})
    }
    for (const machine of machines.values()) machine.view?.setVisible(false)
  }

  window.webContents.on('will-navigate', event => {
    event.preventDefault()
    const url = URL.parse(event.url)
    if (url?.protocol !== actionScheme) return
    if (!selected && url.hostname === 'open-local') {
      clearTimeout(switchTimer)
      switchTarget = undefined
      startup = 'local'
      offlineTarget = undefined
      missingSession = false
      startupAction = { type: 'new', draft: '' }
      if (localMachine.state === 'connected') open(localMachine, startupAction)
      else if (localMachine.state === 'offline') void startLocal()
      showOffline()
      return
    }
    const target = machines.get(url.searchParams.get('owner') ?? '')
    if (!target) return
    if (url.hostname === 'retry' && target.state === 'offline') {
      if (!selected && offlineTarget === target.computer.id && !target.connecting) {
        offlineTarget = undefined
        target.startupUnavailable = false
        showOffline()
      }
      if (target.remote) void connect(target, true)
      else void startLocal()
    }
    const id = url.searchParams.get('id')
    if (url.hostname === 'session' && id && /^[A-Za-z0-9_-]{1,200}$/.test(id)) open(target, { type: 'open', sessionId: id })
  })

  function checkSender(event: IpcMainInvokeEvent) {
    const machine = senderMachine.get(event.sender)
    if (!machine?.origin || event.senderFrame !== event.sender.mainFrame ||
        originOf(event.senderFrame.url) !== machine.origin) throw new Error('Computer settings access refused.')
    return machine
  }

  function snapshot(): ComputerSnapshot {
    return { selected, defaultId: computers.defaultId, computers: [...machines.values()].map(machine => {
      const visible = (row: { id: string }) => machine.conversationIds?.has(row.id) ?? true
      const catalog = !machine.conversationIds ? catalogCache[machine.computer.id] : machine.catalog && {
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
    if (!machine.view || !machine.ready) return
    startup = undefined
    offlineTarget = undefined
    missingSession = false
    switchTarget = undefined
    clearTimeout(switchTimer)
    if (selected !== machine.computer.id) {
      selected = machine.computer.id
      selection++
      keyPlan = undefined
    }
    window.setTitle(machine.sessionTitle ?? 'SymphonAI')
    for (const view of machines.values()) view.view?.setVisible(view === machine)
    machine.view.webContents.focus()
    publish()
  }

  function detach(machine: Machine) {
    const view = machine.view
    machine.view = undefined
    machine.origin = undefined
    machine.ready = false
    machine.notchActivity = undefined
    machine.notchReachable = false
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
      contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: true, backgroundThrottling: false, preload,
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
    machine.preview = installPreview(contents, origin, machine.remote, 'persist:symphonai-preview-' + partition, {
      preload,
      computer: machine.computer,
      device(id) {
        const target = machines.get(id)
        const contents = target?.view?.webContents
        if (target?.state === 'connected' && target.origin && contents && !contents.isDestroyed()) {
          return { computer: target.computer, origin: target.origin, contents }
        }
      },
    })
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
    view.setVisible(!offlineTarget && selected === machine.computer.id)
    return view
  }

  function deliver(machine: Machine) {
    if (machine.ready && machine.pending && machine.view && machine.state === 'connected') {
      machine.view.webContents.send('symphonai:computer-action', machine.pending)
      machine.pending = undefined
    }
  }

  function open(machine: Machine, command?: ComputerAction) {
    const waitingForStartup = startup === machine.computer.id && selected === ''
    missingSession = false
    if (command) {
      machine.pending = command
      machine.expectedOpen = command.type === 'open' ? command.sessionId : undefined
      machine.sessionTitle = command.type === 'open' ? (machine.catalog?.ungrouped.find(row => row.id === command.sessionId) ??
        machine.catalog?.workspaces.flatMap(workspace => workspace.conversations).find(row => row.id === command.sessionId))?.title : undefined
    }
    startup = undefined
    startupAction = undefined
    if (machine.state !== 'connected' || !machine.view) {
      offlineTarget = machine.computer.id
      showOffline()
      return
    }
    if (!machine.ready) {
      startup = machine.computer.id
      showOffline()
      return
    }
    if (command?.type === 'open') {
      if (waitingForStartup) startup = machine.computer.id
      switchTarget = machine
      clearTimeout(switchTimer)
      deliver(machine)
      switchTimer = setTimeout(() => {
        if (switchTarget !== machine) return
        offlineTarget = machine.computer.id
        missingSession = machine.state === 'connected'
        showOffline()
      }, 3000)
      return
    }
    choose(machine)
    deliver(machine)
  }

  function rememberCatalog(machine: Machine) {
    const { computer, catalog, conversationIds } = machine
    if (!catalog || !conversationIds) return
    const visible = (row: ComputerCatalog['ungrouped'][number]) => conversationIds.has(row.id)
    const next = {
      workspaces: catalog.workspaces.map(workspace => ({ ...workspace, conversations: workspace.conversations.filter(visible) })),
      ungrouped: catalog.ungrouped.filter(visible),
    }
    if (JSON.stringify(catalogCache[computer.id]) === JSON.stringify(next)) return
    catalogCache[computer.id] = next
    catalogWrites = catalogWrites.catch(() => {}).then(async () => {
      const staged = catalogFile + '.pending'
      await writeFile(staged, JSON.stringify(catalogCache), { mode: 0o600 })
      try { await rename(staged, catalogFile) } finally { await rm(staged, { force: true }) }
    })
    void catalogWrites.catch(() => {})
  }

  const notchFetches = new Set<Machine>()
  const alertFetches = new Set<Machine>()
  async function fetchCatalog(machine: Machine) {
    const { origin, cookie, generation } = machine
    if (!origin || !cookie || machine.state !== 'connected') return
    if (notchPreferences.enabled && notchFetches.has(machine)) return
    notchFetches.add(machine)
    let reached = false
    try {
      const response = await fetch(origin + '/symphonai/sessions', {
        headers: { Cookie: cookie }, redirect: 'error', signal: AbortSignal.timeout(3500),
      })
      if (!response.ok || machine.generation !== generation || machine.state !== 'connected') return
      const data = await response.json() as ComputerCatalog
      reached = Array.isArray(data.workspaces) && Array.isArray(data.ungrouped)
      if (Array.isArray(data.workspaces) && Array.isArray(data.ungrouped) && machine.generation === generation &&
          machine.state === 'connected' && JSON.stringify(data) !== JSON.stringify(machine.catalog)) {
        machine.catalog = data
        rememberCatalog(machine)
        publish()
      }
    } catch { /* Retain the last catalogue during transport failures. */ }
    finally {
      notchFetches.delete(machine)
      if (machine.generation === generation) {
        machine.notchReachable = reached
        if (!reached) disconnectNotch(machine)
        publishNotch()
        if (reached && notchPreferences.enabled && !alertFetches.has(machine) && machine.catalog) {
          alertFetches.add(machine)
          void notchAlerts.refresh({
            device: machine.computer.id, label: machine.computer.label, catalog: machine.catalog,
            activity: machine.notchActivity ?? [], failures: machine.notchFailures ?? new Map(),
            current: () => !quitting && notchPreferences.enabled && machine.generation === generation && machine.state === 'connected' && !!machine.notchReachable,
            async work(session) {
              const response = await fetch(origin + '/symphonai/work?session=' + encodeURIComponent(session), {
                headers: { Cookie: cookie }, redirect: 'error', signal: AbortSignal.timeout(2200),
              })
              if (response.ok) return await response.json()
            },
          }).catch(() => {}).finally(() => alertFetches.delete(machine))
        }
      }
    }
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
  const migrationFile = join(app.getPath('userData'), 'hub-migration.json')
  const migrated: Record<string, string[]> = await readFile(migrationFile, 'utf8').then(JSON.parse).catch(() => ({}))
  const cacheFile = join(app.getPath('userData'), 'hub-settings-cache.json')
  const cached: Record<string, unknown> = await readFile(cacheFile, 'utf8').then(JSON.parse).catch(() => ({}))
  const hubCache = new Map(Object.entries(cached))
  let cacheUpdates = Promise.resolve()
  function rememberHubValue(key: string, result: unknown) {
    if (JSON.stringify(hubCache.get(key)) === JSON.stringify(result)) return
    hubCache.set(key, result)
    cacheUpdates = cacheUpdates.catch(() => {}).then(async () => {
      const staged = cacheFile + '.pending'
      await writeFile(staged, JSON.stringify(Object.fromEntries(hubCache)), { mode: 0o600 })
      await rename(staged, cacheFile)
    })
    void cacheUpdates.catch(() => {})
  }
  const hub = () => machines.get(computers.defaultId)
  const request = async (machine: Machine, path: string, body?: unknown) => {
    if (machine.state !== 'connected' || !machine.origin || !machine.cookie) throw new Error('Home is offline')
    const response = await fetch(machine.origin + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { Cookie: machine.cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error('Could not update settings on ' + machine.computer.label + '.')
    return response.status === 204 ? undefined : response.json()
  }
  let syncing = false
  let billingMode: string | undefined
  let cleanedFor: string | undefined
  async function syncSettings() {
    const source = hub()
    if (syncing || quitting || localMachine.state !== 'connected' || !source) return
    syncing = true
    try {
      const manageBilling = source !== localMachine
      const mode = localMachine.generation + ':' + manageBilling
      if (mode !== billingMode) {
        await request(localMachine, '/symphonai/billing-owner?managed=' + manageBilling, {})
        billingMode = mode
      }
      if (!manageBilling || source.state !== 'connected') return
      const generation = source.generation
      const localGeneration = localMachine.generation
      const current = () => hub() === source && source.generation === generation &&
        localMachine.generation === localGeneration && source.state === 'connected'
      if (!Object.hasOwn(migrated, source.computer.id)) {
        const [names, localSettings] = await Promise.all([
          request(localMachine, '/symphonai/inference-references'),
          request(localMachine, settingsURL + '?mode=migration'),
        ])
        if (!current()) return
        const credentials = await migrateHubCredentials(source.computer.id, names)
        const settings = await request(source, settingsURL + '?mode=fill', localSettings)
        if (!current()) return
        const kept = [...(Array.isArray(credentials.kept) ? credentials.kept : []), ...(Array.isArray(settings.kept) ? settings.kept : [])]
          .filter((name): name is string => typeof name === 'string' && /^[A-Za-z0-9_ -]{1,128}$/.test(name))
        const next = { ...migrated, [source.computer.id]: kept }
        const staged = migrationFile + '.pending'
        await writeFile(staged, JSON.stringify(next), { mode: 0o600 })
        await rename(staged, migrationFile)
        Object.assign(migrated, next)
        source.credentialReplacement = kept.length ? 'Home kept its existing values: ' + kept.join(', ') : undefined
        publish()
      }
      const transfer = source.computer.id + ':' + source.generation + ':' + localGeneration
      if (cleanedFor !== transfer) {
        await clearMacBilling()
        if (!current()) return
        cleanedFor = transfer
      }
      const [settings, references] = await Promise.all([
        request(source, settingsURL), request(source, '/symphonai/inference-references?revision'),
      ])
      if (!current()) return
      const serialized = JSON.stringify(settings)
      if (localMachine.sharedSettings !== serialized) {
        await request(localMachine, settingsURL, settings)
        if (current()) localMachine.sharedSettings = serialized
      }
      if (!current()) return
      if (typeof references?.revision !== 'string' || !Array.isArray(references.names)) throw new Error('Home’s API key names are unavailable.')
      const credentialVersion = transfer + ':' + references.revision + ':' + JSON.stringify(references.names)
      if (localMachine.credentialAttempt !== credentialVersion) {
        await pullHubCredentials(source.computer.id, references.names)
        if (!current()) return
        localMachine.credentialAttempt = credentialVersion
      }
      if (localMachine.settingsError) { localMachine.settingsError = undefined; publish() }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Home settings could not be applied.'
      if (localMachine.settingsError !== message) { localMachine.settingsError = message; publish() }
    } finally { syncing = false }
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
    publish()
    void fetchCatalog(machine)
    void syncSettings()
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
        if (selected === machine.computer.id) offlineTarget = machine.computer.id
        retry(machine, false)
      })
    } catch (error) {
      if (quitting || generation !== machine.generation) return
      if (startup === machine.computer.id || selected === machine.computer.id) {
        offlineTarget = machine.computer.id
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
      retries: 0, ready: false, state: 'reconnecting', catalog: catalogCache[computer.id] }
    machines.set(computer.id, machine)
    void connect(machine, true)
  }

  const memory = await memoryChannel(join(app.getPath('userData'), 'hub-memory-cache.json'), () => {
    const source = hub()
    return {
      id: computers.defaultId, online: source?.state === 'connected',
      async request(input) {
        if (!source?.origin || !source.cookie || source.state !== 'connected') throw new Error('Home is offline')
        return fetch(source.origin + '/symphonai/memory-sync', {
          method: 'POST', headers: { Cookie: source.cookie, 'Content-Type': 'application/json', 'X-SymphonAI-Memory': 'home' },
          body: JSON.stringify(input), redirect: 'error', signal: AbortSignal.timeout(2000),
        })
      },
    }
  })
  process.env.SYMPHONAI_MEMORY_CHANNEL = memory.environment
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
      if (startup === 'local' || selected === 'local') offlineTarget = 'local'
      publish()
    }
  }
  void startLocal()
  for (const computer of computers.hosts) addRemote(computer)
  showOffline()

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

  async function hubSettings(path: unknown, value?: unknown) {
    if (typeof path !== 'string' || path.length > 4096) throw new Error('Invalid settings route.')
    const target = new URL(path, 'http://localhost')
    const reads = ['/symphonai/providers', '/symphonai/provider-keys', '/symphonai/shared-settings',
      '/symphonai/models', '/symphonai/prices', '/symphonai/phone', '/symphonai/billing']
    const writes = ['/symphonai/providers', '/symphonai/provider-keys', '/symphonai/phone', '/symphonai/billing']
    if (target.origin !== 'http://localhost' || !(value === undefined ? reads.includes(target.pathname) :
      writes.includes(target.pathname) || target.pathname === settingsURL && target.search === '?mode=roles')) {
      throw new Error('Invalid settings route.')
    }
    const key = computers.defaultId + target.pathname + target.search
    const source = hub()
    if (source?.state !== 'connected') {
      if (value === undefined && hubCache.has(key)) return hubCache.get(key)
      throw new Error('Home is offline')
    }
    const result = await request(source, target.pathname + target.search, value)
    if (value === undefined) rememberHubValue(key, result)
    else void syncSettings()
    return result
  }

  async function providerEstimates() {
    const current = selection
    const reports = await Promise.all([...machines.values()].map(fetchProviderEstimate))
    return current === selection ? reports.filter(row => row !== undefined) : []
  }

  function previewGuest(event: IpcMainInvokeEvent, origin?: unknown) {
    for (const machine of machines.values()) {
      const preview = machine.preview
      const computer = preview?.guestComputer(event, origin)
      if (preview && computer) return { preview, computer }
    }
  }

  ipcMain.on('symphonai:preview:identity', (event, origin: unknown) => {
    event.returnValue = typeof origin === 'string' ? previewGuest(event, origin)?.computer ?? null : null
  })

  ipcMain.handle('symphonai:preview:navigate', (event, id: unknown, sessionId: unknown) => {
    if (typeof id !== 'string') return
    const guest = previewGuest(event)
    if (!guest) return
    if (sessionId === undefined) return guest.preview.navigateGuest(event, id, { type: 'new', draft: '' })
    if (typeof sessionId === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) {
      return guest.preview.navigateGuest(event, id, { type: 'open', sessionId })
    }
  })

  ipcMain.handle('symphonai:preview:ready', event => previewGuest(event)?.preview.readyGuest(event))
  ipcMain.handle('symphonai:preview:read', (event, action: unknown, path: unknown) => {
    const guest = previewGuest(event)
    if (!guest) return
    if (action === 'snapshot') return { ...snapshot(), selected: guest.computer.id }
    if (action === 'notch-preferences') return notchPreferences
    if (action === 'provider-estimates') return providerEstimates()
    if (action === 'provider-billing') return hubSettings('/symphonai/providers')
    if (action === 'hub-settings') return hubSettings(path)
  })

  ipcMain.handle('symphonai:computers', async (event, action: unknown, id: unknown, value: unknown) => {
    const source = checkSender(event)
    if (action === 'snapshot') return snapshot()
    if (action === 'notch-failure') {
      if (source.state === 'connected' && typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id)) {
        source.notchFailures ??= new Map()
        if (source.notchFailures.size >= 256) source.notchFailures.delete(source.notchFailures.keys().next().value!)
        source.notchFailures.set(id, Date.now())
      }
      return
    }
    if (action === 'notch-activity') {
      if (source.state !== 'connected') return
      const next = parseNotchActivity(id)
      if (next) { source.notchActivity = next; publishNotch() }
      return
    }
    if (action === 'notch-preferences' && id === undefined) return notchPreferences
    if (action === 'ready') {
      source.ready = true
      if (startup === source.computer.id && startupAction) {
        open(source, startupAction)
      } else if (startup === source.computer.id || selected === source.computer.id || offlineTarget === source.computer.id) {
        if (source.pending) open(source, source.pending)
        else choose(source)
      }
      return
    }
    if (action === 'active-conversation') {
      if (source.computer.id !== selected && source !== switchTarget || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id) ||
          typeof value !== 'string' || value.length > 4096 || source.expectedOpen && source.expectedOpen !== id) return
      source.expectedOpen = undefined
      notchAlerts.opened(source.computer.id, id)
      source.sessionTitle = value || 'SymphonAI'
      if (source === switchTarget) choose(source)
      window.setTitle(source.sessionTitle)
      if (lastRecorded?.owner === source.computer.id && lastRecorded.id === id) return
      lastRecorded = { owner: source.computer.id, id }
      const body = JSON.stringify(lastRecorded)
      conversationWrites = conversationWrites.catch(() => {}).then(async () => {
        const staged = lastFile + '.pending'
        await writeFile(staged, body, { mode: 0o600 })
        await rename(staged, lastFile)
      })
      return conversationWrites
    }
    if (action === 'conversation-ids') {
      if (!Array.isArray(id) || id.some(item => typeof item !== 'string')) {
        throw new Error('Invalid conversation list.')
      }
      const ids = new Set<string>(id)
      if (source.conversationIds?.size === ids.size && [...ids].every(item => source.conversationIds?.has(item))) return
      source.conversationIds = ids
      rememberCatalog(source)
      publish()
      return
    }
    if (source.computer.id !== selected) throw new Error('Switch to this computer before making changes.')
    if (action === 'notch-preferences') {
      if (!id || typeof id !== 'object' || Object.keys(id).length !== 1) throw new Error('Invalid notch preference.')
      const [key, value] = Object.entries(id)[0]
      if ((key !== 'enabled' && key !== 'sounds') || typeof value !== 'boolean') throw new Error('Invalid notch preference.')
      const job = notchWrites.catch(() => {}).then(async () => {
        const next = { ...notchPreferences, [key]: value }
        const staged = notchFile + '.pending'
        await writeFile(staged, JSON.stringify(next), { mode: 0o600 })
        try { await rename(staged, notchFile) } finally { await rm(staged, { force: true }) }
        notchPreferences = next
        if (!next.enabled) for (const machine of machines.values()) disconnectNotch(machine)
        notch.preferences(next)
        publishNotch()
      })
      notchWrites = job
      await job
      return notchPreferences
    }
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
    if (action === 'hub-settings' || action === 'provider-billing') return hubSettings(action === 'provider-billing' ? '/symphonai/providers' : id, value)
    if (action === 'provider-estimates') return providerEstimates()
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
    } else if (action === 'activate') return
    else if (action === 'copy' && machine.command) clipboard.writeText(machine.command)
    else if (action === 'retry' && machine.remote && machine.state !== 'connected') {
      machine.retries = 0
      void connect(machine, true)
    } else if (action === 'collapse' && typeof value === 'boolean') {
      await changeComputers(current => ({ ...current, collapsed: { ...current.collapsed, [machine.computer.id]: value } }))
      publish()
    } else if (action === 'default') {
      await changeComputers(current => ({ ...current, defaultId: machine.computer.id }))
      localMachine.sharedSettings = undefined
      localMachine.credentialAttempt = undefined
      void syncSettings()
      publish()
    } else if (action === 'rename' && machine.remote && typeof value === 'string' && value.trim() && value.trim().length <= 80) {
      const label = value.trim()
      await changeComputers(current => ({ ...current, hosts: current.hosts.map(host =>
        host.id === machine.computer.id ? { ...host, label } : host) }))
      machine.computer = { ...machine.computer, label }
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
    const sender = checkSender(event)
    if (sender.computer.id !== selected) throw new Error('Remote settings access refused.')
    const source = hub()
    if (!source?.remote) throw new Error('Remote settings access refused.')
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
    if (selection !== current || hub() !== source || source.generation !== generation || source.state !== 'connected' ||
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

  const notchTimer = setInterval(() => {
    if (notchPreferences.enabled) for (const machine of machines.values()) void fetchCatalog(machine)
  }, 2200)
  const sharedSettingsTimer = setInterval(() => { void syncSettings() }, 2000)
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
    clearInterval(notchTimer)
    const stopNotch = notch.stop()
    memory.close()
    clearTimeout(pollTimer)
    for (const machine of machines.values()) {
      clearTimeout(machine.timer)
      machine.remote?.dispose()
      detach(machine)
    }
    void Promise.allSettled([local.dispose(), stopNotch]).finally(() => rm(mobileDirectory, { recursive: true, force: true }))
      .finally(() => { quitAllowed = true; app.quit() })
  })
  process.on('SIGTERM', () => app.quit())
  process.on('SIGINT', () => app.quit())
}

if (app.requestSingleInstanceLock()) void app.whenReady().then(run)
else app.quit()
