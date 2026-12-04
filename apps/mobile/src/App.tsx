import { useEffect, useMemo, useRef, useState } from 'react'
import { AppState, BackHandler, KeyboardAvoidingView, Linking, Modal, PanResponder, Platform, Pressable, ScrollView, StatusBar, useColorScheme, useWindowDimensions, View } from 'react-native'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import { version } from '../package.json'
import type { Agents, Computer, Preview } from '../../../plugins/board/src/mobile/protocol'
import { get, ownerPath } from './api'
import Chat from './Chat'
import { errorText, offlineText, routeKey, useMobile, type Mobile, type Route } from './model'
import { transport } from './platform'
import PreviewPage from './PreviewPage'
import { Action, Bar, Body, Row, Theme, themes, useTheme } from './ui'

type Screen =
  | { kind: 'chat' | 'settings' | 'device' }
  | { kind: 'workspace' | 'previews'; computer: Computer }
  | { kind: 'agents'; route?: Route }
  | { kind: 'agent'; route: Route; model?: string; from?: Route; previous?: Route }
  | { kind: 'preview'; computer: Computer; target: Preview }

const clock = (time: number) => time ? new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : undefined
const stateLabel = (state: string) => state.replace(/_/g, ' ').replace(/^./, char => char.toUpperCase())

function ColumnRow({ title, columns, onPress, disabled, offline, selected, indent = 0 }: {
  title: string; columns: [string | undefined, string | undefined]; onPress(): void
  disabled?: boolean; offline?: boolean; selected?: boolean; indent?: number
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
      style={{ width: '24%', minWidth: index === 0 ? theme.spacing.xxl + theme.spacing.xl : undefined, textAlign: 'right' }}>{text}</Body>)}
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
  const waiting = waitingRoutes(model)
  return <View style={{ position: 'absolute', inset: 0, zIndex: 10, flexDirection: 'row' }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Close drawer" onPress={close}
      style={{ position: 'absolute', inset: 0, backgroundColor: theme.backdrop }} />
    <View {...collapse.panHandlers} style={{ width: Math.min(width * 0.86, 360), backgroundColor: theme.sidebar,
      borderRightWidth: 1, borderColor: theme.border, padding: theme.spacing.md, gap: theme.spacing.sm }}>
      <Action label="New Session" primary onPress={() => change({ kind: 'device' })} />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingVertical: theme.spacing.sm }}>
        {waiting.length ? <View style={{ marginBottom: theme.spacing.md }}>
          <Row title="Question" value={`${waiting.length} ${isFolded('waiting') ? '›' : '⌄'}`} onPress={() => fold('waiting')} />
          {!isFolded('waiting') ? waiting.map(route => <Row key={routeKey(route)} title={route.title} indent={theme.spacing.md}
            value={route.computer === 'mac' ? 'This Mac' : 'Ubuntu'} onPress={() => open(route)} />) : null}
        </View> : null}
        <Body weight="bold" style={{ paddingHorizontal: theme.spacing.md, paddingVertical: theme.spacing.sm }}>Sessions</Body>
        {!model.devices.length ? <Body padded>{model.error || 'Loading sessions…'}</Body> : null}
        {model.devices.map(device => {
          const offline = !model.isOnline(device.id)
          const workspaces = (model.trees[device.id] ?? []).filter(tree => tree.conversations.length)
          return <View key={device.id}>
            <Row title={device.title} value={isFolded(device.id) ? '›' : '⌄'} onPress={() => fold(device.id)} offline={offline} />
            {!isFolded(device.id) ? workspaces.map(({ workspace, conversations }) => {
              const key = `${device.id}:${workspace.id}`
              return <View key={key}>
                <Row title={workspace.title} value={isFolded(key) ? '›' : '⌄'} indent={theme.spacing.md} offline={offline || workspace.available === false} onPress={() => fold(key)} />
                {!isFolded(key) ? [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).map(row => <ColumnRow key={row.id} title={row.title}
                  columns={[offline ? undefined : row.waiting ? 'Question' : row.running ? 'Running' : undefined, clock(row.updatedAt)]} indent={theme.spacing.lg} offline={offline || row.available === false}
                  selected={chosen?.computer === device.id && chosen.id === row.id}
                  onPress={() => open({ id: row.id, title: row.title, computer: device.id })} />) : null}
              </View>
            }) : null}
            {!isFolded(device.id) && model.catalogErrors[device.id] ? <Body padded>{model.catalogErrors[device.id]}</Body> : null}
            {!isFolded(device.id) && model.trees[device.id] && !workspaces.length ? <Body padded>No conversations yet.</Body> : null}
          </View>
        })}
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: theme.border, paddingTop: theme.spacing.sm }}>
        <Row title="Agents" onPress={() => change({ kind: 'agents' })} />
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

