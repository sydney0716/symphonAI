import type { ComputerCatalog, ConversationRow, NotchActivity } from './computer-contract.js'
import type { IslandAlert } from './notch.js'

type Loop = { id: string; state: string; question_id?: string; plan_id?: string }
type Work = { loops?: Loop[]; pending?: { key?: string; item?: string }[]; agents?: { entries?: { plan_id?: string; created_at?: number }[] }[] }
type Tracked = { previous: Map<string, string>; waiting: Set<string>; attention: Set<string> }
type Device = { seen: boolean; sessions: Map<string, Tracked>; failures: Map<string, number> }
const key = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u
const oneLine = (value: string, max: number) => Array.from(value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()).slice(0, max).join('')
const rows = (catalog: ComputerCatalog) => [...catalog.workspaces.flatMap(workspace => workspace.conversations), ...catalog.ungrouped]
const activeLoop = (state: string) => ['running', 'checking', 'paused', 'awaiting_decision', 'needs_attention'].includes(state)

export class NotchAlerts {
  private devices = new Map<string, Device>()

  constructor(private readonly send: (alert: IslandAlert) => void,
    private readonly clear: (device: string, conversation: string, alert: string) => void,
    private readonly visible: (device: string, conversation: string) => boolean) {}

  async refresh(options: {
    device: string; label: string; catalog: ComputerCatalog; activity: NotchActivity[]; failures: Map<string, number>;
    work(session: string): Promise<Work | undefined>; current(): boolean
  }) {
    const { device, label, work, current } = options
    const state = this.devices.get(device) ?? { seen: false, sessions: new Map(), failures: new Map() } satisfies Device
    this.devices.set(device, state)
    const catalog = new Map(rows(options.catalog).filter(row => typeof row.id === 'string' && key.test(row.id)).map(row => [row.id, row]))
    const owners = new Set(options.activity.map(agent => agent.conversation))
    const children = new Set(options.activity.filter(agent => agent.agent !== agent.conversation).map(agent => agent.agent))
    const candidates = [...catalog.values()].filter(row => !children.has(row.id) &&
      (row.waiting || row.running || owners.has(row.id) || options.failures.has(row.id) ||
        row.updatedAt > Date.now() - 30_000 || state.sessions.has(row.id)))
    candidates.sort((a, b) => Number(Boolean(b.waiting)) - Number(Boolean(a.waiting)) || b.updatedAt - a.updatedAt)
    for (const [conversation, tracked] of state.sessions) {
      if (catalog.has(conversation)) continue
      for (const alert of [...tracked.waiting, ...tracked.attention]) this.clear(device, conversation, alert)
      state.sessions.delete(conversation)
    }
    const candidateWork = await Promise.all(candidates.slice(0, 24).map(async row => ({ row, snapshot: await work(row.id).catch(() => undefined) })))
    if (!current() || this.devices.get(device) !== state) return
    const quiet = (row: ConversationRow) => this.visible(device, row.id)
    for (const { row, snapshot } of candidateWork) {
      if (!snapshot) continue
      const existing = state.sessions.get(row.id)
      const tracked: Tracked = existing ?? { previous: new Map(), waiting: new Set(), attention: new Set() }
      const emit = (kind: IslandAlert['kind'], id: string, labelText: string, reveal?: string) => {
        this.send({ type: 'alert', kind, device, deviceName: oneLine(label, 80), conversation: row.id,
          title: oneLine(row.title, 240) || 'Conversation', label: labelText, key: id, reveal,
          quiet: kind === 'needs-you' && quiet(row) })
      }
      const waiting = new Map<string, string>()
      for (const pending of snapshot.pending ?? []) {
        if (typeof pending.key === 'string' && key.test(pending.key)) {
          waiting.set('waiting-' + pending.key, typeof pending.item === 'string' && key.test(pending.item) ? pending.item : 'conversation')
        }
      }
      for (const loop of snapshot.loops ?? []) {
        if (!/^L[1-9]\d{0,8}$/u.test(loop.id) || typeof loop.state !== 'string') continue
        if (loop.state === 'awaiting_decision' && typeof loop.question_id === 'string' && key.test(loop.question_id)) {
          waiting.set('waiting-' + loop.question_id, loop.id)
        }
        const previous = tracked.previous.get(loop.id)
        const freshPlan = loop.plan_id && snapshot.agents?.some(agent => agent.entries?.some(entry =>
          entry.plan_id === loop.plan_id && typeof entry.created_at === 'number' && entry.created_at > Date.now() - 15_000))
        if (loop.state !== previous && (previous || state.seen && freshPlan)) {
          if (loop.state === 'kept' || loop.state === 'done') emit('finished', 'finished-' + loop.id, loop.id, loop.id)
          if (loop.state === 'needs_attention') {
            const alert = 'attention-' + loop.id
            emit('attention', alert, 'Needs attention', loop.id)
            tracked.attention.add(alert)
          }
        }
        tracked.previous.set(loop.id, loop.state)
      }
      // The catalog covers stock pending inputs (including approval cards),
      // while the work snapshot carries exact board question destinations.
      if (row.waiting && !waiting.size && (!tracked.waiting.size || tracked.waiting.has('waiting-conversation'))) {
        waiting.set('waiting-conversation', 'conversation')
      }
      for (const previous of tracked.waiting) if (!waiting.has(previous)) this.clear(device, row.id, previous)
      for (const [id, reveal] of waiting) if (!tracked.waiting.has(id)) emit('needs-you', id, 'Needs you', reveal)
      tracked.waiting = new Set(waiting.keys())

      const failure = options.failures.get(row.id)
      if (failure !== undefined && failure !== state.failures.get(row.id)) {
        const old = 'attention-turn'
        if (tracked.attention.delete(old)) this.clear(device, row.id, old)
        emit('attention', old, 'Needs attention', 'conversation')
        tracked.attention.add(old)
        state.failures.set(row.id, failure)
      }
      if (tracked.waiting.size || tracked.attention.size || [...tracked.previous.values()].some(activeLoop) ||
          row.running || owners.has(row.id) || row.updatedAt > Date.now() - 30_000) state.sessions.set(row.id, tracked)
      else state.sessions.delete(row.id)
    }
    state.seen = true
  }

  opened(device: string, conversation: string) {
    const tracked = this.devices.get(device)?.sessions.get(conversation)
    if (!tracked) return
    for (const alert of tracked.attention) this.clear(device, conversation, alert)
    tracked.attention.clear()
  }

  disconnected(device: string) {
    const state = this.devices.get(device)
    if (!state) return
    for (const [conversation, tracked] of state.sessions) {
      for (const alert of [...tracked.waiting, ...tracked.attention]) this.clear(device, conversation, alert)
    }
    this.devices.delete(device)
  }
}
