import type { IncomingMessage, ServerResponse } from 'node:http'

interface WorkSnapshot {
  preview?: { target: string }
}
interface Context {
  webServer: { register(route: { kind: 'exact'; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void> }): () => void }
  connection: { requestRejection(req: IncomingMessage): number | undefined }
  symphonaiBoard: { store: { transact(session: string, update: (snapshot: WorkSnapshot) => { data: WorkSnapshot; result: undefined }): Promise<unknown> } }
  effect(callback: () => () => void): void
}

export const inject = ['webServer', 'connection', 'symphonaiBoard']

export function apply(ctx: Context) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/preview-target',
    async handler(request, response) {
      const reply = (status: number) => { response.writeHead(status, { 'Cache-Control': 'no-store' }); response.end() }
      const rejected = ctx.connection.requestRejection(request)
      if (rejected !== undefined) return reply(rejected)
      if (request.method !== 'POST') { response.setHeader('Allow', 'POST'); return reply(405) }
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415)
      let session: string, target: URL
      try {
        let bytes = 0
        const chunks: Buffer[] = []
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          bytes += buffer.length
          if (bytes > 16384) { request.resume(); return reply(413) }
          chunks.push(buffer)
        }
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (typeof value?.session !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(value.session) ||
            typeof value.target !== 'string' || value.target.length > 8192) return reply(400)
        session = value.session
        target = new URL(value.target)
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.href.length > 8192) return reply(400)
      } catch { return reply(400) }
      try {
        await ctx.symphonaiBoard.store.transact(session, current => ({ data: { ...current, preview: { target: target.href } }, result: undefined }))
        reply(204)
      } catch { reply(503) }
    },
  }))
}
