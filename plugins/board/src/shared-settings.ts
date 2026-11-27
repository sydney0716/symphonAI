import { isDeepStrictEqual } from 'node:util'
import { isIP } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import type { SettingsPathOp } from '@deepseek-ai/dsh-settings'

type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
const pick = (value: unknown, fields: readonly string[]) => Object.fromEntries(
  fields.filter(key => Object.hasOwn(object(value), key)).map(key => [key, object(value)[key]]))
const policies = {
  'symphonai-board': ['roles', 'prices'],
  'agent-default-model': ['provider', 'model', 'reasoningEffort'],
  'llm-deepseek': ['baseURL', 'thinking', 'reasoningEffort', 'maxTokens', 'defaultContextWindow', 'models'],
  'llm-pi-ai': ['providers'],
} as const
const routeFields = ['api', 'apiKeyEnv', 'baseURL', 'displayName', 'models', 'modelOverrides', 'defaultContextWindow',
  'defaultMaxTokens', 'defaultInput', 'reasoning', 'thinkingBudgets', 'compat'] as const
const routeId = /^[a-z0-9][a-z0-9_-]{0,199}$/iu

function publicEndpoint(value: unknown): boolean {
  if (value === undefined) return true
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search && !url.hash
      && !isIP(url.hostname) && !url.hostname.startsWith('[') && url.hostname.includes('.')
      && !/\.(?:local|localhost|internal|test|lan|home|arpa)\.?$/iu.test(url.hostname)
      && !/^https:\/\/[^/]+:\d+/iu.test(value)
  } catch { return false }
}

function project(ns: keyof typeof policies, value: unknown): RecordValue {
  const selected = pick(value, policies[ns])
  if (ns === 'llm-deepseek' && !publicEndpoint(selected.baseURL)) delete selected.baseURL
  if (ns === 'llm-pi-ai') selected.providers = Object.fromEntries(
    Object.entries(object(selected.providers)).filter(([id, route]) => routeId.test(id) && publicEndpoint(object(route).baseURL))
      .map(([id, route]) => [id, pick(route, routeFields)]))
  return selected
}

function operations(ns: keyof typeof policies, from: RecordValue, to: RecordValue): SettingsPathOp[] {
  const change = (path: string[], current: unknown, next: unknown): SettingsPathOp[] =>
    isDeepStrictEqual(current, next) ? [] : next === undefined ? [{ op: 'unset', path }] : [{ op: 'set', path, value: next }]
  if (ns !== 'llm-pi-ai') return policies[ns].flatMap(key =>
    key === 'baseURL' && (to[key] === undefined || !publicEndpoint(from[key]) || !publicEndpoint(to[key])) ? [] : change([key], from[key], to[key]))
  const left = object(from.providers), right = object(to.providers)
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(id => routeId.test(id)).flatMap(id => {
    const old = object(left[id]), next = object(right[id])
    if (!publicEndpoint(old.baseURL) || !publicEndpoint(next.baseURL)) return []
    if (right[id] === undefined && Object.keys(old).every(field => (routeFields as readonly string[]).includes(field))) {
      return change(['providers', id], left[id], undefined)
    }
    return routeFields.flatMap(field => change(['providers', id, field], old[field], next[field]))
  })
}

