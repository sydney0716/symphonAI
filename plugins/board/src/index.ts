import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-subagent'
import { WorkStore, validateSessionId } from './store.js'
import { WORK_ROUTE } from './work.js'

export const name = 'symphonai-board'
export const inject = ['agents', 'agentPresets', 'subagents']
export interface BoardService {
  store: WorkStore
  root(agent: Agent): { id: string; leader: boolean }
  assertOwner(rootId: string, owner: string, signal: AbortSignal): Promise<void>
}
declare module '@deepseek-ai/cordis' { interface Context { symphonaiBoard: BoardService } }

export function apply(ctx: Context): void {
  const store = new WorkStore()
  ctx.provide('symphonaiBoard', {
    store,
    root(agent) {
      const preset = ctx.agentPresets.composedPreset(agent.ctx)
      if (preset === 'leader') return { id: validateSessionId(agent.id), leader: true }
      if (preset !== 'implementer' || agent.session.header.origin !== 'subagent' || agent.session.header.parentSession === undefined) {
        throw new Error('Work tools are available only to the Leader and its implementers.')
      }
      // Published immutable child metadata names the direct parent. Only a
      // Leader starts our implementers; implementers cannot start children.
      return { id: validateSessionId(agent.session.header.parentSession), leader: false }
    },
    async assertOwner(rootId, owner, signal) {
      validateSessionId(owner)
      if (owner === rootId) return
      const children = await ctx.subagents.listChildren(rootId as Agent['id'], signal)
      if (!children.some(child => 'mode' in child && child.mode === 'continuable' && child.id === owner)) {
        throw new Error(`Unknown owner ${owner}; choose the Leader or one of its continuable agents.`)
      }
    },
  })
  ctx.inject(['webServer', 'connection'], scope => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: WORK_ROUTE,
      resource: async request => {
        const rejection = scope.connection.requestRejection(request)
        if (rejection !== undefined) return new Response(rejection === 401 ? 'unauthorized' : 'forbidden', { status: rejection })
        const id = new URL(request.url).searchParams.get('session') ?? ''
        try { validateSessionId(id) } catch { return new Response('Invalid conversation id.', { status: 400 }) }
        try {
          return Response.json(await store.read(id), { headers: { 'Cache-Control': 'no-store' } })
        } catch {
          return Response.json({ version: 1, agents: [], error: 'Specs and reports could not be loaded.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
        }
      },
    }))
  })
}
