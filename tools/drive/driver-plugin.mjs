import { randomUUID } from 'node:crypto'
import { writeFile, rename } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const name = 'symphonai-drive'
export const inject = ['agents', 'agentPresets', 'sessionController', 'sessions']
const compact = value => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, 300)
const textOf = message => message?.content?.filter(block => block.type === 'text').map(block => block.text).join(' ')
const pathLimit = 64 * 1024

export async function apply(ctx, { directory, cwd }) {
  const { sessionId } = await ctx.sessionController.create({ cwd, agentPreset: 'leader' })
  const leader = ctx.agents.get(sessionId)
  if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') throw new Error('Could not create the driver Leader.')
  await ctx.sessions.flush(leader.session)

  const events = []
  const pending = new Set()
  const children = new Map()
  const connections = new Set()
  const lifetime = new AbortController()
  let inFlight = false
  const log = line => {
    events.push(line)
    if (events.length > 500) events.shift()
  }
  const owns = agent => agent === leader || agent.session.header.parentSession === sessionId
  const questions = () => [...pending].flatMap(batch => batch.questions.filter(question => !batch.answers.has(question.id)).map(question => ({
    id: question.id, text: compact(question.question), options: question.options?.map(option => compact(option.label)) ?? [],
  })))
  const planState = () => ctx.agentPresets.serviceFor(leader, 'planMode')?.get(leader)
  const state = () => ({
    sessionId,
    leader: leader.status,
    planMode: planState()?.active ?? false,
    agents: [...children.values()],
    questions: questions(),
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (!owns(agent)) return
    if (agent === leader) {
      log('Leader ' + status)
      return
    }
    const previous = children.get(agent.id)?.status
    children.set(agent.id, { id: agent.id, status })
    if (status === 'running' && previous !== status) log('Agent started ' + agent.id)
    else if (previous === 'running' && status !== previous) log('Agent finished ' + agent.id)
  })
  ctx.on('session/event', (session, event) => {
    if (session.id !== sessionId && session.header.parentSession !== sessionId) return
    const data = event.data
    if (event.type === 'assistant/message' && session.id === sessionId) {
      const text = compact(textOf(data.message))
      if (text) log('Leader: ' + text)
    }
    if (event.type === 'tool/call') log('Tool ' + data.name + ' ' + compact(data.arguments))
    if (event.type === 'tool/result' && data.message.isError) log('Tool error: ' + compact(data.error?.reason ?? textOf(data.message)))
  })
  ctx.on('user-questions/request', (request, next) => {
    if (request.agent !== leader) return next()
    const signal = request.signal ? AbortSignal.any([lifetime.signal, request.signal]) : lifetime.signal
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const batch = { questions: request.questions, answers: new Map(), finish }
      const abort = () => finish(undefined, signal.reason)
      function finish(value, error) {
        pending.delete(batch)
        signal.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(value)
      }
      signal.addEventListener('abort', abort, { once: true })
      pending.add(batch)
      for (const question of request.questions) {
        const labels = question.options?.map(option => compact(option.label)).join(' | ') ?? ''
        log(`Question ${question.id}: ${compact(question.question)} [${labels}]`)
      }
    })
  }, { prepend: true })

  function answer(input) {
    const batch = [...pending].find(batch => batch.questions.some(question => question.id === input.id))
    const question = batch?.questions.find(question => question.id === input.id)
    if (!question || batch.answers.has(input.id)) throw new Error('Question is no longer pending.')
    const selected = input.selected ?? []
    if (!Array.isArray(selected) || selected.some(label => !question.options?.some(option => option.label === label))) {
      throw new Error('Choose one of the offered labels.')
    }
    if (!input.skip && !selected.length && (typeof input.custom !== 'string' || !input.custom.trim())) {
      throw new Error('Choose a label, enter custom text, or skip.')
    }
    batch.answers.set(input.id, {
      id: input.id,
      selected: input.skip ? [] : selected,
      ...(typeof input.custom === 'string' && !input.skip ? { custom: input.custom } : {}),
    })
    if (batch.answers.size === batch.questions.length) {
      batch.finish({ answers: batch.questions.map(item => batch.answers.get(item.id)) })
    }
  }

  async function wait(timeoutMs = 1_200_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 86_400_000) throw new Error('Invalid wait timeout.')
    const until = Date.now() + timeoutMs
    while (true) {
      if (questions().length) return 'Question pending.'
      const queued = [...leader.inbox.nextTurn, ...leader.inbox.nextStep].some(message => message.source.kind === 'user')
      if (leader.status === 'idle' && !queued && !ctx.agents.list().some(agent => agent !== leader && owns(agent) && agent.status === 'running')) return 'Idle.'
      if (Date.now() >= until) return 'Timed out.'
      await sleep(Math.min(100, until - Date.now()), undefined, { signal: lifetime.signal })
    }
  }

  async function execute(input) {
    if (input?.action === 'status') return 'Status.'
    if (input?.action === 'stop') return 'Stopping.'
    if (inFlight) throw new Error('Another driver step is running.')
    inFlight = true
    try {
      if (input?.action === 'say') {
        if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('Message text is required.')
        if (pending.size) throw new Error('Answer the pending question first.')
        if (input.text.startsWith('/')) {
          const result = await leader.ctx.get('commands').execute(leader, input.text, [], lifetime.signal)
          if (!result) throw new Error('Unknown command.')
          if (result.result.kind === 'error') throw new Error(result.result.text ?? 'Command failed.')
          if (result.result.text) log(compact(result.result.text))
        } else {
          await ctx.sessionController.prompt({
            sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: input.text }],
          }, lifetime.signal)
        }
      } else if (input?.action === 'answer') {
        answer(input)
      } else if (input?.action !== 'wait') {
        throw new Error('Unknown driver action.')
      }
      // Give native command and question continuations a chance to schedule work.
      await sleep(25, undefined, { signal: lifetime.signal })
      return await wait(input.timeoutMs)
    } finally {
      inFlight = false
    }
  }

  const server = createServer(socket => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
    socket.on('error', () => {})
    socket.setEncoding('utf8')
    let buffer = ''
    let received = false
    socket.on('data', async chunk => {
      if (received) return
      buffer += chunk
      if (Buffer.byteLength(buffer) > pathLimit) {
        received = true
        socket.end(JSON.stringify({ error: 'Request too large.' }) + '\n')
        return
      }
      const end = buffer.indexOf('\n')
      if (end === -1) return
      received = true
      try {
        const request = JSON.parse(buffer.slice(0, end))
        const result = await execute(request)
        socket.end(JSON.stringify({ events: events.splice(0), result, state: state() }) + '\n', () => {
          if (request.action === 'stop') process.kill(process.pid, 'SIGTERM')
        })
      } catch (error) {
        socket.end(JSON.stringify({ error: compact(error.message), events: events.splice(0), state: state() }) + '\n')
      }
    })
  })
  const socketPath = join(directory, 'control.sock')
  ctx.effect(() => () => {
    lifetime.abort(new Error('Driver stopped.'))
    server.close()
    for (const socket of connections) socket.destroy()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  const temporary = join(directory, 'ready.tmp')
  await writeFile(temporary, JSON.stringify({ sessionId, socketPath }), { mode: 0o600 })
  await rename(temporary, join(directory, 'ready.json'))
}
