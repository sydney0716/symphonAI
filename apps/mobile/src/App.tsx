import { useEffect, useMemo, useRef, useState } from 'react'
import { AppState, BackHandler, KeyboardAvoidingView, Linking, Modal, PanResponder, Platform, Pressable, ScrollView, StatusBar, Switch, useColorScheme, useWindowDimensions, View } from 'react-native'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import { version } from '../package.json'
import type { Agent, Computer, Preview } from '../../../plugins/board/src/mobile/protocol'
import { get, post } from './api'
import Chat from './Chat'
import ConversationPanel from './ConversationPanel'
import { offlineText, routeKey, useMobile, type Mobile, type Route } from './model'
import { transport } from './platform'
import PreviewPage from './PreviewPage'
import { Action, Bar, Body, Row, Theme, themes, useTheme } from './ui'

type Screen =
  | { kind: 'chat' | 'settings' | 'device' }
  | { kind: 'workspace' | 'previews'; computer: Computer }
  | { kind: 'preview'; computer: Computer; target: Preview }

const stateLabel = (state: string) => state.replace(/_/g, ' ').replace(/^./, char => char.toUpperCase())

function timeLabel(time: number) {
  if (!Number.isFinite(time) || time <= 0) return ''
  const elapsed = Math.max(0, Math.floor((Date.now() - time) / 60_000))
  if (elapsed < 1) return 'now'
  if (elapsed < 60) return elapsed + 'm'
  if (elapsed < 1440) return Math.floor(elapsed / 60) + 'h'
  return Math.floor(elapsed / 1440) + 'd'
}

function ColumnRow({ title, columns, onPress, disabled, offline, selected, compact, indent = 0 }: {
  title: string; columns: [string | undefined, string | undefined]; onPress(): void
  disabled?: boolean; offline?: boolean; selected?: boolean; compact?: boolean; indent?: number
}) {
  const theme = useTheme()
  const color = offline ? theme.offline : undefined
  return <Pressable accessibilityRole="button" accessibilityLabel={[title, ...columns].filter(Boolean).join(', ')}
    onPress={onPress} disabled={disabled} style={({ pressed }) => ({
      flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs, minHeight: 44,
      paddingHorizontal: theme.spacing.md, paddingLeft: theme.spacing.md + indent,
      borderRadius: theme.radius.sm, backgroundColor: pressed || selected ? theme.selected : undefined,
    })}>
    <Body color={color} lines={1} style={{ flex: 1 }}>{title}</Body>
    {columns.map((text, index) => <Body key={index} small color={color} lines={1}
      style={compact ? { minWidth: index === 1 ? theme.spacing.xl : undefined, textAlign: 'right' }
        : { width: '24%', minWidth: index === 0 ? theme.spacing.xxl + theme.spacing.xl : undefined, textAlign: 'right' }}>{text}</Body>)}
  </Pressable>
}

