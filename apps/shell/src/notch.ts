import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { NotchActivity, NotchPreferences } from './computer-contract.js'
import type { PlanUsageRow } from './plan-usage.js'

export const notchBundle = 'SymphonAI Notch.app'
const executable = 'Contents/MacOS/SymphonAI Notch'
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u
const roles = new Set(['Leader', 'Imp', 'Exp', 'Rev'])
const line = (value: string, max: number) => Array.from(value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()).slice(0, max).join('')

export function parseNotchActivity(raw: unknown): NotchActivity[] | undefined {
  if (!Array.isArray(raw) || raw.length > 2000) return
  const seen = new Set<string>()
  const rows: NotchActivity[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object' || typeof row.agent !== 'string' || !id.test(row.agent) || seen.has(row.agent) ||
        typeof row.conversation !== 'string' || !id.test(row.conversation) || !roles.has(row.label) ||
        typeof row.title !== 'string' || row.title.length > 8192 || !Number.isFinite(row.activeAt) || row.activeAt < 0) return
    seen.add(row.agent)
    rows.push({ agent: row.agent, conversation: row.conversation, title: line(row.title, 240) || 'Conversation',
      label: row.label, activeAt: Math.min(row.activeAt, Date.now()) })
  }
  return rows
}

export interface IslandSession {
  device: string
  deviceName: string
  conversation: string
  title: string
  label: NotchActivity['label']
  more: number
  activeAt: number
}

type IslandRecent = Pick<IslandSession, 'device' | 'deviceName' | 'conversation' | 'title'> & { updatedAt: number }

export interface IslandAlert {
  type: 'alert'
  kind: 'finished' | 'needs-you' | 'attention'
  device: string
  conversation: string
  title: string
  key: string
  reveal?: string
  quiet?: boolean
}

const alertId = (device: string, conversation: string, key: string) => [device, conversation, key].join(':')

export function islandSessions(devices: Iterable<{ id: string; label: string; activity: NotchActivity[] }>): IslandSession[] {
  const result: IslandSession[] = []
  for (const device of devices) {
    const grouped = new Map<string, NotchActivity[]>()
    for (const item of device.activity) {
      const group = grouped.get(item.conversation) ?? []
      group.push(item)
      grouped.set(item.conversation, group)
    }
    for (const [conversation, agents] of grouped) {
      const newest = agents.reduce((a, b) => a.activeAt >= b.activeAt ? a : b)
      result.push({ device: device.id, deviceName: line(device.label, 80), conversation, title: newest.title,
        label: newest.label, more: Math.min(1000, agents.length - 1), activeAt: newest.activeAt })
    }
  }
  return result.sort((a, b) => b.activeAt - a.activeAt || a.conversation.localeCompare(b.conversation)).slice(0, 256)
}

export class NotchHelper {
  private wanted = false
  private child?: ChildProcess
  private retry?: ReturnType<typeof setTimeout>
  private backoff = 250
  private starting = false
  private launch?: Promise<string>
  private exiting?: Promise<void>
  private sessions: IslandSession[] = []
  private recent: IslandRecent[] = []
  private alerts = new Map<string, IslandAlert>()
  private emitted = new Set<string>()
  private sounds = false
  private focused = false
  private state = JSON.stringify({ type: 'state', sessions: [] })
  private usage = JSON.stringify({ type: 'plan-usage', plans: [] })

  constructor(private readonly packagedResources: string | undefined, private readonly open: (device: string, conversation: string, reveal?: string) => void) {}

  preferences({ enabled, sounds }: NotchPreferences) {
    if (this.sounds !== sounds) {
      this.sounds = sounds
      this.write(JSON.stringify({ type: 'preferences', sounds }))
    }
    if (enabled === this.wanted) return
    this.wanted = enabled
    if (enabled) void this.start()
    else { this.alerts.clear(); this.emitted.clear(); void this.stop() }
  }

  setFocused(focused: boolean) {
    if (this.focused === focused) return
    this.focused = focused
    this.write(JSON.stringify({ type: 'focus', focused }))
  }

  setPlanUsage(plans: PlanUsageRow[]) {
    const usage = JSON.stringify({ type: 'plan-usage', plans })
    if (usage === this.usage) return
    this.usage = usage
    this.write(usage)
  }

