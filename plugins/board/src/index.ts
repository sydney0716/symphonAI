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
import { createLoops } from './loops.js'
import { createQueue } from './queue.js'
import { createPlanService } from './plans.js'
import { createReviewCoordinator } from './reviews.js'
import { roleService, type Config } from './settings.js'
import { billingHandler, createBilling } from './billing.js'
import { conversationUsage } from './usage.js'
export { Config } from './settings.js'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { WORK_ROUTE } from './work.js'

export const name = 'symphonai-board'
export const inject = ['agents', 'agentPresets', 'subagents', 'llm', 'tools', 'sessionQuery']
export interface BoardService {
  busy: ReturnType<typeof createBusy>
  stops: ReturnType<typeof createStops>
  loops: ReturnType<typeof createLoops>
  queue: ReturnType<typeof createQueue>
  plans: ReturnType<typeof createPlanService>
  reviews: ReturnType<typeof createReviewCoordinator>
  roles: ReturnType<typeof roleService>
  store: WorkStore
  root(agent: Agent): { id: string; leader: boolean }
  assertOwner(rootId: string, owner: string, signal: AbortSignal): Promise<void>
}
declare module '@deepseek-ai/cordis' {
  interface Context { symphonaiBoard: BoardService }
  interface Events { 'symphonai/board-changed'(session: string): void }
}

export function apply(ctx: Context, config: Config): void {
  registerComputerSessions(ctx)
  let loops: ReturnType<typeof createLoops> | undefined
  let queue: ReturnType<typeof createQueue> | undefined
  let reviews: ReturnType<typeof createReviewCoordinator> | undefined
  const store = new WorkStore(root => {
    ctx.emit('symphonai/board-changed', root)
    reviews?.schedule(root)
    queue?.schedule(root)
    loops?.schedule(root)
    void busy.changed(root).catch(() => ctx.logger('symphonai-board').warn('Could not update loop activity.'))
  })
  const busy = createBusy(ctx, store)
  const stops = createStops(ctx, store)
  loops = createLoops(ctx, store)
  queue = createQueue(ctx, store)
  reviews = createReviewCoordinator(ctx, store)
  const roleSettings = roleService(ctx, config)
  ctx.provide('symphonaiBoard', {
    busy,
    stops,
    loops,
    queue,
    plans: createPlanService(ctx, store),
    reviews,
    roles: roleSettings,
    store,
    root(agent) {
      const preset = ctx.agentPresets.composedPreset(agent.ctx)
      if (preset === 'leader') return { id: validateSessionId(agent.id), leader: true }
      if ((preset !== 'implementer' && preset !== 'explorer' && preset !== 'reviewer') || agent.session.header.origin !== 'subagent' || agent.session.header.parentSession === undefined) {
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
  registerMobile(ctx)
  ctx.inject(['webServer', 'connection', 'credentials', 'settings'], scope => {
    const billing = createBilling(scope, () => ({
      apiKeyId: config.billing.get().apiKeyId,
      overrides: config.prices.get().overrides,
    }))
    const reject = (request: import('node:http').IncomingMessage) => scope.connection.requestRejection(request)
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: '/symphonai/billing', handler: billingHandler(billing, reject) }))
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: '/symphonai/billing/credential', handler: billingHandler(billing, reject, true) }))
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
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/models',
      resource: async request => {
        const rejection = scope.connection.requestRejection(request)
        if (rejection !== undefined) return new Response('unauthorized', { status: rejection })
        try { return Response.json(await roleSettings.catalog(), { headers: { 'Cache-Control': 'no-store' } }) }
        catch { return new Response('Models unavailable.', { status: 503 }) }
      },
    }))
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/diff',
      resource: async request => {
        const rejection = scope.connection.requestRejection(request)
        if (rejection !== undefined) return new Response('Access refused.', { status: rejection })
        const params = new URL(request.url).searchParams
        try {
          const id = validateSessionId(params.get('session') ?? '') as Agent['id']
          const item = params.get('item') ?? ''
          const snapshot = await store.read(id)
          const owner = snapshot.agents.find(agent => agent.entries.some(entry => entry.id === item || entry.spec_id === item))
          const entry = owner?.entries.find(entry => entry.id === item || entry.spec_id === item)
          let directory: string | undefined
          if (entry && !entry.commit) {
            const session = await ctx.sessionQuery.readSession(owner!.id as Agent['id']).catch(() => ctx.sessionQuery.readSession(id))
            directory = session.session.cwd
          }
          return Response.json(await workDiff(snapshot, item, directory), { headers: { 'Cache-Control': 'no-store' } })
        } catch {
          return Response.json({ message: 'The saved Git changes are unavailable.' }, { status: 400 })
        }
      },
    }))
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/usage',
      resource: async request => {
        const rejection = scope.connection.requestRejection(request)
        if (rejection !== undefined) return new Response('Access refused.', { status: rejection })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
        const id = new URL(request.url).searchParams.get('session') ?? ''
        try { validateSessionId(id) } catch { return new Response('Invalid conversation id.', { status: 400 }) }
        try {
          return Response.json(await conversationUsage(ctx, id as Agent['id'], await store.read(id), config.prices.get().overrides), { headers: { 'Cache-Control': 'no-store' } })
        } catch { return new Response('Usage is unavailable.', { status: 503 }) }
      },
    }))
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: WORK_ROUTE,
      resource: async request => {
        const rejection = scope.connection.requestRejection(request)
        if (rejection !== undefined) return new Response(rejection === 401 ? 'unauthorized' : 'forbidden', { status: rejection })
        const id = new URL(request.url).searchParams.get('session') ?? ''
        try { validateSessionId(id) } catch { return new Response('Invalid conversation id.', { status: 400 }) }
        try {
          const leader=ctx.agents.get(id as Agent['id']);if(leader&&ctx.agentPresets.composedPreset(leader.ctx)==='leader')loops?.recovery.schedule(leader)
          return Response.json({ ...await store.read(id), pending: pendingFor(id) }, { headers: { 'Cache-Control': 'no-store' } })
        } catch {
          return Response.json({ version: 1, agents: [], error: 'Specs and reports could not be loaded.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
        }
      },
    }))
  })
}
