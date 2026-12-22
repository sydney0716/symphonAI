import { z } from 'zod'
import { registerSharedSettings } from './shared-settings.js'
import { registerMobile } from './mobile/index.js'
import { registerComputerSessions } from './computer-sessions.js'
import { keepAwake } from './awake.js'
import { createBusy } from './busy.js'
import { roadmapHandler } from './roadmap.js'
import { memoryHandler, memorySyncHandler } from './memory.js'
import { decisionHandler, pendingFor } from './decide.js'
import { workDiff } from './diff.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-subagent'
import { directChildren } from './children.js'
import { WorkStore, validateSessionId } from './store.js'
import { createStops } from './stops.js'
import { createPhaseRuns } from './phase-work.js'
import { createQueue } from './queue.js'
import { createPlanService } from './plans.js'
import { roleService, type Config } from './settings.js'
import { AGY_PROVIDER, CODEX_PROVIDER, createCliAdapter } from './cli-agent.js'
import { registerProviderBilling } from './provider-billing.js'
import { conversationUsage } from './usage.js'
import { registerUsageOverview } from './usage-overview.js'
export { Config } from './settings.js'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { WORK_ROUTE, type WorkResponse } from './work.js'

export const name = 'symphonai-board'
export const inject = ['agents', 'agentPresets', 'subagents', 'llm', 'tools', 'sessionQuery', 'sessionPersistence']
export interface BoardService {
  busy: ReturnType<typeof createBusy>
  stops: ReturnType<typeof createStops>
  phaseRuns: ReturnType<typeof createPhaseRuns>
  queue: ReturnType<typeof createQueue>
  plans: ReturnType<typeof createPlanService>
  roles: ReturnType<typeof roleService>
  store: WorkStore
  root(agent: Agent): { id: string; leader: boolean }
  assertOwner(rootId: string, owner: string, signal: AbortSignal): Promise<void>
}
declare module '@deepseek-ai/cordis' {
  interface Context { symphonaiBoard: BoardService }
  interface Events {
    'symphonai/board-changed'(session: string): void
    'symphonai/work-settled'(session: string): void
  }
}

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}

