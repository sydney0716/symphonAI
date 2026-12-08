import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { mergeWork } from '../../bundle/lib/board/decisions.js'

export const name = 'symphonai-drive'
export const inject = ['agents', 'agentPresets', 'sessionController', 'sessions', 'symphonaiBoard']

export async function apply(ctx, { directory, cwd }) {
  const resumed = process.env.EVAL_RESUME_SESSION
  const sessionId = resumed ?? (await ctx.sessionController.create({ cwd, agentPreset: 'leader' })).sessionId
  const leader = resumed ? (await ctx.sessionController.resolveAgent(sessionId)).agent : ctx.agents.get(sessionId)
  if (!leader) throw new Error('The evaluation Leader could not be created.')
  await ctx.sessions.flush(leader.session)
  const lifetime = new AbortController()
  const output = []
  const questions = new Map()
  const preserved = new Set()
  let leak = false
  const owns = session => session.id === sessionId || session.header.parentSession === sessionId
  const record = (text, time = Date.now()) => output.push({ direction: 'arm', time: new Date(time).toISOString(), text })
  ctx.on('session/event', (session, event) => {
    if (!owns(session)) return
    if (event.type === 'assistant/message' && session.id === sessionId) {
      const text = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (text.trim()) record(text, event.time)
    }
    if (event.type === 'tool/call') {
      const args = JSON.stringify(event.data.arguments)
      if (args?.includes(process.env.EVAL_PROTECTED_PATH) || /eval[\\/]+tasks/u.test(args ?? '')) leak = true
    }
  })
  ctx.on('user-questions/request', (request, next) => {
    if (request.agent !== leader) return next()
    const signal = request.signal ? AbortSignal.any([lifetime.signal, request.signal]) : lifetime.signal
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const answers = new Map()
      const clear = () => {
        for (const question of request.questions) questions.delete(question.id)
        signal.removeEventListener('abort', abort)
      }
      const abort = () => { clear(); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      for (const question of request.questions) {
        const labels = question.options?.map(option => option.label) ?? []
        record([question.question, ...labels].join('\n'))
        questions.set(question.id, {
          labels,
          answer(value) {
            questions.delete(question.id)
            answers.set(question.id, { id: question.id, ...value })
            if (answers.size === request.questions.length) {
              clear()
              resolve({ answers: request.questions.map(item => answers.get(item.id)) })
            }
          },
        })
      }
    })
  }, { prepend: true })

  const socketPath = join(directory, 'control.sock')
  const server = createServer(socket => {
    socket.on('error', () => {})
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', async chunk => {
      buffer += chunk
      if (!buffer.endsWith('\n')) return
      socket.pause()
      try {
        const { action, text } = JSON.parse(buffer)
        if (action === 'send') {
          const pending = [...questions.values()][0]
          if (pending) pending.answer({ selected: [], custom: text })
          else await ctx.sessionController.prompt({
            sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text }],
          }, lifetime.signal)
        }
        const kept = (await ctx.symphonaiBoard.store.read(sessionId)).phaseRuns?.filter(
          item => item.state === 'kept' && !item.merged && !item.left && !preserved.has(item.id),
        ) ?? []
        const choice = [...questions.values()].find(item => item.labels.includes('Keep') && item.labels.includes('Discard'))
        let keptPhase = false
        if (action === 'keep' && choice) {
          choice.answer({ selected: ['Keep'] })
          keptPhase = true
        } else if (action === 'keep' && kept.length) {
          const phase = kept[0]
          const decision = await mergeWork(ctx, sessionId, phase.branch, lifetime.signal, phase.id)
          if (decision.startsWith('Not merged')) throw new Error('Phase merge failed.')
          preserved.add(phase.id)
          keptPhase = true
        }
        const running = leader.status !== 'idle' ||
          [...leader.inbox.nextTurn, ...leader.inbox.nextStep].some(message => message.source.kind === 'user') ||
          ctx.agents.list().some(agent => agent !== leader && owns(agent.session) && agent.status === 'running')
        socket.end(JSON.stringify({
          sessionId, leak, keptPhase, keep: Boolean(choice || kept.length),
          status: questions.size ? 'question' : running ? 'running' : 'idle',
          messages: output.splice(0),
        }))
      } catch {
        socket.end(JSON.stringify({ error: 'The evaluation host could not complete the action.' }))
      }
    })
  })
  ctx.effect(() => () => { lifetime.abort(); server.close() })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  await writeFile(join(directory, 'ready.json'), JSON.stringify({ sessionId, socketPath }), { mode: 0o600 })
}
