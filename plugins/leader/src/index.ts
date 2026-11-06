import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

export const name = 'symphonai-leader'
export const inject = ['tools', 'agentPresets', 'agents', 'shell', 'sandbox', 'subagents']

const fileChangingTools = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
const shellTools = new Set(['bash', 'pwsh'])
const agentStartingTools = new Set(['agent', 'subagent', 'subagent_fork', 'workflow'])
const leaderPolicyMarker = Symbol('symphonai-leader-read-only')
const delegateReason = 'The SymphonAI leader delegates changes to an implementer.'

type Fields = Record<string, unknown>
type Method = (...args: unknown[]) => unknown

function fields(value: unknown): Fields {
  if (value === null || typeof value !== 'object') throw new Error(`${delegateReason} Invalid shell confinement input.`)
  return value as Fields
}

/** Preserve policy identity fields but never grant a writable root or an explicit wider mode. */
function readOnlySpec(value: unknown): Fields {
  const spec = fields(value)
  const policy = fields(spec.sandboxPolicy)
  if (typeof policy.workspaceRoot !== 'string') throw new Error(`${delegateReason} Missing shell confinement policy.`)
  return { ...spec, sandboxPolicy: { ...policy, mode: 'read-only', additionalWritableRoots: [], [leaderPolicyMarker]: true } }
}

/** Wrap service reads without changing a Host service, its config, or session history. */
function wrap(service: object, methods: Record<string, (call: Method, ...args: unknown[]) => unknown>): object {
  return new Proxy(service, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      const intercept = typeof property === 'string' && Object.hasOwn(methods, property) ? methods[property] : undefined
      if (intercept === undefined || typeof value !== 'function') return value
      return (...args: unknown[]) => intercept((...input) => Reflect.apply(value, target, input), ...args)
    },
  })
}

export interface Config {
  maxImplementers?: number
}

