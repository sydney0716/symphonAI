import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginEnvironment } from './launch-environment.js'

const plans = {
  Claude: ['claude', '-p', '/usage', '--model', 'symphonai-no-model', '--output-format', 'json', '--no-session-persistence', '--safe-mode'],
  Codex: ['codex', 'app-server'],
  Gemini: ['agy', 'usage', '--json'],
}
type Plan = keyof typeof plans
type UsageWindow = { usedPercent: number; resetsAt?: number }
export type PlanUsageRow = { plan: Plan; fiveHour?: UsageWindow; weekly?: UsageWindow }
type Failure = 'not installed' | 'not signed in' | 'timed out' | 'could not start' | 'command failed' | 'unreadable answer'

const signedOut = /not logged in|not signed in|login required|sign[- ]in required|please (?:log|sign) in|requires? (?:you to (?:log|sign) in|chatgpt (?:login|authentication|account))|unauthenticated|unauthorized/i
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')

function claudeReset(line: string) {
  const match = line.match(/resets ([A-Za-z]{3}) (\d{1,2})(?: at |, )(\d{1,2})(?::(\d{2}))?(am|pm) \(([^)]+)\)/i)
  if (!match) return
  const [, month, day, hour, minute = '0', period, timeZone] = match
  const monthIndex = months.indexOf(month)
  if (monthIndex < 0 || +hour < 1 || +hour > 12 || +minute > 59 || +day < 1 || +day > 31) return
  try {
    const format = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
    })
    const local = (at: number) => {
      const fields = Object.fromEntries(format.formatToParts(at).map(part => [part.type, Number(part.value)]))
      return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute)
    }
    const current = local(Date.now())
    const year = new Date(current).getUTCFullYear()
    const wallTime = (year: number) => Date.UTC(year, monthIndex, +day, +hour % 12 + (period.toLowerCase() === 'pm' ? 12 : 0), +minute)
    let wall = wallTime(year)
    const halfYear = 183 * 86_400_000
    if (wall - current > halfYear) wall = wallTime(year - 1)
    if (current - wall > halfYear) wall = wallTime(year + 1)
    if (new Date(wall).getUTCDate() !== +day) return
    let instant = wall + (wall - local(wall))
    instant += wall - local(instant)
    if (local(instant) === wall) return instant
  } catch { /* Unknown time zone. */ }
}

function usageWindow(percent: unknown, resetsAt?: number): UsageWindow | undefined {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return
  return { usedPercent: percent, resetsAt: resetsAt !== undefined && Number.isFinite(new Date(resetsAt).getTime()) && resetsAt > 0 ? resetsAt : undefined }
}

function parseUsage(plan: Plan, answer: any): PlanUsageRow | undefined {
  const row: PlanUsageRow = { plan }
  if (plan === 'Claude') {
    if (answer?.num_turns !== 0 || answer.is_error !== false || typeof answer.result !== 'string') return
    for (const line of answer.result.split('\n')) {
      const match = line.match(/^\s*(Current session|Current week \(all models\)):\s*(\d+(?:\.\d+)?)% used\b/i)
      if (match) row[match[1].toLowerCase() === 'current session' ? 'fiveHour' : 'weekly'] = usageWindow(+match[2], claudeReset(line))
    }
  } else if (plan === 'Codex') {
    const limits = answer?.result?.rateLimits
    for (const limit of [limits?.primary, limits?.secondary]) {
      const duration = limit?.windowDurationMins
      if (duration === 300 || duration === 10080) {
        row[duration === 300 ? 'fiveHour' : 'weekly'] = usageWindow(limit.usedPercent, typeof limit.resetsAt === 'number' ? limit.resetsAt * 1000 : undefined)
      }
    }
  } else {
    const groups = answer?.command?.data?.groups
    if (!Array.isArray(groups)) return
    for (const group of groups) {
      if (!Array.isArray(group?.buckets)) continue
      for (const bucket of group.buckets) {
        if (bucket?.id !== 'gemini-5h' && bucket?.id !== 'gemini-weekly') continue
        if (typeof bucket.remaining_fraction !== 'number') continue
        row[bucket.id === 'gemini-5h' ? 'fiveHour' : 'weekly'] = usageWindow(
          (1 - bucket.remaining_fraction) * 100,
          typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : undefined,
        )
      }
    }
  }
  if (row.fiveHour || row.weekly) return row
}

