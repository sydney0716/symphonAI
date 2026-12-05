import { useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'
import type { Agents, Answer, Computer, Conversation, Device, PhoneDecision, Preview, Transcript, TurnActivity, Workspace } from '../../../plugins/board/src/mobile/protocol'
import { get, ownerPath, post } from './api'
import { transport } from './platform'
import { RequestError } from './transport'

export type Route = { computer: Computer; id: string; title: string; parent?: string; workspace?: string }
export type Tree = { workspace: Workspace; conversations: Conversation[] }
export type Pending = PhoneDecision & { computer: Computer; status?: 'sending' | 'answered' | 'elsewhere' }

export const routeKey = (route: Route) => `${route.computer}:${route.id}`
const actionKey = (item: Pending) => `${item.computer}:${item.id}`
function combineActivity(earlier?: TurnActivity[], newer?: TurnActivity[]) {
  const turns = new Map((earlier ?? []).map(turn => [turn.turn, turn]))
  for (const turn of newer ?? []) {
    const previous = turns.get(turn.turn)
    turns.set(turn.turn, { turn: turn.turn, human: turn.human || !!previous?.human,
      agentStarted: turn.agentStarted || !!previous?.agentStarted, question: turn.question || !!previous?.question })
  }
  return [...turns.values()].sort((left, right) => left.turn - right.turn)
}
function previousRoute(): Route | undefined {
  try {
    const route: Route = JSON.parse(transport.settings().lastConversation ?? 'null')
    if (route && ['ubuntu', 'mac'].includes(route.computer) && typeof route.id === 'string' && typeof route.title === 'string') return route
  } catch { /* A missing or old malformed route opens the session list. */ }
}
export const errorText = (error: unknown) => error instanceof RequestError ? error.message : 'The request failed. Please try again.'
export const offlineText = (id: Computer) => id === 'mac' ? 'This Mac is offline.' : 'Ubuntu is offline.'

export function useMobile(address: string | undefined) {
  const [route, setRoute] = useState<Route | undefined>(previousRoute)
  const [devices, setDevices] = useState<Device[]>([])
  const [trees, setTrees] = useState<Partial<Record<Computer, Tree[]>>>({})
  const [catalogErrors, setCatalogErrors] = useState<Partial<Record<Computer, string>>>({})
  const [decisions, setDecisions] = useState<Record<string, Pending>>({})
  const [previews, setPreviews] = useState<Partial<Record<Computer, Preview[]>>>({})
  const [teams, setTeams] = useState<Record<string, Agents>>({})
  const [transcripts, setTranscripts] = useState<Record<string, Transcript>>({})
  const [failed, setFailed] = useState<Record<string, string>>({})
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [draft, setDraft] = useState(() => route ? transport.loadDraft(routeKey(route)) : '')
  const [submitting, setSubmitting] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [shownActivity, setShownActivity] = useState<Record<string, boolean>>({})
  const showActivity = route ? !!shownActivity[routeKey(route)] : false
  const toggleActivity = () => {
    if (!route) return
    const key = routeKey(route)
    setShownActivity(old => ({ ...old, [key]: !old[key] }))
  }
  const current = useRef(route)
  const alive = useRef(true)
  const refresh = useRef<(force?: boolean) => void>(() => {})
  const activeAnswers = useRef(new Set<string>())
  const currentDevices = useRef<Device[]>([])
  const readingOlder = useRef(new Set<string>())
  const select = (next?: Route) => {
    current.current = next
    setRoute(next)
    setError('')
    setDraft(next ? transport.loadDraft(routeKey(next)) : '')
    if (!next?.parent && !next?.workspace) transport.rememberConversation(next ? JSON.stringify(next) : null)
    refresh.current(true)
  }
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!address) return
    let done = false
    let online = false
    let busy = false
    let dirty = false
    let broad = false
    let scheduled: ReturnType<typeof setTimeout> | undefined
    let disconnect: (() => void) | undefined
    async function load(all: boolean) {
      if (!online || done) return
      const target = current.current
      try {
        const devices = all || !currentDevices.current.length ? (await get('/v1/info')).computers : currentDevices.current
        if (done || !online) return
        currentDevices.current = devices
        setDevices(devices)
        setError(value => value === 'Reconnecting…' ? '' : value)
        const catalog = async (owner: Device) => {
          const { workspaces } = await get(ownerPath(owner.id, 'workspaces'))
          const rows = await Promise.all(workspaces.map(async workspace => ({
            workspace, ...(await get(ownerPath(owner.id, `workspaces/${workspace.id}/conversations`))),
          })))
          if (!done && online) {
            setTrees(old => ({ ...old, [owner.id]: rows }))
            setCatalogErrors(old => old[owner.id] ? { ...old, [owner.id]: undefined } : old)
          }
        }
        const waiting = async (owner: Device) => {
          const { decisions: rows } = await get(ownerPath(owner.id, 'decisions'))
          if (done || !online) return
          setDecisions(previous => {
            const next = { ...previous }
            const present = new Set(rows.map(row => row.id))
            for (const [key, old] of Object.entries(previous)) {
              if (old.computer === owner.id && !old.status && !present.has(old.id)) next[key] = { ...old, status: 'elsewhere' }
            }
            for (const row of rows) {
              const key = actionKey({ ...row, computer: owner.id })
              next[key] = { ...row, computer: owner.id, status: previous[key]?.status }
            }
            return next
          })
        }
        const ports = async (owner: Device) => {
          const { previews: rows } = await get(ownerPath(owner.id, 'previews'))
          if (done || !online) return
          setPreviews(old => ({ ...old, [owner.id]: [...rows, ...(old[owner.id] ?? [])
            .filter(item => !rows.some(row => row.id === item.id)).map(item => ({ ...item, state: 'stopped' as const }))] }))
        }
        const requests = all ? devices.flatMap(device => [catalog(device).catch(failure => {
          if (!done && online) setCatalogErrors(old => ({ ...old, [device.id]: errorText(failure) }))
        }),
          ...(device.state === 'connected' ? [waiting(device), ports(device)] : [])]) : []
        if (target && !target.workspace && devices.some(device => device.id === target.computer && device.state === 'connected')) {
          const owner = target.parent ?? target.id
          requests.push(get(ownerPath(target.computer, 'agents'), { conversation: owner }).then(team => {
            if (!done && online) setTeams(old => ({ ...old, [`${target.computer}:${owner}`]: team }))
          }))
          requests.push((async () => {
            const key = routeKey(target)
            try {
              const transcript = await get(ownerPath(target.computer, `conversations/${target.id}`), { parent: target.parent })
              if (done || !online) return
              setFailed(old => old[key] ? { ...old, [key]: '' } : old)
              setTranscripts(old => {
                const previous = old[key]
                const first = transcript.items[0]?.time
                const older = first === undefined ? [] : previous?.items.filter(item => item.time < first) ?? []
                const items = [...new Map([...older, ...transcript.items].map(item => [item.id, item])).values()]
                return { ...old, [key]: { ...transcript, items, before: older.length ? previous?.before : transcript.before,
                  activity: combineActivity(older.length ? previous?.activity : undefined, transcript.activity) } }
              })
            } catch (failure) {
              if (!done && online) setFailed(old => ({ ...old, [key]: errorText(failure) }))
            }
          })())
        }
        await Promise.allSettled(requests)
        if (!done && online && all) setRevision(value => value + 1)
      } catch (failure) {
        if (!done && online) setError(errorText(failure))
      }
    }
    function queue(all = false) {
      dirty = true
      broad ||= all
      if (!online || busy || scheduled !== undefined) return
      scheduled = setTimeout(async () => {
        scheduled = undefined
        if (!online || !dirty || done) return
        busy = true
        const all = broad
        broad = dirty = false
        await load(all)
        busy = false
        if (dirty) queue()
      }, 75)
    }
    const resume = () => {
      if (disconnect) return
      disconnect = transport.events(event => {
        if (done) return
        if (event.kind === 'open') { online = true; setConnected(true); setError(''); queue(true) }
        else if (event.kind === 'close') {
          online = false
          setConnected(false)
          if (event.value && !currentDevices.current.length) setError(event.value)
        } else {
          const change = event.frame.event
          if (change.type === 'conversation.changed') {
            const target = current.current
            if (target?.id === change.session && target?.computer === change.computer) queue()
          } else queue(true)
        }
      })
    }
    refresh.current = queue
    if (AppState.currentState !== 'background') resume()
    const subscriber = AppState.addEventListener('change', state => {
      if (state === 'active') resume()
      else if (state === 'background') { disconnect?.(); disconnect = undefined; online = false; setConnected(false) }
    })
    return () => {
      done = true
      clearTimeout(scheduled)
      subscriber.remove()
      disconnect?.()
      refresh.current = () => {}
    }
  }, [address])

  const isOnline = (owner: Computer) => connected && devices.some(device => device.id === owner && device.state === 'connected')
  const transcript = route && !route.workspace ? transcripts[routeKey(route)] : undefined
  const edit = (text: string) => {
    setDraft(text)
    if (route) transport.saveDraft(routeKey(route), text)
  }
  const run = async (action: () => Promise<void>) => {
    if (submitting) return
    setSubmitting(true)
    setError('')
    try { await action() }
    catch (failure) { if (alive.current) setError(errorText(failure)) }
    finally { if (alive.current) setSubmitting(false) }
  }
  const send = () => {
    if (!route || !isOnline(route.computer) || route.parent || !draft.trim()) return
    const key = routeKey(route)
    const text = draft
    const body = { text, requestId: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}` }
    void run(async () => {
      if (route.workspace) {
        const { id } = await post(ownerPath(route.computer, 'conversations'), { ...body, workspace: route.workspace })
        transport.saveDraft(key, '')
        if (alive.current && current.current === route) select({ id, computer: route.computer, title: 'New conversation' })
      } else {
        await post(ownerPath(route.computer, `conversations/${route.id}/messages`), body)
        if (transport.loadDraft(key) === text) {
          transport.saveDraft(key, '')
          if (alive.current && current.current === route) setDraft('')
        }
      }
      if (alive.current) refresh.current(true)
    })
  }
  const stop = () => {
    if (!route || route.parent || !isOnline(route.computer)) return
    void run(async () => { await post(ownerPath(route.computer, `conversations/${route.id}/stop`), {}); refresh.current(true) })
  }
  const older = async () => {
    if (!route || !transcript?.before || !isOnline(route.computer)) return
    const key = routeKey(route)
    if (readingOlder.current.has(key)) return
    readingOlder.current.add(key)
    setLoadingOlder(true)
    try {
      const page = await get(ownerPath(route.computer, `conversations/${route.id}`), { before: transcript.before, parent: route.parent })
      if (!alive.current) return
      setTranscripts(old => ({ ...old, [key]: { ...old[key], before: page.before,
        items: [...new Map([...page.items, ...old[key].items].map(item => [item.id, item])).values()],
        activity: combineActivity(page.activity, old[key].activity) } }))
    } catch (failure) {
      if (alive.current && current.current === route) setError(errorText(failure))
    } finally {
      readingOlder.current.delete(key)
      if (alive.current) setLoadingOlder(false)
    }
  }
  const answer = async (item: Pending, answer: Answer) => {
    const key = actionKey(item)
    if (item.status || activeAnswers.current.has(key) || !isOnline(item.computer)) return
    activeAnswers.current.add(key)
    const status = (state?: Pending['status']) => {
      if (alive.current) setDecisions(old => ({ ...old, [key]: { ...item, status: state } }))
    }
    status('sending')
    try {
      await post(ownerPath(item.computer, `decisions/${item.id}`), { answer })
      status('answered')
    } catch (failure) {
      if (failure instanceof RequestError && failure.status === 409) status('elsewhere')
      else { status(); throw failure }
    } finally { activeAnswers.current.delete(key); if (alive.current) refresh.current(true) }
  }
  const team = route ? teams[`${route.computer}:${route.parent ?? route.id}`] : undefined
  return { route, select, devices, trees, catalogErrors, decisions: Object.values(decisions), previews, transcript, team, failed: route ? failed[routeKey(route)] : '', revision,
    connected, isOnline, error, draft, edit, submitting, send, stop, older, loadingOlder, answer, showActivity, toggleActivity }
}
export type Mobile = ReturnType<typeof useMobile>
