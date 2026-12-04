import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { PendingDecision } from './work.js'
import { validateSessionId } from './store.js'
import { mergeWork } from './decisions.js'
import { phaseName } from './roadmap.js'

type Answer = { answers: { id: string; selected: string[]; custom?: string }[] }
const registry = new Map<string, { item: PendingDecision; answer(value: Answer): void }>()
export const pendingFor = (session: string) => [...registry.values()].map(value => value.item).filter(item => item.session === session)

export async function askWithPanel(
  session: string,
  item: string,
  question: { id: string; question: string; options: PendingDecision['options'] },
  custom: boolean,
  signal: AbortSignal,
  ask: (signal: AbortSignal) => Promise<Answer>,
): Promise<Answer> {
  signal.throwIfAborted()
  const controller = new AbortController()
  const combined = AbortSignal.any([signal, controller.signal])
  let resolveAnswer!: (value: Answer) => void
  let rejectAnswer!: (reason: unknown) => void
  const answer = new Promise<Answer>((resolve, reject) => {
    resolveAnswer = resolve
    rejectAnswer = reject
  })
  const remove = () => registry.delete(question.id)
  const abort = () => {
    remove()
    rejectAnswer(signal.reason)
  }
  signal.addEventListener('abort', abort, { once: true })
  registry.set(question.id, {
    item: { session, item, key: question.id, question: question.question, options: question.options, custom },
    answer(value) {
      remove()
      resolveAnswer(value)
      controller.abort()
    },
  })
  const popup = Promise.resolve().then(() => ask(combined)).finally(remove)
  try {
    const result = await Promise.race([answer, popup])
    signal.throwIfAborted()
    return result
  } finally {
    remove()
    signal.removeEventListener('abort', abort)
  }
}

const bodySchema = z.discriminatedUnion('kind', [
  z.object({ session: z.string(), kind: z.literal('answer'), key: z.string(), selected: z.tuple([z.string()]), custom: z.string().optional() }),
  z.object({ session: z.string(), kind: z.literal('merge'), phaseRun: z.string() }),
  z.object({ session: z.string(), kind: z.literal('leave'), phaseRun: z.string() }),
])
const limit = 16 * 1024
const stopped = 'Work is stopped. Resume work first.'

export function decisionHandler(ctx: Context, reject: (request: IncomingMessage) => number | undefined) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    const send = (status: number, message: string) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ ok: status === 200, message }))
    }
    const rejection = reject(request)
    if (rejection !== undefined) return send(rejection, 'Access refused.')
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST')
      return send(405, 'Use POST.')
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return send(415, 'Use application/json.')
    if (Number(request.headers['content-length']) > limit) {
      request.resume()
      return send(413, 'Decision body is too large.')
    }
    const chunks: Buffer[] = []
    let bytes = 0
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += data.length
        if (bytes > limit) {
          request.resume()
          return send(413, 'Decision body is too large.')
        }
        chunks.push(data)
      }
      const input = bodySchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      validateSessionId(input.session)
      const board = ctx.symphonaiBoard
      if (board.stops.isHeld(input.session) || (await board.store.read(input.session)).stop?.active || board.stops.isHeld(input.session)) return send(409, stopped)
      if (input.kind === 'answer') {
        const pending = registry.get(input.key)
        if (!pending || pending.item.session !== input.session) return send(409, 'Already answered.')
        if (!pending.item.options.some(option => option.label === input.selected[0])) return send(400, 'That option was not offered.')
        if (input.custom !== undefined && (!pending.item.custom || input.selected[0] !== 'Keep planning')) return send(400, 'This option does not accept a note.')
        const custom = input.custom?.trim()
        pending.answer({ answers: [{ id: input.key, selected: input.selected, ...(custom ? { custom } : {}) }] })
        return send(200, 'Answer recorded.')
      }
      const phaseRun = (await board.store.read(input.session)).phaseRuns?.find(phaseRun => phaseRun.id === input.phaseRun)
      if (!phaseRun || phaseRun.state !== 'kept') return send(400, "Only a finished phase's branch can be merged.")
      if (input.kind === 'merge') return send(200, await mergeWork(ctx, input.session, phaseRun.branch, undefined, phaseRun.id))
      await board.store.transact(input.session, current => {
        if (current.stop?.active || board.stops.isHeld(input.session)) throw new Error(stopped)
        const target = current.phaseRuns?.find(value => value.id === input.phaseRun)
        if (!target || target.state !== 'kept' || target.merged) throw new Error('This phase cannot be left on its branch.')
        return { data: { ...current, phaseRuns: current.phaseRuns?.map(value => value.id === input.phaseRun ? { ...value, left: true } : value) }, result: undefined }
      })
      return send(200, `${await phaseName(phaseRun.phase, phaseRun.branch)} was left on branch ${phaseRun.branch}.`)
    } catch (error) {
      return send(400, error instanceof z.ZodError || error instanceof SyntaxError ? 'Invalid decision body.' : error instanceof Error ? error.message : 'Decision could not be applied.')
    }
  }
}