function boardResource(
  reject: (request: Request) => number | undefined,
  denied: string | ((status: number) => string),
  read: (request: Request, session: Agent['id']) => Promise<Response>,
  options: { getOnly?: boolean; invalidSession?: () => Response } = {},
) {
  return async (request: Request) => {
    const status = reject(request)
    if (status !== undefined) return new Response(typeof denied === 'string' ? denied : denied(status), { status })
    if (options.getOnly && request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
    const id = options.invalidSession ? new URL(request.url).searchParams.get('session') ?? '' : ''
    if (options.invalidSession) {
      try { validateSessionId(id) } catch { return options.invalidSession() }
    }
    return read(request, id as Agent['id'])
  }
}

const invalidSession = () => new Response('Invalid conversation id.', { status: 400 })
const unavailableDiff = () => Response.json({ message: 'The saved Git changes are unavailable.' }, { status: 400 })
const slotModelUpdateSchema = z.object({
  slot: z.number().int().min(1).max(3),
  model: z.union([z.literal(''), z.object({ provider: z.string().min(1), model: z.string().min(1) })]),
})

export function apply(ctx: Context, config: Config): void {
  registerComputerSessions(ctx)
  let phaseRuns: ReturnType<typeof createPhaseRuns> | undefined
  let queue: ReturnType<typeof createQueue> | undefined
  const store = new WorkStore(root => {
    ctx.emit('symphonai/board-changed', root)
    queue?.schedule(root)
    phaseRuns?.schedule(root)
    void busy.changed(root).catch(() => ctx.logger('symphonai-board').warn('Could not update phase activity.'))
  }, message => ctx.logger('symphonai-board').warn(message))
  const busy = createBusy(ctx, store)
  const stops = createStops(ctx, store)
  phaseRuns = createPhaseRuns(ctx, store)
  queue = createQueue(ctx, store)
  const roleSettings = roleService(ctx, config, store)
  ctx.effect(() => ctx.llm.registerAdapter([CODEX_PROVIDER, AGY_PROVIDER], createCliAdapter(ctx)))
  ctx.provide('symphonaiBoard', {
    busy,
    stops,
    phaseRuns,
    queue,
    plans: createPlanService(store),
    roles: roleSettings,
    store,
    root(agent) {
      const preset = ctx.agentPresets.composedPreset(agent.ctx)
      if (preset === 'leader') return { id: validateSessionId(agent.id), leader: true }
      if (preset !== 'implementer' || agent.session.header.origin !== 'subagent' || agent.session.header.parentSession === undefined) {
        throw new Error('Work tools are available only to the Leader and its work agents.')
      }
      // Published immutable child metadata names the direct parent. Only a
      // Leader starts our work agents; work agents cannot start children.
      return { id: validateSessionId(agent.session.header.parentSession), leader: false }
    },
    async assertOwner(rootId, owner, signal) {
      validateSessionId(owner)
      if (owner === rootId) return
      const children = await directChildren(ctx,rootId,signal)
      if (!children.some(child => 'mode' in child && child.mode === 'continuable' && child.id === owner)) {
        throw new Error(`Unknown owner ${owner}; choose the Leader or one of its continuable agents.`)
      }
    },
  })
  registerSharedSettings(ctx)
  registerMobile(ctx, () => config.prices.get().overrides)
  ctx.inject(['webServer', 'connection', 'credentials', 'settings'], scope => {
    registerProviderBilling(scope, () => config.prices.get().overrides)
  })
  ctx.inject(['webServer', 'connection'], scope => {
    if (process.platform === 'linux' && process.env.SYMPHONAI_UBUNTU_SERVER === '1') {
      const awake = keepAwake(dshHomePath('symphonai', 'keep-awake.json'), message => ctx.logger('symphonai-board').warn(message))
      const unsubscribe = busy.subscribe(value => { void awake.setBusy(value) })
      scope.effect(() => () => { unsubscribe(); awake.dispose() })
      scope.effect(() => scope.webServer.register({
        kind: 'exact', path: '/symphonai/keep-awake',
        async handler(request, response) {
          const rejected = scope.connection.requestRejection(request)
          if (rejected !== undefined) { response.writeHead(rejected).end(); return }
          await awake.request(request, response)
        },
      }))
    }
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: '/symphonai/memory-sync', handler: memorySyncHandler(request => scope.connection.requestRejection(request)) }))
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: '/symphonai/memory', handler: memoryHandler(ctx, request => scope.connection.requestRejection(request)) }))
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: '/symphonai/roadmap', handler: roadmapHandler(ctx, request => scope.connection.requestRejection(request)) }))
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: '/symphonai/decide', handler: decisionHandler(ctx, request => scope.connection.requestRejection(request)) }))
    const reject = (request: Request) => scope.connection.requestRejection(request)
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/models',
      resource: boardResource(reject, 'unauthorized', async request => {
        try {
          const planUsage = new URL(request.url).searchParams.get('usage') === '1'
          return json(await roleSettings.catalog({ planUsage, signal: request.signal }))
        }
        catch { return new Response('Models unavailable.', { status: 503 }) }
      }),
    }))
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/slot-model',
      async handler(request, response) {
        const rejection = scope.connection.requestRejection(request)
        if (rejection !== undefined) {
          response.writeHead(rejection).end('Access refused.')
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { Allow: 'POST' }).end()
          return
        }
        const id = new URL(request.url ?? '/', 'http://localhost').searchParams.get('session') ?? ''
        try { validateSessionId(id) } catch {
          response.writeHead(400).end('Invalid conversation id.')
          return
        }
        const limit = 4096
        if (Number(request.headers['content-length']) > limit) {
          request.resume()
          response.writeHead(400).end('Invalid slot model request.')
          return
        }
        let body: unknown
        try {
          const chunks: Buffer[] = []
          let bytes = 0
          for await (const chunk of request.iterator({ destroyOnReturn: false })) {
            const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            bytes += data.length
            if (bytes > limit) {
              request.resume()
              response.writeHead(400).end('Invalid slot model request.')
              return
            }
            chunks.push(data)
          }
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          response.writeHead(400).end('Invalid slot model request.')
          return
        }
        const parsed = slotModelUpdateSchema.safeParse(body)
        if (!parsed.success) {
          response.writeHead(400).end('Invalid slot model request.')
          return
        }
        if (parsed.data.slot > roleSettings.settings().implementer.limit) {
          response.writeHead(400).end('Slot is above the current limit.')
          return
        }
        try {
          const slot_models = await roleSettings.setSlotModel(id, parsed.data.slot, parsed.data.model)
          response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          response.end(JSON.stringify({ slot_models }))
        } catch {
          if (!response.headersSent) response.writeHead(500).end('Could not save the slot model.')
        }
      },
    }))
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/diff',
      resource: boardResource(reject, 'Access refused.', async (request, id) => {
        const item = new URL(request.url).searchParams.get('item') ?? ''
        try {
          const snapshot = await store.read(id)
          const owner = snapshot.agents.find(agent => agent.entries.some(entry => entry.id === item || entry.spec_id === item))
          const entry = owner?.entries.find(entry => entry.id === item || entry.spec_id === item)
          let directory: string | undefined
          if (entry && !entry.commit) {
            const session = await ctx.sessionQuery.readSession(owner!.id as Agent['id']).catch(() => ctx.sessionQuery.readSession(id))
            directory = session.session.cwd
          }
          return json(await workDiff(snapshot, item, directory))
        } catch {
          return unavailableDiff()
        }
      }, { invalidSession: unavailableDiff }),
    }))
    registerUsageOverview(scope, () => config.prices.get().overrides)
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/usage',
      resource: boardResource(reject, 'Access refused.', async (_request, id) => {
        try {
          return json(await conversationUsage(ctx, id, await store.read(id), config.prices.get().overrides))
        } catch { return new Response('Usage is unavailable.', { status: 503 }) }
      }, { getOnly: true, invalidSession }),
    }))
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: WORK_ROUTE,
      resource: boardResource(reject, status => status === 401 ? 'unauthorized' : 'forbidden', async (_request, id) => {
        try {
          const leader = ctx.agents.get(id)
          if (leader && ctx.agentPresets.composedPreset(leader.ctx) === 'leader') phaseRuns?.recovery.schedule(leader)
          const roles = roleSettings.settings()
          const snapshot = await store.read(id)
          const slot_models = await roleSettings.slotModels(id, snapshot)
          return json({ ...snapshot, pending: pendingFor(id),
            limits: { implementer: roles.implementer.limit }, slot_models } satisfies WorkResponse)
        } catch {
          return json({ version: 1, agents: [], error: 'Specs and reports could not be loaded.' }, 503)
        }
      }, { invalidSession }),
    }))
  })
}
