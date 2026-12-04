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

/** Files are authoritative; tails only serialize currently active operations. */
export class WorkStore {
  readonly directory: string
  private readonly tails = new Map<string, Promise<void>>()
  constructor(private readonly changed?: (id: string) => void) { this.directory = dshHomePath('symphonai', 'work') }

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
      const value = fileSchema.parse(JSON.parse(text))
      return value
    } catch { return this.quarantine(id) }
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