function Drawer({ model, close, open, chosen, navigate }: {
  model: Mobile; close(): void; open(route: Route): void; chosen?: Route; navigate(screen: Screen): void
}) {
  const theme = useTheme()
  const { width } = useWindowDimensions()
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const isFolded = (key: string) => folded[key] ?? transport.isFolded(key)
  const fold = (key: string) => {
    const next = !isFolded(key)
    transport.setFolded(key, next)
    setFolded(previous => ({ ...previous, [key]: next }))
  }
  const change = (screen: Screen) => { close(); navigate(screen) }
  const collapse = PanResponder.create({
    onMoveShouldSetPanResponder: (_, gesture) => gesture.dx < -24 && Math.abs(gesture.dy) < 22,
    onPanResponderRelease: (_, gesture) => { if (gesture.dx < -36) close() },
  })
  return <View style={{ position: 'absolute', inset: 0, zIndex: 10, flexDirection: 'row' }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Close drawer" onPress={close}
      style={{ position: 'absolute', inset: 0, backgroundColor: theme.backdrop }} />
    <View {...collapse.panHandlers} style={{ width: Math.min(width * 0.86, 360), backgroundColor: theme.sidebar,
      borderRightWidth: 1, borderColor: theme.border, padding: theme.spacing.md, gap: theme.spacing.sm }}>
      <Action label="New Session" primary onPress={() => change({ kind: 'device' })} />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingVertical: theme.spacing.sm }}>
        {model.devices.map(device => {
          const offline = !model.isOnline(device.id)
          const title = device.id === 'ubuntu' ? 'Home' : device.title
          const catalog = model.trees[device.id] ?? []
          const ungrouped = catalog.find(tree => tree.workspace.id === 'ungrouped')
          const workspaces = catalog.filter(tree => tree !== ungrouped && tree.conversations.length > 0)
          const renderRows = (conversations: typeof catalog[number]['conversations'], indent: number) =>
            [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).map(row => <ColumnRow key={row.id} title={row.title}
              columns={[offline ? undefined : row.waiting ? 'Question' : row.running ? 'Running' : undefined, timeLabel(row.updatedAt)]}
              compact indent={indent} offline={offline || row.available === false}
              selected={chosen?.computer === device.id && chosen.id === row.id}
              onPress={() => open({ id: row.id, title: row.title, computer: device.id })} />)
          return <View key={device.id}>
            <Pressable accessibilityRole="button" accessibilityLabel={title + (offline ? ', Offline' : ', Online')}
              accessibilityState={{ expanded: !isFolded(device.id) }} onPress={() => fold(device.id)}
              style={{ flexDirection: 'row', alignItems: 'center', minHeight: 44,
                paddingHorizontal: theme.spacing.md, gap: theme.spacing.sm }}>
              <View style={{ width: theme.spacing.sm, height: theme.spacing.sm, borderRadius: theme.radius.sm,
                backgroundColor: offline ? theme.offline : theme.success }} />
              <Body color={offline ? theme.offline : undefined} style={{ flex: 1 }}>{title}</Body>
              <Body color={offline ? theme.offline : undefined}>{isFolded(device.id) ? '›' : '⌄'}</Body>
            </Pressable>
            {!isFolded(device.id) ? <>{workspaces.map(({ workspace, conversations }) => {
              const key = `${device.id}:${workspace.id}`
              return <View key={key}>
                <Row title={workspace.title} value={isFolded(key) ? '›' : '⌄'} indent={theme.spacing.md} offline={offline || workspace.available === false} onPress={() => fold(key)} />
                {!isFolded(key) ? renderRows(conversations, theme.spacing.lg) : null}
              </View>
            })}
              {ungrouped && renderRows(ungrouped.conversations, theme.spacing.md)}
            </> : null}
          </View>
        })}
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: theme.border, paddingTop: theme.spacing.sm }}>
        <Row title="Settings" onPress={() => change({ kind: 'settings' })} />
      </View>
    </View>
  </View>
}

function waitingRoutes(model: Mobile): Route[] {
  const result = new Map<string, Route>()
  for (const item of [...model.decisions].sort((a, b) => b.time - a.time)) {
    if (item.status || !model.isOnline(item.computer)) continue
    const id = item.session
    const catalog = model.trees[item.computer]?.flatMap(workspace => workspace.conversations).find(row => row.id === id)
    const route = { id, computer: item.computer, title: catalog?.title ?? item.conversation ?? 'Conversation' }
    result.set(routeKey(route), route)
  }
  return [...result.values()]
}

function PanelToggle({ expanded, onPress }: { expanded: boolean; onPress(): void }) {
  const theme = useTheme()
  return <Pressable accessibilityRole="button" accessibilityLabel={expanded ? 'Close right sidebar' : 'Open right sidebar'}
    accessibilityState={{ expanded }} onPress={onPress}
    style={({ pressed }) => ({ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center',
      borderRadius: theme.radius.sm, backgroundColor: pressed ? theme.selected : undefined })}>
    <View style={{ width: 14, height: 14, borderWidth: 1, borderRadius: 2, borderColor: theme.text }}>
      <View style={{ position: 'absolute', top: 0, bottom: 0, right: 3, width: 1, backgroundColor: theme.text }} />
    </View>
  </Pressable>
}

function MobileApp() {
  const theme = useTheme()
  const [address, setAddress] = useState<string | undefined>(() => transport.settings().address ?? undefined)
  const [generation, setGeneration] = useState(0)
  return <PairedApp key={generation} address={address} onAddress={value => { setAddress(value); setGeneration(old => old + 1) }} background={theme.background} />
}