export function apply(ctx: Context, config: Config = {}): void {
  const maxImplementers = config.maxImplementers ?? 3
  if (!Number.isSafeInteger(maxImplementers) || maxImplementers < 1) {
    throw new Error('symphonai-leader: maxImplementers must be a positive safe integer')
  }
  type Session = NonNullable<ToolExecution['agent']>['session']
  type Child = {
    readonly id: NonNullable<ToolExecution['agent']>['id']
    readonly mode?: string
    readonly label?: string
  }
  type ReuseState = {
    response: object
    idleReason?: string | null
    refusal?: { response: object; reason: string }
  }
  type Reservation = { id?: Child['id']; label: string; callId: string; release?: () => void }
  type TeamState = {
    pending: Map<ToolExecution['token'], Reservation>
    tail: Promise<void>
  }
  const reuse = new WeakMap<Session, ReuseState>()
  const teams = new WeakMap<Session, TeamState>()

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      reuse.delete(session)
    } else if (event.type === 'step/start') {
      const state = reuse.get(session)
      if (state !== undefined) {
        state.response = event
        state.idleReason = undefined
      }
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    reuse.delete(agent.session)
    for (const reservation of teams.get(agent.session)?.pending.values() ?? []) reservation.release?.()
    teams.delete(agent.session)
  })

  // Observe the final outcome, including denials by later policies/guards and
  // errors before the body starts. Successful starts bridge catalog visibility.
  ctx.on('tools/result', (exec, result) => {
    if (exec.agent === undefined) return
    const pending = teams.get(exec.agent.session)?.pending
    const reservation = pending?.get(exec.token)
    if (reservation === undefined) return
    reservation.release?.()
    reservation.release = undefined
    if (result.isError) {
      // A later policy can reject a result after a child actually started.
      // Keep an already returned identity until the catalog accounts for it.
      if (reservation.id === undefined) pending?.delete(exec.token)
    } else {
      const value = result.value
      if (value !== null && typeof value === 'object' && !Array.isArray(value)
        && typeof value.subagentId === 'string') {
        reservation.id = value.subagentId as Child['id']
      } else if (reservation.id === undefined) {
        pending?.delete(exec.token)
      }
    }
  })

  // Release admission after the start body settles, rather than waiting for
  // ordered tools/result commits (which would deadlock a parallel batch's
  // preparation). Record the child id before another catalog read can run.
  ctx.on('tools/execute', async (exec, next) => {
    const reservation = exec.agent === undefined ? undefined
      : teams.get(exec.agent.session)?.pending.get(exec.token)
    try {
      const result = await next()
      const value = result.isError ? undefined : result.value
      if (reservation !== undefined && value !== null && typeof value === 'object'
        && !Array.isArray(value) && typeof value.subagentId === 'string') {
        reservation.id = value.subagentId as Child['id']
      }
      return result
    } finally {
      reservation?.release?.()
      if (reservation !== undefined) reservation.release = undefined
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    if (exec.name !== 'agent' || agent === undefined
      || ctx.agentPresets.composedPreset(agent.ctx) !== 'leader') return next()

    let state = reuse.get(agent.session)
    if (state === undefined) {
      state = { response: {} }
      reuse.set(agent.session, state)
    }
    let team = teams.get(agent.session)
    if (team === undefined) {
      team = { pending: new Map(), tail: Promise.resolve() }
      teams.set(agent.session, team)
    }
    // Serialize admission through the start body, not the child's work. This
    // avoids counting a newly cataloged child and its unidentified start twice.
    const previous = team.tail
    let release!: () => void
    team.tail = new Promise<void>(resolve => { release = resolve })
    await previous
    let reason: string | undefined
    let reserved = false
    try {
      let children: readonly Child[] | undefined
      try {
        const subagents = ctx.get('subagents') as {
          listChildren(id: Child['id'], signal: AbortSignal): Promise<readonly Child[]>
        }
        children = await subagents.listChildren(agent.id, exec.signal)
      } catch {
        // Catalog failure preserves 01bF2's fail-open behavior; Harness's
        // capacity policy remains the backstop. No reservation is acquired.
      }
      if (children !== undefined) {
        const roster = children.filter(child => child.mode === 'continuable')
        const known = new Set(roster.map(child => child.id))
        for (const [token, reservation] of team.pending) {
          if (reservation.id !== undefined && known.has(reservation.id)) team.pending.delete(token)
        }
        const inactive = roster.filter(child => ctx.agents.get(child.id)?.status !== 'running')
        if (roster.length + team.pending.size >= maxImplementers) {
          const members = roster.map(child => `${child.id} (${JSON.stringify(child.label)}) [${ctx.agents.get(child.id)?.status === 'running' ? 'running' : 'inactive'}]`)
          for (const reservation of team.pending.values()) {
            members.push(`${reservation.id ?? `pending call ${reservation.callId}`} (${JSON.stringify(reservation.label)}) [starting]`)
          }
          reason = `Your team is full (maximum ${maxImplementers} implementers): ${members.join(', ')}. `
            + (inactive.length > 0
              ? 'Send this work to an inactive agent with send_message. For unrelated work, say plainly in the message that this is a new task, unrelated to its earlier work.'
              : 'Wait: you will be told when an agent finishes, then send it this work with send_message.')
        } else if (state.refusal?.response === state.response) {
          reason = state.refusal.reason
        } else if (state.refusal === undefined) {
          // Preserve a response-wide reuse decision, while capacity is always
          // rechecked per call. A later response may override reuse, never cap.
          if (state.idleReason === undefined) state.idleReason = inactive.length === 0 ? null
            : 'You have inactive agents: '
              + inactive.map(child => `${child.id} (${JSON.stringify(child.label)})`).join(', ')
              + '. Send follow-up work to one of these with send_message, or, if this work is unrelated to all of them, call agent again in a later response.'
          if (state.idleReason !== null) {
            reason = state.idleReason
            state.refusal = { response: state.response, reason }
          }
        }
        if (reason === undefined) {
          const args = fields(exec.arguments)
          team.pending.set(exec.token, {
            label: typeof args.description === 'string' ? args.description : 'Implementer',
            callId: exec.callId,
            release,
          })
          reserved = true
        }
      }
    } finally {
      if (!reserved) release()
    }
    if (reason !== undefined) return { kind: 'deny', reason }
    try {
      return await next()
    } catch (error) {
      team.pending.get(exec.token)?.release?.()
      team.pending.delete(exec.token)
      throw error
    }
  })
  // The shell DTO carries the calling session, even for background jobs.
  // Resolve the live Agent's composition, never its parent or saved mode.
  const isLeaderPolicy = (value: unknown): boolean => {
    if (value === undefined) return false
    const policy = fields(value)
    if (Reflect.get(policy, leaderPolicyMarker) === true) return true
    if (typeof policy.sessionId !== 'string') return false
    const agent = ctx.agents.get(policy.sessionId as Parameters<typeof ctx.agents.get>[0])
    return agent !== undefined && ctx.agentPresets.composedPreset(agent.ctx) === 'leader'
  }

  ctx.tools.guard(exec => {
    if (exec.agent === undefined) return
    const preset = ctx.agentPresets.composedPreset(exec.agent.ctx)
    if (preset === 'implementer' && agentStartingTools.has(exec.name)) {
      return 'Only the SymphonAI leader starts agents; implementers carry out delegated work.'
    }
    if (preset !== 'leader') return
    if (fileChangingTools.has(exec.name)) return `${delegateReason} It cannot edit files.`
    if (agentStartingTools.has(exec.name) && exec.name !== 'agent') {
      return 'The SymphonAI leader starts implementers only through agent.'
    }
    if (shellTools.has(exec.name)) {
      if (fields(ctx.get('shell')).sandboxMode === undefined) return `${delegateReason} Refusing a shell without confinement.`
      const args = fields(exec.arguments)
      if (args.sandbox_permissions !== undefined && args.sandbox_permissions !== 'read-only') {
        return `${delegateReason} Its shell cannot request wider access than read-only.`
      }
    }
  })

  // Cordis's service-read waterfall returns adapters to consumers. The stock
  // shell reads ctx.sandbox during preparation, before it spawns a process.
  ctx.on('internal/get', (_context, name, _error, next) => {
    const service: unknown = next()
    if (service === null || typeof service !== 'object') return service
    if (name === 'shell') {
      return wrap(service, {
        resolve: (call, request) => {
          const spec = call(request)
          return isLeaderPolicy(fields(spec).sandboxPolicy) ? readOnlySpec(spec) : spec
        },
        execute: (call, spec) => {
          if (!isLeaderPolicy(fields(spec).sandboxPolicy)) return call(spec)
          if (Reflect.get(service, 'sandboxMode') === undefined) {
            throw new Error(`${delegateReason} Refusing a shell without confinement.`)
          }
          return call(readOnlySpec(spec))
        },
      })
    }
    if (name === 'sandbox') {
      return wrap(service, {
        confine: async (call, ...args) => {
          const requireFull = isLeaderPolicy(args[1])
          const confined = await call(...args)
          if (requireFull && fields(confined).enforcement !== 'full') {
            throw new Error(`${delegateReason} Refusing incomplete read-only shell confinement.`)
          }
          return confined
        },
      })
    }
    return service
  })
}