function checkPlan(plan: Plan, cwd: string, env: NodeJS.ProcessEnv, version: string, signal: AbortSignal) {
  return new Promise<PlanUsageRow | Failure>(resolve => {
    const [command, ...args] = plans[plan]
    const rpc = plan === 'Codex'
    const child = spawn(command, args, { cwd, env, detached: true, stdio: [rpc ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    let output = ''
    let errors = ''
    let initialized = false
    let result: PlanUsageRow | Failure | undefined
    let groupStopped = false
    const killGroup = () => {
      if (child.pid && !groupStopped) {
        groupStopped = true
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* The group has exited. */ }
      }
    }
    const finish = (next: PlanUsageRow | Failure) => {
      result ??= next
      killGroup()
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    const abort = () => finish('command failed')
    const timeout = setTimeout(() => finish('timed out'), 30_000)
    signal.addEventListener('abort', abort, { once: true })
    child.stdin?.on('error', () => finish('command failed'))
    const send = (message: object) => child.stdin?.write(JSON.stringify(message) + '\n')
    if (rpc) send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'symphonai', title: 'SymphonAI', version } } })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      errors = (errors + chunk).slice(-8192)
    })
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (output.length > 262_144) return finish('unreadable answer')
      if (!rpc) return
      let end = output.indexOf('\n')
      while (end >= 0) {
        const line = output.slice(0, end)
        output = output.slice(end + 1)
        let reply
        try { reply = JSON.parse(line) } catch { return finish('unreadable answer') }
        if (reply?.id === 1 && !initialized && !reply.method) {
          if (!reply.result) return finish(signedOut.test(reply.error?.message ?? '') ? 'not signed in' : 'command failed')
          initialized = true
          send({ method: 'initialized' })
          send({ id: 2, method: 'account/rateLimits/read' })
        } else if (reply?.id === 2 && initialized && !reply.method) {
          return finish(parseUsage(plan, reply) ?? (signedOut.test(reply.error?.message ?? '') ? 'not signed in' : 'unreadable answer'))
        }
        end = output.indexOf('\n')
      }
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ENOENT' ? 'not installed' : 'could not start')
    })
    child.once('close', code => {
      killGroup()
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      if (result !== undefined) return resolve(result)
      if (signedOut.test(errors)) return resolve('not signed in')
      if (rpc) return resolve('command failed')
      try {
        const answer = JSON.parse(output)
        if (signedOut.test([answer?.result, answer?.message, answer?.error?.message].filter(value => typeof value === 'string').join('\n'))) {
          return resolve('not signed in')
        }
        if (code === 0) return resolve(parseUsage(plan, answer) ?? 'unreadable answer')
      } catch { /* CLI output can be plain text or malformed JSON. */ }
      resolve(code === 0 ? 'unreadable answer' : 'command failed')
    })
  })
}

export class PlanUsage {
  private polling?: AbortController
  private timer?: ReturnType<typeof setInterval>
  private expiry?: ReturnType<typeof setTimeout>
  private nudge?: ReturnType<typeof setTimeout>
  private pending?: Promise<void>
  private queued = false
  private refreshedAt = 0
  private readonly rows = new Map<Plan, PlanUsageRow>()
  private readonly stale = new Set<Plan>()

  constructor(private readonly node: string, private readonly version: string, private readonly logs: string,
    private readonly publish: (rows: PlanUsageRow[]) => void) {}

  start() {
    if (this.polling) return
    this.polling = new AbortController()
    this.publishRows()
    this.refresh()
    this.timer = setInterval(() => this.refresh(), 5 * 60_000)
  }

  refreshSoon() {
    if (!this.polling) return
    if (this.pending) {
      this.queued = true
      return
    }
    const wait = 60_000 - (Date.now() - this.refreshedAt)
    if (wait <= 0) {
      this.refresh()
      return
    }
    if (this.nudge) return
    this.nudge = setTimeout(() => {
      this.nudge = undefined
      this.refresh()
    }, wait)
  }

  private refresh() {
    const signal = this.polling?.signal
    if (!signal || this.pending) return
    this.refreshedAt = Date.now()
    this.queued = false
    clearTimeout(this.nudge)
    this.nudge = undefined
    this.pending = this.check(signal).finally(() => {
      this.pending = undefined
      if (signal.aborted) {
        this.refresh()
      } else if (this.queued) {
        this.queued = false
        this.refreshSoon()
      }
    })
  }

  async stop() {
    clearInterval(this.timer)
    clearTimeout(this.expiry)
    clearTimeout(this.nudge)
    this.nudge = undefined
    this.queued = false
    this.polling?.abort()
    this.polling = undefined
    await this.pending
  }

  private async log(plan: Plan, reason: Failure) {
    await mkdir(this.logs, { recursive: true, mode: 0o700 })
      .then(() => appendFile(join(this.logs, 'plan-usage.log'), `${new Date().toISOString()} ${plan}: ${reason}\n`, { mode: 0o600 }))
      .catch(() => {})
  }

  private async check(signal: AbortSignal) {
    const env = await loginEnvironment(this.node, () => {}, signal)
    if (signal.aborted) return
    const cwd = await mkdtemp(join(tmpdir(), 'symphonai-plan-usage-')).catch(() => undefined)
    try {
      if (signal.aborted) return
      await Promise.all((Object.keys(plans) as Plan[]).map(async plan => {
        const result = cwd ? await checkPlan(plan, cwd, env, this.version, signal) : 'could not start'
        if (signal.aborted) return
        if (typeof result !== 'string') {
          this.rows.set(plan, result)
          this.stale.delete(plan)
        } else if (result === 'not installed' || result === 'not signed in') {
          this.rows.delete(plan)
          this.stale.delete(plan)
        } else {
          this.stale.add(plan)
        }
        this.publishRows()
        if (typeof result === 'string') await this.log(plan, result)
      }))
    } finally {
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {})
    }
  }

  private publishRows() {
    clearTimeout(this.expiry)
    const now = Date.now()
    let next = Infinity
    for (const plan of this.stale) {
      const row = this.rows.get(plan)
      const reset = Math.min(row?.fiveHour?.resetsAt ?? Infinity, row?.weekly?.resetsAt ?? Infinity)
      if (reset <= now) this.rows.delete(plan)
      else next = Math.min(next, reset)
    }
    if (Number.isFinite(next)) this.expiry = setTimeout(() => this.publishRows(), Math.min(next - now, 2_147_483_647))
    this.publish((Object.keys(plans) as Plan[]).flatMap(plan => this.rows.get(plan) ?? []))
  }
}
