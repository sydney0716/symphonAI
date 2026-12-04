import type { ComputerCatalog, NotchActivity } from './computer-contract.js'
import type { IslandAlert } from './notch.js'

type PhaseRun = { id: string; state: string; question_id?: string; plan_id?: string }
type Work = { phaseRuns?: PhaseRun[]; pending?: { key?: string; item?: string }[]; agents?: { entries?: { plan_id?: string; created_at?: number }[] }[] }
type Tracked = { previous: Map<string, string>; waiting: Map<string, boolean>; attention: Map<string, boolean> }
type Device = { seen: boolean; sessions: Map<string, Tracked>; failures: Map<string, number> }
const key = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u
const oneLine = (value: string, max: number) => Array.from(value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()).slice(0, max).join('')
const rows = (catalog: ComputerCatalog) => [...catalog.workspaces.flatMap(workspace => workspace.conversations), ...catalog.ungrouped]
const activePhaseRun = (state: string) => ['running', 'checking', 'paused', 'awaiting_decision', 'needs_attention'].includes(state)

export function atSymphonAI(focused: boolean, idleSeconds: number, locked: boolean, asleep: boolean) {
  return focused && idleSeconds < 120 && !locked && !asleep
}

export class NotchAlerts {
  private devices = new Map<string, Device>()

  constructor(private readonly send: (alert: IslandAlert) => void,
    private readonly clear: (device: string, conversation: string, alert: string) => void,
    private readonly focused: () => boolean) {}

  async refresh(options: {
    device: string; catalog: ComputerCatalog; activity: NotchActivity[]; failures: Map<string, number>;
    work(session: string): Promise<Work | undefined>; current(): boolean
  }) {
    const { device, work, current } = options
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
      for (const [alert, sent] of tracked.waiting) if (sent) this.clear(device, conversation, alert)
      state.sessions.delete(conversation)
    }
    const candidateWork = await Promise.all(candidates.slice(0, 24).map(async row => ({ row, snapshot: await work(row.id).catch(() => undefined) })))
    if (!current() || this.devices.get(device) !== state) return
    for (const { row, snapshot } of candidateWork) {
      if (!snapshot) continue
      const existing = state.sessions.get(row.id)
      const tracked: Tracked = existing ?? { previous: new Map(), waiting: new Map(), attention: new Map() }
      const emit = (kind: IslandAlert['kind'], id: string, reveal: string) => {
        if (this.focused()) return false
        this.send({ type: 'alert', kind, device, conversation: row.id,
          title: oneLine(row.title, 240) || 'Conversation', key: id, reveal })
        return true
      }
      const waiting = new Map<string, string>()
      for (const pending of snapshot.pending ?? []) {
        if (typeof pending.key === 'string' && key.test(pending.key)) {
          waiting.set('waiting-' + pending.key, typeof pending.item === 'string' && key.test(pending.item) ? pending.item : 'conversation')
        }
      }
      for (const phaseRun of snapshot.phaseRuns ?? []) {
        if (!key.test(phaseRun.id) || typeof phaseRun.state !== 'string') continue
        if (phaseRun.state === 'awaiting_decision' && typeof phaseRun.question_id === 'string' && key.test(phaseRun.question_id)) {
          waiting.set('waiting-' + phaseRun.question_id, phaseRun.id)
        }
        const previous = tracked.previous.get(phaseRun.id)
        const freshPlan = phaseRun.plan_id && snapshot.agents?.some(agent => agent.entries?.some(entry =>
          entry.plan_id === phaseRun.plan_id && typeof entry.created_at === 'number' && entry.created_at > Date.now() - 15_000))
        if (phaseRun.state !== previous && (previous || state.seen && freshPlan)) {
          if (phaseRun.state === 'kept' || phaseRun.state === 'done') emit('finished', 'finished-' + phaseRun.id, phaseRun.id)
          if (phaseRun.state === 'needs_attention') tracked.attention.set('attention-' + phaseRun.id, false)
        }
        const alert = 'attention-' + phaseRun.id
        if (tracked.attention.get(alert) === false) {
          if (phaseRun.state === 'needs_attention') tracked.attention.set(alert, emit('attention', alert, phaseRun.id))
          else tracked.attention.delete(alert)
        }
        tracked.previous.set(phaseRun.id, phaseRun.state)
      }
      // The catalog covers stock pending inputs (including approval cards),
      // while the work snapshot carries exact board question destinations.
      if (row.waiting && !waiting.size && (!tracked.waiting.size || tracked.waiting.has('waiting-conversation'))) {
        waiting.set('waiting-conversation', 'conversation')
      }
      for (const [previous, sent] of tracked.waiting) if (sent && !waiting.has(previous)) this.clear(device, row.id, previous)
      tracked.waiting = new Map([...waiting].map(([id, reveal]) => [id, tracked.waiting.get(id) || emit('needs-you', id, reveal)]))

      const failure = options.failures.get(row.id)
      if (failure !== undefined && failure !== state.failures.get(row.id)) {
        tracked.attention.set('attention-turn', false)
        state.failures.set(row.id, failure)
      }
      if (failure !== undefined && tracked.attention.get('attention-turn') === false)
        tracked.attention.set('attention-turn', emit('attention', 'attention-turn-' + failure, 'conversation'))
      if (tracked.waiting.size || tracked.attention.size || [...tracked.previous.values()].some(activePhaseRun) ||
          row.running || owners.has(row.id) || row.updatedAt > Date.now() - 30_000) state.sessions.set(row.id, tracked)
      else state.sessions.delete(row.id)
    }
    state.seen = true
  }

  opened(device: string, conversation: string) {
    const tracked = this.devices.get(device)?.sessions.get(conversation)
    if (!tracked) return
    tracked.attention.clear()
  }

  disconnected(device: string) {
    const state = this.devices.get(device)
    if (!state) return
    for (const [conversation, tracked] of state.sessions) {
      for (const [alert, sent] of tracked.waiting) if (sent) this.clear(device, conversation, alert)
    }
    this.devices.delete(device)
  }
}