function AgentsPanel({ target, model, back, open }: { target?: Route; model: Mobile; back(): void; open(route: Route, modelName?: string): void }) {
  const [data, setData] = useState<{ route: Route; response: Agents }[]>()
  const [error, setError] = useState('')
  const owners = model.devices.filter(device => model.isOnline(device.id)).map(device => device.id)
  const available = owners.join(',')
  useEffect(() => {
    let live = true
    void (async () => {
      if (target) {
        if (!available.split(',').includes(target.computer)) { if (live) setData([]); return }
        const response = await get(ownerPath(target.computer, 'agents'), { conversation: target.id })
        if (live) { setError(''); setData([{ route: target, response }]) }
      } else {
        const results = await Promise.all((available ? available.split(',') as Computer[] : []).map(async computer => ({
          route: { id: '', computer, title: '' }, response: await get(ownerPath(computer, 'agents'), { running: '1' }),
        })))
        if (live) { setError(''); setData(results) }
      }
    })().catch(failure => { if (live) setError(errorText(failure)) })
    return () => { live = false }
  }, [available, target, model.revision])
  const theme = useTheme()
  return <>
    <Bar leading={<Action label="Back" onPress={back} />} title="Agents" />
    <ScrollView contentContainerStyle={{ padding: theme.spacing.md }}>
      {error ? <Body padded>{error}</Body> : !data ? <Body padded>Loading agents…</Body> : null}
      {target && model.connected && !model.isOnline(target.computer) ? <Body padded>{offlineText(target.computer)}</Body> : null}
      {data && !error && !data.some(group => group.response.agents.length || group.response.phaseRuns.length) &&
        (!target || model.isOnline(target.computer)) ? <Body padded>{target ? 'No agents in this conversation.' : 'No agents are running.'}</Body> : null}
      {data?.map(({ route, response }) => <View key={routeKey(route)}>
        {!target && response.agents.length ? <Body weight="bold" padded>{model.devices.find(device => device.id === route.computer)?.title}</Body> : null}
        {response.agents.map(agent => <ColumnRow key={agent.id} title={agent.title} columns={[agent.spec, stateLabel(agent.state)]}
          onPress={() => open({ computer: route.computer, id: agent.id, title: agent.title, parent: agent.parent ?? route.id }, agent.model)} />)}
        {response.phaseRuns.map(phaseRun => <View key={phaseRun.id}>
          <Row title={phaseRun.title} value={stateLabel(phaseRun.state)} />
          {phaseRun.specs.map(spec => <Row indent={theme.spacing.md} key={spec.id} title={spec.title} value={stateLabel(spec.state)} />)}
        </View>)}
      </View>)}
    </ScrollView>
  </>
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
  const [menu, setMenu] = useState(false)
  const [confirmation, setConfirmation] = useState<{ link: string; host: string }>()
  const [removing, setRemoving] = useState(false)
  const [pairing, setPairing] = useState(false)
  const [pairError, setPairError] = useState('')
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
    setPairError(host ? '' : 'Scan a SymphonAI pairing code from your Mac.')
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
    setPairError('')
    try { const link = await transport.scan(); if (link) deepLink.current(link) }
    catch (error) { setPairError(errorText(error)) }
  }
  const pair = async () => {
    if (!confirmation || pairing) return
    setConfirmation(undefined)
    setPairing(true)
    try { onAddress(await transport.pair(confirmation.link)) }
    catch (error) { setPairError(errorText(error)); setPairing(false) }
  }
  const remove = async () => {
    if (pairing) return
    setRemoving(false)
    setPairing(true)
    try { await transport.removePairing(); onAddress(undefined) }
    catch (error) { setPairError(errorText(error)); setPairing(false) }
  }
  const go = (next: Screen) => { setMenu(false); setDrawer(false); navigate(next) }
  const open = (route: Route) => { model.select(route); go({ kind: 'chat' }) }
  const back = () => {
    if (removing) setRemoving(false)
    else if (confirmation) setConfirmation(undefined)
    else if (menu) setMenu(false)
    else if (drawer) setDrawer(false)
    else if (screen.kind === 'workspace') go({ kind: 'device' })
    else if (screen.kind === 'preview') go({ kind: 'previews', computer: screen.computer })
    else if (screen.kind === 'agent') {
      model.select(screen.previous)
      go({ kind: 'agents', route: screen.from })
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
    onMoveShouldSetPanResponderCapture: (_, gesture) => gesture.x0 < 26 && gesture.dx > 22 && Math.abs(gesture.dy) < 22,
    onPanResponderRelease: (_, gesture) => { if (gesture.dx > 38) setDrawer(true) },
  }), [])
  const route = model.route
  const visibleConversation = useRef<{ computer: Computer; session: string } | undefined>(undefined)
  visibleConversation.current = route && screen.kind === 'chat' && !drawer && !route.workspace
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
    if (route && screen.kind === 'chat' && !drawer) transport.clearPush?.(route.computer, route.id)
  }, [route, screen.kind, drawer])
  const selected = route && model.trees[route.computer]?.flatMap(tree => tree.conversations).find(row => row.id === route.id)
  const running = model.transcript?.running ?? selected?.running ?? false
  const waiting = waitingRoutes(model).length
  const port = screen.kind === 'preview' ? model.previews[screen.computer]?.find(row => row.id === screen.target.id) : undefined
  const settings = !address || screen.kind === 'settings'
  return <SafeAreaView style={{ flex: 1, backgroundColor: background }}>
    <StatusBar barStyle={background === themes.dark.background ? 'light-content' : 'dark-content'} />
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'android' ? 'padding' : undefined}>
      <View style={{ flex: 1 }} {...(address && !drawer && screen.kind === 'chat' ? swipe.panHandlers : {})}>
        <View style={{ flex: 1 }} importantForAccessibility={drawer ? 'no-hide-descendants' : 'auto'}
          accessibilityElementsHidden={drawer} aria-hidden={drawer || undefined} pointerEvents={drawer ? 'none' : 'auto'}>
          {address && !model.connected && !settings ? <View style={{ paddingHorizontal: theme.spacing.lg,
            backgroundColor: theme.sidebar, borderBottomWidth: 1, borderColor: theme.border }}><Body small>Reconnecting…</Body></View> : null}
          {settings ? <>
            <Bar leading={address ? <Action label="Back" onPress={back} /> : undefined} title={address ? 'Settings' : 'Connect to SymphonAI'} />
            <View style={{ padding: theme.spacing.md }}>
              {address ? <Row title="Paired server" value={address.replace(/\/$/, '')} />
                : <Body padded>Scan the pairing code shown in SymphonAI.</Body>}
              <Row title={pairing ? 'Pairing…' : address ? 'Re-pair' : 'Scan pairing code'} onPress={() => void scan()} disabled={pairing} />
              {address ? <Row title="Remove pairing" onPress={() => setRemoving(true)} disabled={pairing} /> : null}
              <Row title="App version" value={version} />
              {pairError ? <Body padded color={theme.warning}>{pairError}</Body> : model.error && !model.connected ? <Body padded>{model.error}</Body> : null}
            </View>
          </> : null}
          {!settings && screen.kind === 'chat' ? <>
            <Bar leading={<View>
              <Action label="☰" name={waiting ? `Open drawer, ${waiting} ${waiting === 1 ? 'question' : 'questions'}` : 'Open drawer'} onPress={() => { setMenu(false); setDrawer(true) }} />
              {waiting > 0 ? <View pointerEvents="none" style={{ position: 'absolute', right: 0, top: 0,
                backgroundColor: theme.button, minWidth: 17, alignItems: 'center', borderRadius: theme.radius.md, paddingHorizontal: theme.spacing.xs }}>
                <Body small color={theme.buttonText}>{waiting}</Body></View> : null}
            </View>} title={selected?.title ?? route?.title ?? 'SymphonAI'}
              trailing={route && !route.workspace ? <Action label="⋯" name="Conversation menu" onPress={() => setMenu(value => !value)} /> : undefined} />
            {route ? <Chat key={routeKey(route)} model={model} route={route} running={running} /> :
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.spacing.sm }}>
                <Body>{model.error || (model.devices.length ? 'Choose a conversation to get started.' : 'Loading sessions…')}</Body>
                <Action label="New Session" primary disabled={!model.devices.some(device => model.isOnline(device.id))} onPress={() => go({ kind: 'device' })} />
              </View>}
            {menu && route ? <View style={{ position: 'absolute', inset: 0, zIndex: 5 }}>
              <Pressable accessibilityLabel="Dismiss menu" onPress={() => setMenu(false)} style={{ position: 'absolute', inset: 0 }} />
              <View style={{ position: 'absolute', top: model.connected ? 50 : 73, right: theme.spacing.sm, minWidth: 182,
                backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.border, borderRadius: theme.radius.sm, padding: theme.spacing.xs }}>
                <Row title="Agents" onPress={() => go({ kind: 'agents', route })} />
                {model.previews[route.computer]?.length ? <Row title="Preview" onPress={() => go({ kind: 'previews', computer: route.computer })} /> : null}
                {running ? <Row title="Stop" disabled={!model.isOnline(route.computer)} onPress={() => { setMenu(false); model.stop() }} /> : null}
              </View>
            </View> : null}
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
          {!settings && screen.kind === 'agents' ? <AgentsPanel target={screen.route} model={model} back={back}
            open={(agent, modelName) => { model.select(agent); go({ kind: 'agent', route: agent, model: modelName, from: screen.route, previous: route }) }} /> : null}
          {!settings && screen.kind === 'agent' ? <>
            <Bar leading={<Action label="Back" onPress={back} />} title={screen.route.title}
              trailing={screen.model && <Body small lines={1} style={{ maxWidth: '45%' }}>{screen.model}</Body>} />
            <Chat key={routeKey(screen.route)} model={model} route={screen.route} running={false} />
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
