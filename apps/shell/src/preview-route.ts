import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { launchPreviews, readLaunches } from './preview-launches.js'
import { staticPreviews } from './preview-static.js'

type RecordSource = { kind: 'file'; file: string } | { kind: 'launch'; name: string }
interface PreviewRecord {
  target: string
  source?: RecordSource
  request?: string
}
interface WorkSnapshot { preview?: PreviewRecord }
interface Agent {
  id: string
  ctx: {
    tools: { register(tool: Tool): () => void }
    systemPrompt: { section(section: { name: string; order: number; text: string }): () => void }
  }
  session: object
}
type Tool = {
  name: string
  description: string
  parameters: object
  output: { schema: object; render(args: unknown, value: unknown): { type: 'text'; text: string }[] }
  execute(args: Record<string, unknown>, exec: { agent?: Agent; signal: AbortSignal }): Promise<unknown>
}
interface Context {
  webServer: { register(route: { kind: 'exact'; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void> }): () => void }
  connection: { requestRejection(req: IncomingMessage): number | undefined }
  symphonaiBoard: { store: {
    read(session: string): Promise<WorkSnapshot>
    transact(session: string, update: (snapshot: WorkSnapshot) => { data: WorkSnapshot; result: PreviewRecord | undefined }): Promise<PreviewRecord | undefined>
  } }
  sessionQuery: { readSession(id: string): Promise<{ session: { cwd?: string } }> }
  agents: { get(session: string): Agent | undefined }
  agentPresets: { composedPreset(ctx: Agent['ctx']): string | undefined }
  get(name: string): unknown
  on(event: 'agent/created', callback: (event: { agent: Agent }) => void): void
  on(event: 'agent/disposed', callback: (event: { agent: Agent }) => void): void
  effect(callback: () => () => void | Promise<void>): void
}

export const inject = ['webServer', 'connection', 'symphonaiBoard', 'sessionQuery', 'agents', 'agentPresets']
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id)
const failure = (error: unknown) => error instanceof Error ? error.message : 'Preview is unavailable.'
const output: Tool['output'] = { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }
const schema = (properties: Record<string, { type: string }>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false })