  update(sessions: IslandSession[], recent: IslandRecent[] = []) {
    const seen = new Set<string>()
    this.recent = recent.filter(row => id.test(row.device) && id.test(row.conversation) && typeof row.title === 'string' &&
      Number.isFinite(row.updatedAt) && row.updatedAt >= 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter(row => {
        const key = row.device + ':' + row.conversation
        if (seen.has(key)) return false
        seen.add(key)
        return true
      }).slice(0, 256)
      .map(row => ({ ...row, title: line(row.title, 240) || 'Conversation', deviceName: line(row.deviceName, 80) }))
    const state = JSON.stringify({ type: 'state', sessions, recent: this.recent })
    this.sessions = sessions
    if (state === this.state) return
    this.state = state
    this.write(state)
  }

  alert(alert: IslandAlert) {
    if (!this.wanted) return
    const id = alertId(alert.device, alert.conversation, alert.key)
    if (alert.kind !== 'needs-you') {
      for (const prior of this.alerts.values()) {
        if (prior.kind === alert.kind && prior.device === alert.device && prior.conversation === alert.conversation && prior.key !== alert.key)
          this.clear(prior.device, prior.conversation, prior.key)
      }
    }
    this.alerts.set(id, alert)
    if (this.write(JSON.stringify(alert))) this.emitted.add(id)
  }

  clear(device: string, conversation: string, key: string) {
    const id = alertId(device, conversation, key)
    this.alerts.delete(id)
    this.emitted.delete(id)
    this.write(JSON.stringify({ type: 'clear', device, conversation, key }))
  }

  opened(device: string, conversation: string) {
    for (const alert of this.alerts.values()) {
      if (alert.kind !== 'needs-you' && alert.device === device && alert.conversation === conversation)
        this.clear(device, conversation, alert.key)
    }
  }

  disconnected(device: string, removed = false) {
    for (const alert of this.alerts.values()) {
      if (alert.device === device && (removed || alert.kind === 'needs-you')) this.clear(device, alert.conversation, alert.key)
    }
  }

  private write(message: string) {
    const stream = this.child?.stdin
    if (!stream || stream.destroyed || stream.writableEnded) return false
    stream.write(message + '\n')
    return true
  }

  private async resolveExecutable() {
    if (this.packagedResources) return join(this.packagedResources, '..', 'Helpers', notchBundle, executable)
    if (process.env.SYMPHONAI_NOTCH_HELPER) return process.env.SYMPHONAI_NOTCH_HELPER
    const directory = fileURLToPath(new URL('../../notch/', import.meta.url))
    await promisify(execFile)('/bin/sh', [join(directory, 'build.sh')])
    return join(directory, 'lib', notchBundle, executable)
  }

  private async start() {
    if (!this.wanted || this.child || this.starting) return
    this.starting = true
    try {
      this.launch ??= this.resolveExecutable()
      const executable = await this.launch
      if (!this.wanted) return
      const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'ignore'] })
      this.child = child
      const started = Date.now()
      this.exiting = new Promise(resolve => child.once('close', () => {
        this.child = undefined
        this.exiting = undefined
        if (Date.now() - started > 10_000) this.backoff = 250
        this.restart()
        resolve()
      }))
      child.on('error', () => {})
      child.stdin?.on('error', () => {})
      let pending = ''
      let dropping = false
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        for (const [index, fragment] of chunk.split('\n').entries()) {
          if (index > 0) {
            if (!dropping) this.receive(pending)
            pending = ''
            dropping = false
          }
          if (!dropping && pending.length + fragment.length <= 2048) pending += fragment
          else dropping = true
        }
      })
      this.write(JSON.stringify({ type: 'focus', focused: this.focused }))
      this.write(JSON.stringify({ type: 'preferences', sounds: this.sounds }))
      this.write(this.state)
      this.write(this.usage)
      for (const [id, alert] of this.alerts) {
        this.write(JSON.stringify(this.emitted.has(id) ? { ...alert, quiet: true } : alert))
        this.emitted.add(id)
      }
    } catch {
      this.launch = undefined
      this.restart()
    } finally {
      this.starting = false
    }
  }

  private receive(raw: string) {
    if (!this.wanted) return
    try {
      const message = JSON.parse(raw)
      if (message?.type !== 'open' || typeof message.device !== 'string' || typeof message.conversation !== 'string' ||
          !id.test(message.device) || !id.test(message.conversation)) return
      const { device, conversation, key } = message
      if (typeof key === 'string' && key.length <= 220) {
        const alert = this.alerts.get(alertId(device, conversation, key))
        if (alert) this.open(device, conversation, alert.reveal)
      } else if (key === undefined && [...this.sessions, ...this.recent].some(row => row.device === device && row.conversation === conversation)) {
        this.open(device, conversation)
      }
    } catch { /* Ignore malformed helper output. */ }
  }

  private restart() {
    if (!this.wanted || this.retry) return
    const wait = this.backoff
    this.backoff = Math.min(wait * 2, 10_000)
    this.retry = setTimeout(() => {
      this.retry = undefined
      void this.start()
    }, wait)
  }

  async stop() {
    this.wanted = false
    clearTimeout(this.retry)
    this.retry = undefined
    const child = this.child
    if (!child) return
    child.stdin?.end()
    const terminate = setTimeout(() => child.kill('SIGTERM'), 400)
    const kill = setTimeout(() => child.kill('SIGKILL'), 1000)
    try { await this.exiting }
    finally { clearTimeout(terminate); clearTimeout(kill) }
  }
}
