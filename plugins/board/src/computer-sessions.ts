import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComputerCatalog, ConversationRow } from '../../../apps/shell/src/computer-contract.js'
import { pendingFor } from './decide.js'

type Registry = {
  archivedSessionIds: readonly SessionId[]
  list(): { id: string; title: string; sessionIds: readonly SessionId[] }[]
}

export function registerComputerSessions(ctx: Context) {
  ctx.inject(['webServer', 'connection', 'sessionController', 'workspaceRegistry'], scope => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: '/symphonai/sessions',
      resource: async request => {
        const rejection = scope.connection.requestRejection(request)
        if (rejection !== undefined) return new Response(null, { status: rejection })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
        try {
          const registry = scope.get('workspaceRegistry') as Registry
          const archived = new Set(registry.archivedSessionIds)
          const all = await scope.sessionController.list({}, request.signal)
          const rows = await Promise.all(all.items.filter(item => !archived.has(item.sessionId)).map(async item => {
            const title = item.projections?.values.title
            const state = item.agentAvailable
              ? await scope.sessionController.state({ sessionId: item.sessionId }, request.signal).catch(() => undefined)
              : undefined
            return [item.sessionId, {
              id: item.sessionId,
              title: item.blank ? 'New conversation' : typeof title === 'string' ? title : (item.cwd && basename(item.cwd)) || item.sessionId,
              running: state?.running ?? item.running, waiting: !!state?.pendingInput.length || !!pendingFor(item.sessionId).length,
              updatedAt: item.updatedAt,
            } satisfies ConversationRow] as const
          }))
          const byId = new Map(rows)
          const grouped = new Set<SessionId>()
          const workspaces = registry.list().map(workspace => ({
            id: workspace.id, title: workspace.title,
            conversations: workspace.sessionIds.flatMap(id => {
              grouped.add(id)
              const row = byId.get(id)
              return row ? [row] : []
            }),
          }))
          const data: ComputerCatalog = { workspaces, ungrouped: rows.filter(([id]) => !grouped.has(id)).map(([, row]) => row) }
          return Response.json(data, { headers: { 'Cache-Control': 'no-store' } })
        } catch {
          return new Response('Conversation list unavailable.', { status: 503 })
        }
      },
    }))
  })
}
