import { readdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkStore } from './store.js'

export function createBusy(ctx: Context, store: WorkStore) {
  const activeLoops = new Set<string>()
  const listeners = new Set<(busy: boolean) => void>()
  let current = false
  let disposed = false
  const refresh = () => {
    if (disposed) return
    const next = activeLoops.size > 0 || ctx.agents.list().some(agent => agent.status === 'running')
    if (next === current) return
    current = next
    for (const listener of listeners) listener(next)
  }
  const changed = async (id: string) => {
    const { loops } = await store.read(id)
    if (loops?.some(loop => loop.state === 'running' || loop.state === 'checking')) activeLoops.add(id)
    else activeLoops.delete(id)
    refresh()
  }
  const initial = (async () => {
    refresh()
    const entries = await readdir(store.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const name of entries) {
      if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}\.json$/.test(name)) await changed(name.slice(0, -5))
    }
  })().catch(() => { ctx.logger('symphonai-board').warn('Could not read persisted loop activity.') })
  for (const event of ['agent/status', 'agent/created', 'agent/disposed'] as const) {
    ctx.on(event, () => { queueMicrotask(refresh) }, { global: true })
  }
  ctx.effect(() => () => { disposed = true; listeners.clear() })
  return {
    changed,
    async get() { await initial; return current },
    subscribe(listener: (busy: boolean) => void) {
      listeners.add(listener)
      listener(current)
      return () => { listeners.delete(listener) }
    },
  }
}