export function registerSharedSettings(ctx: Context) {
  ctx.inject(['settings', 'webServer', 'connection'], scope => {
    let queue = Promise.resolve()
    const describe = () => new Map(scope.settings.describe({ redactSecrets: true }).map(view => [String(view.ns), view]))
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/shared-settings',
      async handler(request, response) {
        const send = (value: unknown, status = 200) => {
          response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          response.end(JSON.stringify(value))
        }
        const denied = scope.connection.requestRejection(request)
        if (denied !== undefined) return send({ error: 'Access refused.' }, denied)
        const mode = new URL(request.url ?? '/', 'http://localhost').searchParams.get('mode')
        const names = Object.keys(policies) as (keyof typeof policies)[]
        if (request.method === 'GET') {
          const view = describe()
          if (mode === 'migration') {
            return send({ 'symphonai-board': pick(view.get('symphonai-board')?.user, ['roles', 'prices']) })
          }
          return send(Object.fromEntries(names.flatMap(ns => view.has(ns) ? [[ns, project(ns, view.get(ns)?.value)]] : [])))
        }
        if (request.method !== 'POST') return send({ error: 'Method not allowed.' }, 405)
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
          return send({ error: 'Use application/json.' }, 415)
        }
        let input: RecordValue
        try {
          const parts: Buffer[] = []
          let size = 0
          for await (const part of request.iterator({ destroyOnReturn: false })) {
            const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
            size += chunk.byteLength
            if (size > 1024 * 1024) { request.resume(); return send({ error: 'Shared settings are too large.' }, 413) }
            parts.push(chunk)
          }
          input = object(JSON.parse(Buffer.concat(parts).toString('utf8')))
          if (!Object.keys(input).some(key => Object.hasOwn(policies, key))) return send({ error: 'No shared settings were supplied.' }, 400)
        } catch { return send({ error: 'Shared settings are invalid.' }, 400) }
        const apply = async () => {
          const before = describe()
          const completed: { ns: keyof typeof policies; revision: number; undo: SettingsPathOp[] }[] = []
          let active = ''
          const kept: string[] = []
          try {
            for (const ns of names) {
              if (!Object.hasOwn(input, ns)) continue
              active = ns
              const current = before.get(ns)
              if (!current) throw new Error('Settings namespace is unavailable.')
              const old = object(current.value)
              let next = project(ns, input[ns])
              if (mode === 'fill' || mode === 'roles') {
                if (ns !== 'symphonai-board') continue
                next = { ...project(ns, old) }
                const user = object(current.user)
                for (const field of mode === 'roles' ? ['roles'] : ['roles', 'prices']) {
                  const proposed = object(input[ns])[field]
                  if (proposed === undefined) continue
                  const existing = user[field]
                  if (mode === 'fill' && (Array.isArray(existing) ? existing.length : Object.keys(object(existing)).length)) {
                    if (!isDeepStrictEqual(existing, proposed)) kept.push(field)
                  } else next[field] = proposed
                }
              }
              const ops = operations(ns, old, next)
              if (!ops.length) continue
              await scope.settings.mutate(ns, ops, current.revision)
              const changed = describe().get(ns)
              if (!changed) throw new Error('Settings namespace became unavailable.')
              const undo = ops.map(({ path }): SettingsPathOp => {
                const previous = path.reduce<unknown>((value, part) => object(value)[part], current.user)
                return previous === undefined ? { op: 'unset', path } : { op: 'set', path, value: previous }
              })
              completed.push({ ns, revision: changed.revision, undo })
            }
            return { ok: true as const, kept }
          } catch (error) {
            let rollbackFailed = false
            for (const { ns, revision, undo } of completed.reverse()) {
              try { await scope.settings.mutate(ns, undo, revision) } catch { rollbackFailed = true }
            }
            const message = error instanceof Error ? error.message : 'Harness rejected the update.'
            return { error: `${active} · ${message}${rollbackFailed ? ' · Could not restore a previous change.' : ''}` }
          }
        }
        const result = queue.then(apply)
        queue = result.then(() => {}, () => {})
        const outcome = await result
        send(outcome, 'error' in outcome ? 409 : 200)
      },
    }))
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/configuration-document',
      async handler(request, response) {
        const denied = scope.connection.requestRejection(request)
        if (denied !== undefined) { response.writeHead(denied).end(); return }
        if (request.method !== 'POST' || process.platform !== 'darwin') { response.writeHead(405).end(); return }
        const path = await scope.settings.prepareDocument()
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        response.end(JSON.stringify({ path }))
      },
    }))
  })
}