export function apply(ctx: Context) {
  const files = staticPreviews()
  const launches = launchPreviews()
  const { store } = ctx.symphonaiBoard
  const disposers = new Map<Agent, (() => void)[]>()
  const lifetime = new AbortController()
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled([files.dispose(), launches.dispose()])
    for (const entries of disposers.values()) for (const dispose of entries) dispose()
    disposers.clear()
  })

  const projectFor = async (session: string) => {
    const agent = ctx.agents.get(session)
    const directories = ctx.get('workingDirectory') as { get(session: object): string } | undefined
    const cwd = agent && directories?.get(agent.session) || (await ctx.sessionQuery.readSession(session)).session.cwd
    if (!cwd) throw new Error('This conversation has no project directory.')
    return realpath(cwd)
  }
  const select = async (session: string, target: string, source: RecordSource) => {
    const preview = { target, source, request: randomUUID() }
    await store.transact(session, current => ({ data: { ...current, preview }, result: preview }))
    return preview
  }
  const showFile = async (session: string, path: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    const project = await projectFor(session)
    const file = await files.show(project, path)
    signal.throwIfAborted()
    return select(session, file.target, { kind: 'file', file: file.file })
  }
  const confirm = async (agent: Agent, command: string, cwd: string, signal: AbortSignal) => {
    type Question = { id: string; question: string; options: { label: string; description?: string }[] }
    const questions = ctx.get('userQuestions') as { ask(request: { agent: Agent; signal: AbortSignal; questions: Question[] }): Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }> } | undefined
    if (!questions) throw new Error('Launch approval is unavailable.')
    const id = randomUUID()
    const result = await questions.ask({
      agent, signal, questions: [{ id, question: `Start ${command} in ${cwd} for Preview?`, options: [{ label: 'Start' }, { label: 'Cancel' }] }],
    })
    return result.answers.length === 1 && result.answers[0].id === id &&
      result.answers[0].custom === undefined && result.answers[0].selected.length === 1 && result.answers[0].selected[0] === 'Start'
  }
  const start = async (session: string, input: Record<string, unknown>, signal: AbortSignal, agent?: Agent) => {
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120) throw new Error('Choose a launch by name.')
    if (input.command === undefined && input.port === undefined && (input.cwd !== undefined || input.path !== undefined)) {
      throw new Error('Supply command and port when changing a saved launch.')
    }
    const project = await projectFor(session)
    const result = await launches.start(project, { ...input, name: input.name }, !agent,
      (row, cwd, callSignal) => agent ? confirm(agent, row.command, cwd, callSignal) : Promise.resolve(true), signal)
    if ('error' in result) return result
    signal.throwIfAborted()
    const preview = await select(session, result.target, { kind: 'launch', name: input.name })
    return { target: preview.target }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (ctx.agentPresets.composedPreset(agent.ctx) !== 'leader') return
    const tool = (name: string, description: string, parameters: object,
      execute: (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>) =>
      agent.ctx.tools.register({
        name, description, parameters, output,
        async execute(args, call) {
          if (call.agent !== agent || ctx.agentPresets.composedPreset(agent.ctx) !== 'leader') throw new Error('Only the Leader can open Preview.')
          const signal = AbortSignal.any([lifetime.signal, call.signal])
          signal.throwIfAborted()
          try { return await execute(args, signal) }
          catch (error) { signal.throwIfAborted(); return { error: failure(error), output: [] } }
        },
      })
    disposers.set(agent, [
      tool('preview_show', 'Open an HTML file from this conversation’s project in Preview.',
        schema({ file: { type: 'string' } }, ['file']), async (args, signal) => {
          if (typeof args.file !== 'string') throw new Error('Choose an HTML file.')
          const preview = await showFile(agent.id, args.file, signal)
          return { target: preview.target }
        }),
      tool('preview_start', 'Start a saved dev server and open Preview. Supply command and port to save a new launch or replace one.',
        schema({ name: { type: 'string' }, command: { type: 'string' }, cwd: { type: 'string' }, port: { type: 'integer' }, path: { type: 'string' } }, ['name']),
        (input, signal) => start(agent.id, input, signal, agent)),
      agent.ctx.systemPrompt.section({
        name: 'symphonai:preview', order: 100,
        text: 'After work changes a web app’s visible pages, show the result in Preview. Use preview_show for an HTML file or preview_start for an app with a dev server. Set up a saved launch with preview_start the first time the project needs one.',
      }),
    ])
  })
  ctx.on('agent/disposed', ({ agent }) => {
    for (const dispose of disposers.get(agent) ?? []) dispose()
    disposers.delete(agent)
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/preview-target',
    async handler(request, response) {
      const reply = (status: number, data: object = {}) => {
        response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' })
        response.end(JSON.stringify(data))
      }
      const rejected = ctx.connection.requestRejection(request)
      if (rejected !== undefined) return reply(rejected, { error: 'Preview access refused.' })
      if (request.method === 'GET') {
        const session = new URL(request.url ?? '/', 'http://localhost').searchParams.get('session')
        if (!validId(session)) return reply(400, { error: 'Invalid conversation.' })
        try {
          const project = await projectFor(session)
          let { preview } = await store.read(session)
          let revision: number | undefined
          let error: string | undefined
          if (preview?.source?.kind === 'file') {
            try {
              const saved = preview
              const file = await files.show(project, preview.source.file)
              revision = file.revision
              if (preview.target !== file.target) preview = await store.transact(session, current => {
                if (current.preview?.request !== saved.request || current.preview?.source?.kind !== 'file') return { data: current, result: current.preview }
                const restored = { ...saved, target: file.target }
                return { data: { ...current, preview: restored }, result: restored }
              })
            } catch (reason) { preview = undefined; error = failure(reason) }
          }
          const saved = await readLaunches(project).catch(reason => { error ??= failure(reason); return [] })
          const options = saved.map(({ name, port }) => ({ name, port, running: launches.running(project, name) }))
          return reply(200, { preview, revision, launches: options, error })
        } catch (error) { return reply(400, { error: failure(error) }) }
      }
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'GET, POST')
        return reply(405)
      }
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415)
      const controller = new AbortController()
      const disconnected = () => { if (!response.writableEnded) controller.abort() }
      response.on('close', disconnected)
      const signal = AbortSignal.any([controller.signal, lifetime.signal])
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
        if (!validId(value?.session)) return reply(400, { error: 'Invalid conversation.' })
        if (value.action === 'file' && typeof value.file === 'string') return reply(200, await showFile(value.session, value.file, signal))
        if (value.action === 'start' && typeof value.name === 'string') {
          const result = await start(value.session, { name: value.name }, signal)
          return reply('error' in result ? 400 : 200, result)
        }
        if (value.action === 'stop' && typeof value.name === 'string') {
          await launches.stop(await projectFor(value.session), value.name)
          return reply(200)
        }
        reply(400, { error: 'Invalid Preview action.' })
      } catch (error) { if (!controller.signal.aborted) reply(400, { error: failure(error) }) }
      finally { response.off('close', disconnected) }
    },
  }))
}
