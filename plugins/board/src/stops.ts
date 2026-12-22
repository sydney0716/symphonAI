import { directChildren } from './children.js'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WorkStore } from './store.js'
import { phaseName } from './roadmap.js'
import { workNotice } from './messages.js'
import type {} from './index.js'

/** Public maintenance + inbox operations suppress waking delivery, not merely model requests. */
export function createStops(ctx: Context, store: WorkStore) {
  const held = new Set<string>(),
    controllers = new Map<string, AbortController>(),
    maintenance = new Map<string, () => void>(),
    stopping = new Map<string, Promise<string>>(),
    resuming = new Map<string, Promise<string>>()
  const writes = new Map<string, Promise<unknown>>(),
    lifetime = new AbortController(),
    pendingNotice = new Map<string, Set<string>>(),
    pendingHeld = new Map<string, Set<string>>(),
    acknowledged = new Map<string, string[]>()
  const rememberEntry = (map: Map<string, Set<string>>, root: string, entryId?: string) => {
    if (!entryId) return
    let set = map.get(root)
    if (!set) { set = new Set(); map.set(root, set) }
    set.add(entryId)
  }
  const attachEntries = (map: Map<string, Set<string>>, root: string, messageId: string) => {
    const entries = map.get(root)
    if (!entries?.size) return
    map.delete(root)
    acknowledged.set(messageId, [...entries])
  }
  const host = new Map<string, Set<Promise<unknown>>>()
  const track = <T>(root: string, run: () => Promise<T>): Promise<T> => {
    const active = host.get(root) ?? new Set<Promise<unknown>>()
    host.set(root, active)
    const pending = Promise.resolve().then(run)
    active.add(pending)
    void pending
      .finally(() => {
        active.delete(pending)
        if (!active.size) host.delete(root)
      })
      .catch(() => {})
    return pending
  }
  const isHeld = (root: string) => held.has(root)
  const signal = (root: string, caller?: AbortSignal) => {
    let control = controllers.get(root)
    if (!control) {
      control = new AbortController()
      controllers.set(root, control)
      if (isHeld(root)) control.abort()
    }
    return AbortSignal.any([control.signal, lifetime.signal, ...(caller ? [caller] : [])])
  }
  const keep = (root: string, text: string, id: string = randomUUID(), entryId?: string) => {
    rememberEntry(pendingHeld, root, entryId)
    const prior = writes.get(root) ?? Promise.resolve(),
      next = prior
        .catch(() => {})
        .then(() =>
          store.transact(root, current => ({
            data: { ...current, held_messages: [...(current.held_messages ?? []), { id, time: Date.now(), text }] },
            result: undefined,
          })),
        )
    writes.set(root, next)
    return next
  }
  const holdMessage = (root: string, text: string, id: string, entryId?: string) => {
    void keep(root, text, id, entryId).catch(() => ctx.logger.warn('Stopped message could not be saved.'))
  }
  const humanPending = (leader: Agent) =>
    [...leader.inbox.nextTurn, ...leader.inbox.nextStep].some(message => message.source.kind === 'user')
  const park = (leader: Agent) => {
    if (!isHeld(leader.id) || maintenance.has(leader.id) || leader.status !== 'idle' || humanPending(leader)) return
    let release!: () => void
    const pending = new Promise<void>(resolve => {
      release = resolve
    })
    maintenance.set(leader.id, release)
    let disposed = false,
      task: Promise<void>
    try {
      task = leader.runMaintenance(async abort => {
        const cancelled = () => {
          disposed = (abort.reason as { kind?: string } | undefined)?.kind === 'disposed'
          release()
        }
        if (abort.aborted) {
          cancelled()
          return
        }
        abort.addEventListener('abort', cancelled, { once: true })
        try {
          await pending
        } finally {
          abort.removeEventListener('abort', cancelled)
        }
      })
    } catch {
      maintenance.delete(leader.id)
      return
    } // Another public maintenance owner already holds idle.
    void task
      .catch(() => {})
      .finally(() => {
        if (maintenance.get(leader.id) === release) maintenance.delete(leader.id)
        if (!disposed && !lifetime.signal.aborted && ctx.agents.get(leader.id) === leader) park(leader)
      })
  }
  const retainPending = (leader: Agent) => {
    for (const message of [...leader.inbox.nextStep, ...leader.inbox.nextTurn]) {
      const entryId = workNotice(leader, message)?.entry
      leader.inbox.remove(message.id)
      holdMessage(
        leader.id,
        message.content
          .filter(part => part.type === 'text')
          .map(part => part.text)
          .join('\n'),
        message.id,
        entryId,
      )
    }
  }
  const line = async (root: string) => {
    const { stop, phaseRuns } = await store.read(root)
    if (!stop) return 'Nothing was stopped.'
    const paused = await Promise.all((phaseRuns ?? []).filter(run => stop.phaseRuns.some(item => item.id === run.id))
      .map(async run => `${await phaseName(run.phase, run.branch)} paused`))
    return `${(stop.names ?? stop.interrupted).length ? (stop.names ?? stop.interrupted).join(', ') + ' interrupted; ' : ''}${stop.queued} queued held${paused.length ? '; ' + paused.join(', ') : ''}.`
  }
  const stop = (leader: Agent): Promise<string> => {
    const prior = stopping.get(leader.id)
    if (prior) return prior
    // Synchronous admission cutoff precedes store I/O and child interruption.
    held.add(leader.id)
    signal(leader.id)
    controllers.get(leader.id)!.abort()
    ctx.symphonaiBoard.queue.hold(leader.id)
    retainPending(leader)
    park(leader)
    const run = async () => {
      const snapshot = await store.read(leader.id),
        children = await directChildren(ctx, leader.id, lifetime.signal)
      const running = children
        .map(child => ctx.agents.get(child.id))
        .filter((agent): agent is Agent => agent !== undefined && agent.status === 'running')
      const latest = snapshot.agents
        .filter(owner => running.some(agent => agent.id === owner.id))
        .flatMap(owner => {
          const entry = owner.entries.at(-1)
          if (entry?.spec && !entry.report) rememberEntry(pendingNotice, leader.id, entry.id)
          return entry?.spec_id && !entry.report ? [entry.spec_id] : []
        })
      await store.transact(leader.id, current => ({
        data: {
          ...current,
          stop: current.stop?.active
            ? current.stop
            : {
                active: true,
                time: Date.now(),
                interrupted: latest,
                names: snapshot.agents
                  .filter(owner => running.some(agent => agent.id === owner.id))
                  .map(owner => {
                    const entry = owner.entries.at(-1)
                    return entry?.spec_id ?? entry?.plan_id ?? owner.label
                  }),
                agents: running.map(agent => agent.id),
                queued: current.queue?.filter(item => item.state === 'queued' || item.state === 'held').length ?? 0,
                phaseRuns: (current.phaseRuns ?? [])
                  .filter(phaseRun => phaseRun.state === 'running' || phaseRun.state === 'checking')
                  .map(phaseRun => ({ id: phaseRun.id, state: phaseRun.state as 'running' | 'checking' })),
                notice_due: true,
              },
          queue: current.queue?.map(item =>
            item.state === 'queued' ? { ...item, state: 'held' as const, reason: 'Waiting for resume.' } : item,
          ),
          phaseRuns: current.phaseRuns?.map(phaseRun =>
            phaseRun.state === 'running' || phaseRun.state === 'checking' ? { ...phaseRun, state: 'paused' as const, paused_from: phaseRun.state } : phaseRun,
          ),
          agents: current.agents.map(owner => ({
            ...owner,
            entries: owner.entries.map((entry, index) =>
              index === owner.entries.length - 1 && running.some(agent => agent.id === owner.id) && entry.spec && !entry.report
                ? { ...entry, stopped: true }
                : entry,
            ),
          })),
        },
        result: undefined,
      }))
      const checks = ctx.symphonaiBoard.phaseRuns.decisions.pauseChecks(leader.id)
      for (const agent of running) ctx.subagents.interrupt(agent.id, { kind: 'ancestor', agent: leader })
      await Promise.all([...running.map(agent => agent.whenIdle()), checks, ...(host.get(leader.id) ?? [])])
      await writes.get(leader.id)
      return 'You stopped everything: ' + (await line(leader.id))
    }
    const pending = run().finally(() => stopping.delete(leader.id))
    stopping.set(leader.id, pending)
    return pending
  }
  const resumeOnce = async (leader: Agent) => {
    await stopping.get(leader.id)
    let snapshot: Awaited<ReturnType<WorkStore['read']>>
    for (;;) {
      const tail = writes.get(leader.id)
      await tail
      snapshot = await store.read(leader.id)
      if (tail === writes.get(leader.id)) break
    }
    if (!snapshot.stop?.active) return 'Work is not stopped.'
    const interrupted = snapshot.stop.interrupted,
      phaseRuns = (snapshot.phaseRuns ?? []).filter(phaseRun => phaseRun.state === 'paused').map(phaseRun => phaseRun.id)
    held.delete(leader.id)
    controllers.set(leader.id, new AbortController())
    // Held results enter this person's turn as one non-waking message, before recovery notices.
    if (snapshot.held_messages?.length)
      await ctx.symphonaiBoard.stops.flushInto(leader, snapshot.held_messages.map(message => message.text).join('\n\n'))
    const restored = await store.transact(leader.id, current => {
      const messages = current.held_messages?.filter(message => !snapshot.held_messages?.some(delivered => delivered.id === message.id))
      if (isHeld(leader.id)) return { data: { ...current, held_messages: messages }, result: false }
      return {
        data: {
          ...current,
          stop: current.stop ? { ...current.stop, active: false } : undefined,
          held_messages: messages,
          queue: current.queue?.map(item => (item.state === 'held' ? { ...item, state: 'queued' as const } : item)),
          phaseRuns: current.phaseRuns?.map(phaseRun =>
            phaseRun.state === 'paused' ? { ...phaseRun, state: phaseRun.paused_from ?? 'running', paused_from: undefined } : phaseRun,
          ),
        },
        result: true,
      }
    })
    if (!restored || isHeld(leader.id)) return 'Work was stopped again; remaining work is held.'
    maintenance.get(leader.id)?.()
    maintenance.delete(leader.id)

    await ctx.symphonaiBoard.phaseRuns.recovery.resume(leader)
    for (const entry of (await store.read(leader.id)).agents
      .flatMap(owner => owner.entries)
      .filter(entry => entry.plan?.decision?.state === 'approved'))
      if (
        !(await store.read(leader.id)).phaseRuns?.some(
          phaseRun => phaseRun.plan_id === entry.plan_id && !phaseRun.creation_pending && phaseRun.initial_queued !== false,
        )
      )
        await ctx.symphonaiBoard.phaseRuns.start(leader, entry)
    ctx.symphonaiBoard.queue.release(leader.id)
    const current = await store.read(leader.id),
      count = current.queue?.filter(item => item.state === 'queued').length ?? 0
    if (isHeld(leader.id)) return 'Work was stopped again; remaining work is held.'
    const continuing = interrupted.filter(id =>
      current.agents.some(owner => owner.entries.some(entry => entry.continuing && entry.follows === id)),
    )
    const resumed = await Promise.all((current.phaseRuns ?? []).filter(run => phaseRuns.includes(run.id))
      .map(async run => `${await phaseName(run.phase, run.branch)} ${run.state}`))
    return `Resumed: ${continuing.length ? continuing.join(', ') + ' continuing; ' : ''}${count} queued${resumed.length ? '; ' + resumed.join(', ') : ''}.`
  }
  const resume = (leader: Agent) => {
    const prior = resuming.get(leader.id)
    if (prior) return prior
    const promise = resumeOnce(leader).finally(() => resuming.delete(leader.id))
    resuming.set(leader.id, promise)
    return promise
  }
  ctx.on('tools/execute', async (exec, next) => (exec.name === 'agent' && exec.agent ? track(exec.agent.id, next) : next()))
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' || event.data.reason.kind !== 'aborted' || event.data.reason.reason.kind !== 'user') return
    const leader = ctx.agents.get(session.id)
    if (leader && ctx.agentPresets.composedPreset(leader.ctx) === 'leader')
      void stop(leader).catch(() => ctx.logger.warn('Conversation stop could not finish; work remains held.'))
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && isHeld(agent.id)) park(agent)
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isHeld(agent.id)) return
    if (message.source.kind === 'user') {
      maintenance.get(agent.id)?.()
      return
    }
    // inject on resume is deliberately permitted; all waking settlement/plugin input is retained.
    if (message.source.kind === 'symphonai-queue' && flushing.has(agent.id)) return
    const entryId = workNotice(agent, message)?.entry
    agent.inbox.remove(message.id)
    park(agent)
    holdMessage(
      agent.id,
      message.content
        .filter(part => part.type === 'text')
        .map(part => part.text)
        .join('\n'),
      message.id,
      entryId,
    )
  })
  const flushing = new Set<string>()
  ctx.on('agent/pre-step', async (payload, next) => {
    if (!isHeld(payload.agent.id) || !payload.messages.some(message => message.source.kind === 'user')) return next()
    const snapshot = await store.read(payload.agent.id),
      decision = await next()
    if (!snapshot.stop?.notice_due || decision.kind !== 'enter') return decision
    await store.transact(payload.agent.id, current => ({
      data: { ...current, stop: current.stop ? { ...current.stop, notice_due: false } : undefined },
      result: undefined,
    }))
    const noticeId = randomUUID()
    attachEntries(pendingNotice, payload.agent.id, noticeId)
    return {
      ...decision,
      messages: [
        {
          id: noticeId as Parameters<Agent['inject']>[0]['id'],
          role: 'user' as const,
          source: { kind: 'symphonai-queue' as const },
          content: [
            {
              type: 'text' as const,
              text: `You stopped everything: ${await line(payload.agent.id)} Ask the person whether to resume, change, or cancel, unless their message already says.`,
            },
          ],
        },
        ...decision.messages,
      ],
    }
  })
  ctx.on('agent/created', async ({ agent }) => {
    if (ctx.agentPresets.composedPreset(agent.ctx) === 'leader' && (await store.read(agent.id)).stop?.active) {
      held.add(agent.id)
      signal(agent.id)
      ctx.symphonaiBoard.queue.hold(agent.id)
      retainPending(agent)
      park(agent)
    }
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    held.delete(agent.id)
    pendingNotice.delete(agent.id)
    pendingHeld.delete(agent.id)
    maintenance.get(agent.id)?.()
    maintenance.delete(agent.id)
  })
  ctx.effect(() => () => {
    lifetime.abort()
    for (const release of maintenance.values()) release()
  })
  return {
    track,
    questionSignal: () => lifetime.signal,
    isHeld,
    signal,
    stop,
    resume,
    keep,
    takeAcknowledged(messageId: string): readonly string[] {
      const entries = acknowledged.get(messageId)
      if (!entries) return []
      acknowledged.delete(messageId)
      return entries
    },
    async flushInto(leader: Agent, text: string) {
      flushing.add(leader.id)
      const id = randomUUID()
      attachEntries(pendingHeld, leader.id, id)
      try {
        leader.inject({
          id: id as Parameters<Agent['inject']>[0]['id'],
          role: 'user',
          source: { kind: 'symphonai-queue' },
          content: [{ type: 'text', text }],
        })
      } finally {
        flushing.delete(leader.id)
      }
    },
  }
}
export function registerStops(ctx: Context) {
  ctx.tools.register(
    defineTool({
      name: 'resume_work',
      description: 'Resume held work and deliver saved results.',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      async execute(_args, exec) {
        if (!exec.agent || ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'leader')
          throw new Error('Only the Leader resumes held work.')
        return ctx.symphonaiBoard.stops.resume(exec.agent)
      },
    }),
  )
}