function PairedApp({ address, onAddress, background }: { address?: string; onAddress(value?: string): void; background: string }) {
  const theme = useTheme()
  const model = useMobile(address)
  const [screen, navigate] = useState<Screen>({ kind: 'chat' })
  const [drawer, setDrawer] = useState(() => Boolean(address && !transport.settings().lastConversation))
  const [panel, setPanel] = useState(false)
  const [panelReturn, setPanelReturn] = useState<Route>()
  const { width } = useWindowDimensions()
  const [confirmation, setConfirmation] = useState<{ link: string; host: string }>()
  const [removing, setRemoving] = useState(false)
  const [pairing, setPairing] = useState(false)
  const [notifications, setNotifications] = useState<boolean>()
  const [notificationSaving, setNotificationSaving] = useState(false)
  useEffect(() => {
    if (!address || screen.kind !== 'settings' || !model.connected) return
    let active = true
    void get('/v1/push/preferences').then(result => { if (active) setNotifications(result.enabled) }).catch(() => {})
    return () => { active = false }
  }, [address, screen.kind, model.connected])
  const changeNotifications = (enabled: boolean) => {
    setNotificationSaving(true)
    void post('/v1/push/preferences', { enabled }).then(result => setNotifications(result.enabled))
      .catch(() => {}).finally(() => setNotificationSaving(false))
  }
  const deepLink = useRef<(link: string) => void>(() => {})
  deepLink.current = raw => {
    if (pairing) return
    if (address && raw.startsWith('symphonai://notification?')) {
      const url = new URL(raw)
      const computer = url.searchParams.get('computer')
      const id = url.searchParams.get('session') ?? ''
      if ((computer === 'mac' || computer === 'ubuntu') && /^[a-zA-Z0-9_-]{1,200}$/u.test(id)) {
        open({ computer, id, title: url.searchParams.get('title') || 'Conversation' })
      }
      return
    }
    const host = transport.pairingAddress(raw)
    if (host) setConfirmation({ link: raw, host })
    else if (address) navigate({ kind: 'settings' })
  }
  const initial = useRef(false)
  useEffect(() => {
    if (initial.current) return
    initial.current = true
    // The outer component handles the initial URL once across pairing resets.
    if (!handledInitialLink) {
      handledInitialLink = true
      void Linking.getInitialURL().then(url => { if (url?.startsWith('symphonai:')) deepLink.current(url) }).catch(() => {})
    }
    const handler = Linking.addEventListener('url', event => deepLink.current(event.url))
    return () => handler.remove()
  }, [])
  const scan = async () => {
    try { const link = await transport.scan(); if (link) deepLink.current(link) }
    catch { /* Scanning can be retried. */ }
  }
  const pair = async () => {
    if (!confirmation || pairing) return
    setConfirmation(undefined)
    setPairing(true)
    try { onAddress(await transport.pair(confirmation.link)) }
    catch { setPairing(false) }
  }
  const remove = async () => {
    if (pairing) return
    setRemoving(false)
    setPairing(true)
    try { await transport.removePairing(); onAddress(undefined) }
    catch { setPairing(false) }
  }
  const go = (next: Screen) => { setDrawer(false); setPanel(false); setPanelReturn(undefined); navigate(next) }
  const open = (route: Route) => { model.select(route); go({ kind: 'chat' }) }
  const openAgent = (member: Agent, fromPanel = false) => {
    const current = model.route
    if (!current) return
    const parent = current.parent ?? current.id
    const title = member.id === parent
      ? model.trees[current.computer]?.flatMap(tree => tree.conversations).find(row => row.id === parent)?.title ?? member.title
      : member.title
    open({ computer: current.computer, id: member.id, title, parent: member.id === parent ? undefined : parent })
    if (fromPanel) setPanelReturn(current)
  }
  const back = () => {
    if (removing) setRemoving(false)
    else if (confirmation) setConfirmation(undefined)
    else if (drawer) setDrawer(false)
    else if (screen.kind === 'workspace') go({ kind: 'device' })
    else if (screen.kind === 'preview') go({ kind: 'previews', computer: screen.computer })
    else if (panel) setPanel(false)
    else if (panelReturn) {
      model.select(panelReturn)
      setPanelReturn(undefined)
      setPanel(true)
    } else if (screen.kind !== 'chat') go({ kind: 'chat' })
    else return false
    return true
  }
  const backRef = useRef(back)
  backRef.current = back
  useEffect(() => {
    if (Platform.OS === 'web') return
    const handler = BackHandler.addEventListener('hardwareBackPress', () => backRef.current())
    return () => handler.remove()
  }, [])
  const swipe = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_, gesture) => Math.abs(gesture.dy) < 22 &&
      (gesture.x0 < 26 && gesture.dx > 22 || gesture.x0 > width - 26 && gesture.dx < -22),
    onPanResponderRelease: (_, gesture) => {
      if (gesture.dx > 38) setDrawer(true)
      else if (gesture.dx < -38 && model.route && !model.route.workspace) setPanel(true)
    },
  }), [width, model.route])
  const route = model.route
  const visibleConversation = useRef<{ computer: Computer; session: string } | undefined>(undefined)
  visibleConversation.current = route && screen.kind === 'chat' && !drawer && !panel && !route.workspace
    ? { computer: route.computer, session: route.id } : undefined
  const reportPresence = useRef<() => void>(() => {})
  useEffect(() => {
    if (!address || Platform.OS !== 'android') return
    let pending = Promise.resolve<unknown>(undefined)
    let latest = 0
    const report = (active: boolean) => {
      const view = active ? visibleConversation.current : undefined
      const revision = ++latest
      pending = pending.then(() => {
        if (latest === revision) return transport.request('POST', '/v1/push/presence', { active, view })
      }).catch(() => {})
    }
    reportPresence.current = () => report(AppState.currentState === 'active')
    const subscription = AppState.addEventListener('change', state => report(state === 'active'))
    const heartbeat = setInterval(() => { if (AppState.currentState === 'active') report(true) }, 25_000)
    return () => {
      latest++
      reportPresence.current = () => {}
      subscription.remove()
      clearInterval(heartbeat)
    }
  }, [address])
  const visible = visibleConversation.current
  useEffect(() => { reportPresence.current() }, [address, visible?.computer, visible?.session])
  useEffect(() => {
    if (!address || !transport.preparePush) return
    const prepare = () => { void transport.preparePush?.().catch(() => {}) }
    if (AppState.currentState === 'active') prepare()
    const foreground = AppState.addEventListener('change', state => { if (state === 'active') prepare() })
    return () => foreground.remove()
  }, [address])
  useEffect(() => {
    if (route && screen.kind === 'chat' && !drawer && !panel) transport.clearPush?.(route.computer, route.id)
  }, [route, screen.kind, drawer, panel])
  const selected = route && model.trees[route.computer]?.flatMap(tree => tree.conversations).find(row => row.id === route.id)
  const running = model.transcript?.running ?? selected?.running ?? false
  const waiting = waitingRoutes(model).length
  const port = screen.kind === 'preview' ? model.previews[screen.computer]?.find(row => row.id === screen.target.id) : undefined
  const panelToggle = <PanelToggle expanded={panel} onPress={() => setPanel(!panel)} />
  const settings = !address || screen.kind === 'settings'
  return <SafeAreaView style={{ flex: 1, backgroundColor: background }}>
    <StatusBar barStyle={background === themes.dark.background ? 'light-content' : 'dark-content'} />
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'android' ? 'padding' : undefined}>
      <View style={{ flex: 1 }} {...(address && !drawer && !panel && screen.kind === 'chat' ? swipe.panHandlers : {})}>
        <View style={{ flex: 1 }} importantForAccessibility={drawer || panel ? 'no-hide-descendants' : 'auto'}
          accessibilityElementsHidden={drawer || panel} aria-hidden={drawer || panel || undefined} pointerEvents={drawer || panel ? 'none' : 'auto'}>
          {settings ? <>
            <Bar leading={address ? <Action label="Back" onPress={back} /> : undefined} title={address ? 'Settings' : 'Connect to SymphonAI'} />
            <View style={{ padding: theme.spacing.md }}>
              {address ? <>
                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                  minHeight: 44, paddingHorizontal: theme.spacing.md }}>
                  <Body>Notifications</Body>
                  <Switch accessibilityLabel="Notifications" value={notifications ?? false}
                    disabled={notifications === undefined || notificationSaving || !model.connected} onValueChange={changeNotifications}
                    trackColor={{ false: theme.border, true: theme.success }} />
                </View>
                <Row title="Remove pairing" onPress={() => setRemoving(true)} disabled={pairing} />
                <Row title="Version" value={version} />
              </> : <Row title={pairing ? 'Pairing…' : 'Scan pairing code'} onPress={() => void scan()} disabled={pairing} />}
            </View>
          </> : null}
          {!settings && screen.kind === 'chat' ? <>
            <Bar leading={panelReturn ? <Action label="Back" onPress={back} /> : <View>
              <Action label="☰" name={waiting ? `Open drawer, ${waiting} ${waiting === 1 ? 'question' : 'questions'}` : 'Open drawer'} onPress={() => setDrawer(true)} />
              {waiting > 0 ? <View pointerEvents="none" style={{ position: 'absolute', right: 0, top: 0,
                backgroundColor: theme.button, minWidth: 17, alignItems: 'center', borderRadius: theme.radius.md, paddingHorizontal: theme.spacing.xs }}>
                <Body small color={theme.buttonText}>{waiting}</Body></View> : null}
            </View>} title={selected?.title ?? route?.title ?? 'SymphonAI'}
              trailing={route && !route.workspace ? (panel ? <View style={{ width: 44 }} /> : panelToggle) : undefined} />
            {route ? <Chat key={routeKey(route)} model={model} route={route} running={running} openAgent={openAgent} /> :
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.spacing.sm }}>
                <Body>Choose a conversation</Body>
                <Action label="New Session" primary disabled={!model.devices.some(device => model.isOnline(device.id))} onPress={() => go({ kind: 'device' })} />
              </View>}
          </> : null}
          {!settings && screen.kind === 'device' ? <>
            <Bar leading={<Action label="Back" onPress={back} />} title="Choose a device" />
            <ScrollView contentContainerStyle={{ padding: theme.spacing.md }}>
              {model.devices.map(device => <Row key={device.id} title={device.title} offline={!model.isOnline(device.id)} disabled={!model.isOnline(device.id)}
                value={!model.isOnline(device.id) ? 'Offline' : '›'} onPress={() => go({ kind: 'workspace', computer: device.id })} />)}
              {!model.devices.length ? <Body padded>Loading devices…</Body> : null}
            </ScrollView>
          </> : null}
          {!settings && screen.kind === 'workspace' ? <>
            <Bar leading={<Action label="Back" onPress={back} />} title="Choose a workspace" />
            <ScrollView contentContainerStyle={{ padding: theme.spacing.md }}>
              {model.trees[screen.computer]?.map(({ workspace }) => <Row key={workspace.id} title={workspace.title}
                disabled={!model.isOnline(screen.computer)} onPress={() => open({ computer: screen.computer,
                  id: `new-${workspace.id}`, workspace: workspace.id, title: 'New conversation' })} />)}
              {!model.trees[screen.computer] ? <Body padded>{model.catalogErrors[screen.computer] ?? 'Loading workspaces…'}</Body> : null}
            </ScrollView>
          </> : null}
          {!settings && screen.kind === 'previews' ? <>
            <Bar leading={<Action label="Back" onPress={back} />} title="Preview" />
            <ScrollView contentContainerStyle={{ padding: theme.spacing.md }}>
              {!model.isOnline(screen.computer) ? <Body padded>{offlineText(screen.computer)}</Body> : null}
              {!model.previews[screen.computer]?.length ? <Body padded>No previews are available.</Body> : null}
              {model.previews[screen.computer]?.map(target => <ColumnRow key={target.id} title={target.name}
                columns={[`Port ${target.port}`, stateLabel(target.state)]} disabled={!model.isOnline(screen.computer) || !target.address}
                onPress={() => go({ kind: 'preview', computer: screen.computer, target })} />)}
            </ScrollView>
          </> : null}
          {!settings && screen.kind === 'preview' ? <PreviewPage target={port ?? screen.target} offline={!model.isOnline(screen.computer)}
            back={back} close={() => go({ kind: 'chat' })} /> : null}
        </View>
        {panel && route ? <ConversationPanel route={route} model={model} close={() => setPanel(false)} toggle={panelToggle}
          preview={model.previews[route.computer]?.length ? () => go({ kind: 'previews', computer: route.computer }) : undefined}
          open={member => openAgent(member, true)} /> : null}
        {drawer ? <Drawer model={model} chosen={route} close={() => setDrawer(false)} open={open} navigate={go} /> : null}
        {confirmation || removing ? <Modal visible transparent animationType="fade" onRequestClose={() => { back() }}>
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.backdrop, padding: theme.spacing.lg }}>
            <View style={{ width: '100%', maxWidth: 420, backgroundColor: theme.surface, borderColor: theme.border,
              borderWidth: 1, borderRadius: theme.radius.md, padding: theme.spacing.lg, gap: theme.spacing.md }}>
              <Body weight="bold">{removing ? 'Remove pairing?' : 'Pair this device?'}</Body>
              <Body>{removing ? 'You will need a new pairing code to reconnect.' : confirmation?.host.replace(/\/$/, '')}</Body>
              <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing.sm }}>
                <Action label="Cancel" onPress={back} /><Action label={removing ? 'Remove' : 'Pair'} primary onPress={() => void (removing ? remove() : pair())} />
              </View>
            </View>
          </View>
        </Modal> : null}
      </View>
    </KeyboardAvoidingView>
  </SafeAreaView>
}
let handledInitialLink = false

export default function App() {
  const scheme = useColorScheme() === 'dark' ? 'dark' : 'light'
  return <SafeAreaProvider><Theme.Provider value={themes[scheme]}><MobileApp /></Theme.Provider></SafeAreaProvider>
}
