import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { fileSchema, type BoardSnapshot, type WorkAgent } from './work.js'

export function validateSessionId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id)) throw new Error('Invalid conversation id.')
  return id
}
const codeOf = (error: unknown): unknown => typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {}
const rows = (value: unknown) => Array.isArray(value) ? value.map(record) : []
const oldPhase = (value: Record<string, unknown>) => {
  const goal = record(value.goal).id
  const phase = record(value.phase)
  return (typeof goal === 'string' && /^G[1-9]\d*$/u.test(goal)) ||
    (phase.key === undefined && typeof phase.id === 'number')
}

export class UnsupportedWorkFormat extends Error {}

export function parseSavedWork(value: unknown): BoardSnapshot {
  const saved = record(value)
  const agents = rows(saved.agents)
  const queue = rows(saved.queue)
  const entries = [...agents.flatMap(agent => rows(agent.entries)), ...queue.map(item => record(item.entry))]
  if (Array.isArray(saved.loops) || Array.isArray(record(saved.stop).loops) ||
      [saved, ...entries, ...rows(saved.phaseRuns), ...Object.values(record(saved.phases)).map(record)].some(oldPhase) ||
      entries.some(entry => entry.loop_id !== undefined)) {
    throw new UnsupportedWorkFormat('obsolete phase or branch records')
  }
  if ([...agents, ...queue].some(item => typeof item.role === 'string' && !['leader', 'implementer', 'reviewer'].includes(item.role)) ||
      entries.some(entry => entry.question !== undefined || entry.answer !== undefined || entry.question_id !== undefined || entry.follow_up !== undefined)) {
    throw new UnsupportedWorkFormat('obsolete work roles or entry types')
  }
  for (const entry of entries) {
    const spec = record(entry.spec)
    const report = record(entry.report)
    const plan = record(entry.plan)
    if (spec.scope !== undefined || typeof spec.acceptance_criteria === 'string' ||
        report.validation !== undefined || (entry.report !== undefined &&
          Array.isArray(report.criteria) && (!Array.isArray(report.checks) || rows(report.checks).some(check => check.evidence !== undefined)))) {
      throw new UnsupportedWorkFormat('obsolete spec or report format')
    }
    if (plan.outcome !== undefined || plan.shared !== undefined || rows(plan.drafts).some(draft => draft.after !== undefined || draft.agent_id !== undefined)) {
      throw new UnsupportedWorkFormat('obsolete plan format')
    }
  }
  return fileSchema.parse(value)
}

/** Files are authoritative; tails only serialize currently active operations. */
export class WorkStore {
  readonly directory: string
  private readonly tails = new Map<string, Promise<void>>()
  constructor(private readonly changed?: (id: string) => void, private readonly warn?: (reason: string) => void) {
    this.directory = dshHomePath('symphonai', 'work')
  }

  private async serialized<T>(id: string, operation: () => Promise<T>): Promise<T> {
    validateSessionId(id)
    const prior = this.tails.get(id) ?? Promise.resolve()
    const run = prior.then(operation, operation)
    const tail = run.then(() => undefined, () => undefined)
    this.tails.set(id, tail)
    try { return await run } finally { if (this.tails.get(id) === tail) this.tails.delete(id) }
  }

  private async load(id: string): Promise<BoardSnapshot> {
    const path = join(this.directory, `${id}.json`)
    let text: string
    try { text = await readFile(path, 'utf8') } catch (error) {
      if (codeOf(error) === 'ENOENT') {
        let damaged = false
        try { damaged = (await readdir(this.directory)).some(name => name.startsWith(`${id}.damaged-`)) } catch (listingError) {
          if (codeOf(listingError) !== 'ENOENT') throw listingError
        }
        return { version: 1, agents: [], ...(damaged ? { error: 'Specs and reports could not be loaded. The damaged file was kept; new entries will start a new file.' } : {}) }
      }
      return this.quarantine(id)
    }
    try {
      return parseSavedWork(JSON.parse(text))
    } catch (error) {
      if (!(error instanceof UnsupportedWorkFormat)) return this.quarantine(id)
      await rename(path, join(this.directory, `${id}.unsupported-${randomUUID()}.json`))
      this.warn?.(`Work for ${id} was archived: ${error.message}.`)
      return { version: 1, agents: [] }
    }
  }

  private async quarantine(id: string): Promise<BoardSnapshot> {
    // If preservation fails, refuse mutation instead of overwriting the file.
    await rename(join(this.directory, `${id}.json`), join(this.directory, `${id}.damaged-${randomUUID()}.json`))
    return { version: 1, agents: [], error: 'Specs and reports could not be loaded. The damaged file was kept; new entries will start a new file.' }
  }

  read(id: string): Promise<BoardSnapshot> { return this.serialized(id, () => this.load(id)) }

  mutate<T>(id: string, change: (agents: readonly WorkAgent[]) => { agents: WorkAgent[]; result: T } | Promise<{ agents: WorkAgent[]; result: T }>): Promise<T> {
    return this.transact(id, async current => {
      const { agents, result } = await change(current.agents)
      return { data: { ...current, agents }, result }
    })
  }

  transact<T>(id: string, change: (current: BoardSnapshot) => { data: BoardSnapshot; result: T } | Promise<{ data: BoardSnapshot; result: T }>): Promise<T> {
    return this.serialized(id, async () => {
      const previous = await this.load(id)
      const existing = new Map([...previous.agents.flatMap(agent => agent.entries), ...(previous.queue ?? []).map(item => item.entry)].map(entry => [entry.id, entry.created_at]))
      const { data: raw, result } = await change(previous)
      const now = Date.now()
      const dateEntry = (entry: WorkAgent['entries'][number]) => ({ ...entry, created_at: entry.created_at ?? (existing.has(entry.id) ? existing.get(entry.id) : now) })
      const data = fileSchema.parse({
        ...raw,
        agents: raw.agents.map(agent => ({ ...agent, entries: agent.entries.map(dateEntry) })),
        queue: raw.queue?.map(item => ({ ...item, entry: dateEntry(item.entry) })),
      })
      const { phaseRuns, ...rest } = data
      const phases = phaseRuns && Object.fromEntries(phaseRuns.map(run => [run.phase?.key ?? run.id, run]))
      const serialized = JSON.stringify({ ...rest, phases })
      if (Buffer.byteLength(serialized) > 16 * 1024 * 1024) throw new Error('Work history exceeds 16 MiB.')
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const temporary = join(this.directory, `${id}.tmp-${randomUUID()}`)
      try {
        await writeFile(temporary, serialized + '\n', { flag: 'wx', mode: 0o600, flush: true })
        await rename(temporary, join(this.directory, `${id}.json`))
      } finally { await rm(temporary, { force: true }) }
      this.changed?.(id)
      return result
    })
  }
}
