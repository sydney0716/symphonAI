import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { pendingFor } from '../decide.js'
import { MobileError } from './api.js'

export type PhoneDecision = {
  id: string; session: string; time: number; kind: 'question' | 'tool'; title: string
  options: { label: string; description?: string }[]; custom: boolean; multi: boolean
  detail?: string; tool?: string; reason?: string; summary?: string
}
type Answer = { selected: string[]; custom?: string }
type Entry = { row: PhoneDecision; apply(answer: Answer): void }

function readAnswer(input: unknown, row: PhoneDecision): Answer {
  if (typeof input !== 'object' || input === null) throw new MobileError(400, 'Invalid answer.')
  const { selected, custom } = input as Partial<Answer>
  if (!Array.isArray(selected) || selected.length > (row.multi ? row.options.length : 1) ||
      new Set(selected).size !== selected.length || selected.some(label => !row.options.some(option => option.label === label)) ||
      (custom !== undefined && (typeof custom !== 'string' || !row.custom))) throw new MobileError(400, 'Choose an offered answer.')
  const note = typeof custom === 'string' ? custom.trim() : undefined
  if (!selected.length && !note) throw new MobileError(400, 'Enter an answer.')
  return { selected, ...(note ? { custom: note } : {}) }
}

export function handleDecisions(ctx: Context, available: () => Promise<boolean>) {
  const pending = new Map<string, Entry>()
  const listeners = new Set<() => void>()
  const cloned = new WeakSet<object>()
  const lifetime = new AbortController()
  const changed = () => { for (const listener of listeners) listener() }
  const register = (row: PhoneDecision, apply: Entry['apply']) => { pending.set(row.id, { row, apply }); changed() }
  const remove = (id: string) => { if (pending.delete(id)) changed() }
  const check = async () => !lifetime.signal.aborted && await available().catch(() => false)

  // Redispatch with the original scope carrier and a private signal. The Gateway
  // observes that signal and sends its normal cancellation frame to the desktop.
  async function offer<T>(signal: AbortSignal | undefined, unavailable: () => T,
    desktop: (signal: AbortSignal) => Promise<T>, publish: (finish: (value: T) => void) => () => void) {
    const branch = new AbortController()
    const remembered = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    if (remembered.aborted) return unavailable()
    let resolve!: (value: T) => void
    const result = new Promise<T>(done => { resolve = done })
    let settled = false
    function finish(value: T) {
      if (settled) return
      settled = true
      resolve(value)
      branch.abort()
    }
    const abandon = () => finish(unavailable())
    const clear = publish(finish)
    remembered.addEventListener('abort', abandon, { once: true })
    const timer = setInterval(() => { void check().then(active => { if (!active) abandon() }) }, 2000)
    timer.unref()
    void Promise.resolve().then(() => desktop(branch.signal)).then(value => {
      if (value !== undefined && value !== 'unavailable') finish(value)
    }, error => {
      // A missing desktop is not an answer. An explicit dismissal still ends the question.
      if (!settled && (error as { code?: unknown } | null)?.code === 'ASK_CANCELLED') abandon()
    })
    try { return await result }
    finally { clearInterval(timer); remembered.removeEventListener('abort', abandon); clear() }
  }

  const options = { prepend: true }
  const dispose = [ctx.on('approval/request', async function (request, next) {
    if (cloned.has(request) || !await check()) return next()
    const carrier = this
    const row: PhoneDecision = { id: randomUUID(), session: request.agent.id, time: Date.now(), kind: 'tool',
      title: 'Allow this tool call?', tool: request.toolName, reason: (request.displayReason?.en ?? request.reason)?.slice(0, 600),
      summary: 'Permission applies to this tool call.', options: [{ label: 'Allow once' }, { label: 'Deny' }], custom: false, multi: false }
    return offer<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>(request.signal,
      () => request.signal?.aborted ? 'cancelled' : 'unavailable', signal => {
        const branch = { ...request, signal }
        cloned.add(branch)
        return ctx.waterfall(carrier, 'approval/request', branch, async () => 'unavailable' as const)
      }, finish => {
        register(row, answer => finish(answer.selected[0] === 'Allow once' ? 'allowed-once' : 'rejected'))
        return () => remove(row.id)
      })
  }, options), ctx.on('user-questions/request', async function (request, next) {
    if (cloned.has(request) || !request.agent || !request.questions.length ||
        request.questions.some(question => pendingFor(request.agent!.id).some(item => item.key === question.id)) || !await check()) return next()
    const carrier = this
    const rows = request.questions.map(question => ({ question, row: {
      id: randomUUID(), session: request.agent!.id, time: Date.now(), kind: 'question',
      title: question.question, detail: question.detail,
      options: (question.options ?? []).filter(option => question.intent?.kind !== 'approval' || option.label !== question.intent.always),
      custom: question.intent?.kind === undefined, multi: question.multiSelect === true,
    } satisfies PhoneDecision }))
    type Reply = { answers: (Answer & { id: string })[] }
    const outcome = await offer<Reply | undefined>(request.signal, () => undefined, signal => {
      const branch = { ...request, signal }
      cloned.add(branch)
      return ctx.waterfall(carrier, 'user-questions/request', branch, async () => { throw new Error('Desktop unavailable.') })
    }, finish => {
      const received = new Map<string, Reply['answers'][number]>()
      for (const { question, row } of rows) register(row, answer => {
        received.set(row.id, { id: question.id, ...answer })
        remove(row.id)
        if (received.size === rows.length) finish({ answers: rows.map(value => received.get(value.row.id)!) })
      })
      return () => { for (const { row } of rows) remove(row.id) }
    })
    if (outcome !== undefined) return outcome
    const error = new Error(request.signal?.aborted ? 'Question was cancelled.' : 'No answerer accepted the question.')
    throw Object.assign(error, { code: request.signal?.aborted ? 'ASK_ABORTED' : 'NO_PROVIDER' })
  }, options)]

  return {
    list: () => [...pending.values()].map(entry => entry.row),
    async answer(id: string, input: unknown) {
      if (!pending.has(id)) return false
      if (!await check()) throw new MobileError(409, 'Decision is no longer pending.')
      const entry = pending.get(id)
      if (!entry) throw new MobileError(409, 'Decision is no longer pending.')
      entry.apply(readAnswer(input, entry.row))
      remove(id)
      return true
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close() { lifetime.abort(); for (const off of dispose) off() },
  }
}
