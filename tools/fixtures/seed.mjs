// A Harness overlay for fixture sessions and deterministic replies.
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export const inject = ['llm', 'workspaceRegistry', 'sessionController', 'webServer', 'connection']

export async function apply(ctx, { project, sessions, role, model, script }) {
  if (model) {
    const cli = createRequire(realpathSync(process.argv[1]))
    const web = createRequire(cli.resolve('@deepseek-ai/dsh-web-app/package.json'))
    const { LlmAdapter } = await import(pathToFileURL(web.resolve('@deepseek-ai/dsh-llm')).href)
    class FixtureAdapter extends LlmAdapter {
      async listModels() { return [{ id: 'grok-4.7', name: 'Fixture model' }] }
      async *stream() {
        const text = 'Reply from the ' + role + ' fixture.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.effect(() => ctx.llm.registerAdapter(['xai'], new FixtureAdapter()))
  }

  if (script) await (await import(script)).apply(ctx, { project, role })

  let seeded
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai-fixture/sessions',
    async resource(request) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) return new Response(null, { status: rejection })
      seeded ??= (async () => {
        if (!sessions.length) return []
        await mkdir(project, { recursive: true })
        const workspace = await ctx.workspaceRegistry.create(project, role + ' fixture workspace')
        const result = []
        for (const title of sessions) {
          const { sessionId } = await ctx.sessionController.create({ workspaceId: workspace.id, agentPreset: 'leader' })
          await ctx.sessionController.rename({ sessionId, title })
          if (model) await ctx.sessionController.prompt({
            sessionId, requestId: 'fixture-' + result.length, mode: 'queue', content: [{ type: 'text', text: title }],
          }, AbortSignal.timeout(10_000))
          result.push({ sessionId, workspaceId: workspace.id, title })
        }
        return result
      })()
      return Response.json(await seeded)
    },
  }))
}
