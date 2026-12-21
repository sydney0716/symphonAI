import { Worker } from 'node:worker_threads'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { modelSteps, routeFor, type PriceOverride } from './usage.js'
import type { UsageOverview } from '../../../apps/shell/src/computer-contract.js'
import type { UsageCall, UsageScan } from './usage-scan.js'

const planProviders = new Set(['claude-cli', 'codex-cli', 'agy-cli', 'gemini-cli', 'antigravity-cli'])

export function registerUsageOverview(ctx: Context, overrides: () => readonly PriceOverride[]) {
  const logger = ctx.logger('symphonai-board')
  const cache = dshHomePath('symphonai', 'usage-overview.json')
  let queue = Promise.resolve()
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/usage-overview',
    async resource(request) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) return new Response(null, { status: rejection })
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
      const params = new URL(request.url).searchParams
      const days = params.get('days')
      const zone = params.get('zone')
      if (!zone || /^[+-]/.test(zone) || !days || !['7', '30', '90'].includes(days)) return new Response(null, { status: 400 })
      let today: number
      try {
        const date = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short' }).format(Date.now())
        today = Date.parse(date)
      } catch {
        return new Response(null, { status: 400 })
      }
      const dates = Array.from({ length: Number(days) }, (_, i) =>
        new Date(today - (Number(days) - i - 1) * 86400000).toISOString().slice(0, 10))
      const result = queue.then(async () => {
        const sessions = await ctx.sessionQuery.listSessions()
        const stored = new Map((await ctx.sessionPersistence.list()).map(({ header, location }) => [header.id, location]))
        const read = async (id: SessionId) => {
          const calls: UsageCall[] = []
          const log = await ctx.sessionQuery.readSession(id)
          for (const event of modelSteps(log)) {
            const { provider, model } = routeFor(event)
            const usage = event.data.usage
            if (!usage || planProviders.has(provider)) continue
            const { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage
            calls.push({ time: event.time, source: provider, provider, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
          }
          return calls
        }
        const api: UsageCall[] = []
        const storedApi: UsageScan['storedApi'] = []
        for (const { header, live } of sessions) {
          const location = stored.get(header.id)
          if (!live && location?.kind === 'jsonl') storedApi.push({ id: header.id, path: location.path })
          else {
            try {
              for (const call of await read(header.id)) api.push(call)
            } catch {
              logger.warn('Skipped unreadable SymphonAI usage log.')
            }
          }
        }
        return new Promise<UsageOverview>((resolve, reject) => {
          const worker = new Worker(new URL('./usage-scan.js', import.meta.url), {
            workerData: { days: dates, zone, cache, api, storedApi, overrides: overrides() } satisfies UsageScan,
          })
          worker.on('message', (message: string | UsageOverview | { session: SessionId }) => {
            if (typeof message === 'string') logger.warn(message)
            else if ('session' in message) {
              void read(message.session).catch(() => null).then(calls => worker.postMessage(calls)).catch(reject)
            } else resolve(message)
          })
          worker.once('error', reject)
          worker.once('exit', () => reject(new Error('Usage worker exited.')))
        })
      })
      queue = result.then(() => {}, () => {})
      try {
        return Response.json(await result, { headers: { 'Cache-Control': 'no-store' } })
      } catch {
        logger.warn('Could not collect usage overview.')
        return new Response(null, { status: 503 })
      }
    },
  }))
}
