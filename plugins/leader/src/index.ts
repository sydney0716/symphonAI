/// <reference lib="esnext.disposable" />
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/cordis' {
  interface Context {
    symphonaiRouting: {
      get(exec: Pick<ToolExecution, 'agent' | 'token'>): { id: NonNullable<ToolExecution['agent']>['id']; isNew: boolean; queued?: boolean; reason?: string; target_agent?: string }
    }
  }
}

export const name = 'symphonai-leader'
export const inject = ['tools', 'agentPresets', 'agents', 'shell', 'sandbox', 'subagents', 'symphonaiBoard', 'sessionQuery']

const fileChangingTools = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
const shellTools = new Set(['bash', 'pwsh'])
const agentStartingTools = new Set(['agent', 'subagent', 'subagent_fork', 'workflow'])
const leaderPolicyMarker = Symbol('symphonai-leader-read-only')
const delegateReason = 'SymphonAI Leaders, Explorers and Reviewers use read-only shells.'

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

export function apply(ctx: Context): void {
  type Role = 'implementer' | 'explorer' | 'reviewer'
  const roleSettings = () => (ctx.get('symphonaiBoard') as { roles: { settings(): Record<Role, { limit: number }> } }).roles.settings()
  type Session = NonNullable<ToolExecution['agent']>['session']
  type Child = {
    readonly id: NonNullable<ToolExecution['agent']>['id']
    readonly mode?: string
    readonly label?: string
  }
  type Reservation = { queued?: boolean; reason?: string; target_agent?: string; role: Role; id: Child['id']; isNew: boolean; seenRunning: boolean; delivered: boolean; release?: () => void }
  type TeamState = { pending: Map<ToolExecution['token'], Reservation>; tail: Promise<void> }
  const teams = new WeakMap<Session, TeamState>()
  const claims = new Map<Child['id'], Reservation>()
  const idleSince = new Map<Child['id'], number>()
  const running = new Set<Child['id']>()
  const forget = (team: TeamState, token: ToolExecution['token'], reservation: Reservation) => {
    team.pending.delete(token)
    if (claims.get(reservation.id) === reservation) claims.delete(reservation.id)
  }
  ctx.provide('symphonaiRouting', {
    get(exec) {
      const chosen = exec.agent === undefined ? undefined : teams.get(exec.agent.session)?.pending.get(exec.token)
      if (chosen === undefined) throw new Error('No Leader routing reservation exists for this spec.')
      return { id: chosen.id, isNew: chosen.isNew, queued: chosen.queued, reason: chosen.reason, target_agent: chosen.target_agent }
    },
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running') {
      running.add(agent.id)
      const claim = claims.get(agent.id)
      if (claim !== undefined) claim.seenRunning = true
    } else if (running.delete(agent.id)) idleSince.set(agent.id, Date.now())
  })
  ctx.on('agent/disposed', ({ agent }) => {
    for (const [token, reservation] of teams.get(agent.session)?.pending ?? []) {
      reservation.release?.()
      forget(teams.get(agent.session)!, token, reservation)
    }
    teams.delete(agent.session)
    running.delete(agent.id)
    idleSince.delete(agent.id)
  })

  ctx.on('tools/result', (exec, result) => {
    if (exec.agent === undefined) return
    const team = teams.get(exec.agent.session)
    const reservation = team?.pending.get(exec.token)
    if (team === undefined || reservation === undefined) return
    reservation.release?.()
    reservation.release = undefined
    if (reservation.queued || result.isError && !reservation.delivered && !reservation.seenRunning) forget(team, exec.token, reservation)
  })
  // Keep admission serialized through delivery, but never through the child's
  // work or the ordered batch result commits. Successful claims bridge the
  // delay before the target becomes running (and before new catalog rows).
  ctx.on('tools/execute', async (exec, next) => {
    const team = exec.agent === undefined ? undefined : teams.get(exec.agent.session)
    const reservation = team?.pending.get(exec.token)
    try {
      const result = await next()
      const value = result.isError ? undefined : result.value
      if(team&&reservation&&value&&typeof value==='object'&&!Array.isArray(value)&&(value.kind==='queued'||value.kind==='stopped'))forget(team,exec.token,reservation)
      if (reservation !== undefined && value !== null && typeof value === 'object'
        && !Array.isArray(value) && typeof value.subagentId === 'string') {
        if (value.subagentId !== reservation.id) throw new Error('Spec delivery disagreed with its routing reservation.')
        reservation.delivered = true
      }
      if (team !== undefined && reservation !== undefined && result.isError && !reservation.seenRunning && !reservation.delivered) forget(team, exec.token, reservation)
      return result
    } catch (error) {
      if (team !== undefined && reservation !== undefined && !reservation.seenRunning && !reservation.delivered) forget(team, exec.token, reservation)
      throw error
    } finally {
      reservation?.release?.()
      if (reservation !== undefined) reservation.release = undefined
      if (team && reservation?.queued) forget(team, exec.token, reservation)
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    if (exec.name !== 'agent' || agent === undefined
      || ctx.agentPresets.composedPreset(agent.ctx) !== 'leader') return next()
    const mode = (ctx.agentPresets.serviceFor(agent, 'planMode' as string & keyof Context) as { get(caller: typeof agent): { active: boolean; pending?: boolean } }).get(agent)
    // Approval selects off before a loop queues drafts in this same turn.
    if ((fields(exec.arguments).role ?? 'implementer') === 'implementer' && (mode.pending ?? mode.active)) return { kind: 'deny', reason: 'Plan mode is on: propose the plan with propose_plan. Work starts when the person approves it.' }
    if (fields(exec.arguments).follows === undefined) return { kind: 'deny', reason: 'follows is required: use new, or the id of the spec this continues (for example S2).' }
    let team = teams.get(agent.session)
    if (team === undefined) {
      team = { pending: new Map(), tail: Promise.resolve() }
      teams.set(agent.session, team)
    }
    const previous = team.tail
    let release!: () => void
    team.tail = new Promise<void>(resolve => { release = resolve })
    await previous
    let reserved = false
    try {
      exec.signal.throwIfAborted()
      const sessionQuery=ctx.get('sessionQuery') as {observeSession(id:Child['id'],options:{signal:AbortSignal}):Promise<Disposable & {projections?:{values:{subagentCatalog?:readonly Child[]}}}>}
      const args = fields(exec.arguments)
      const boardQueue = ctx.get('symphonaiBoard') as { queue: { forced(callId: string): unknown; current(callId: string): { work_id: string } | undefined } }
      const stopped=(ctx.get('symphonaiBoard') as {stops:{isHeld(root:string):boolean}}).stops.isHeld(agent.id)
      const forced=boardQueue.queue.forced(exec.callId) as {continuing?:boolean;immediate?:boolean}|undefined
      const pendingItem = (boardQueue.queue.current(exec.callId) ?? (forced?.continuing&&forced.immediate?{work_id:'',entry:{continuing:true,follows:args.follows}}:undefined)) as {work_id:string;entry?:{continuing?:boolean;follows?:string}}|undefined
      const wait = async (reason: string, target_agent?: string) => {
        const reservation: Reservation = { role: (args.role ?? 'implementer') as Role, id: agent.id, isNew: false, seenRunning: false, delivered: false, queued: true, reason, target_agent, release }
        team!.pending.set(exec.token, reservation); reserved = true
        const decision = await next()
        if (decision.kind === 'deny' || decision.kind === 'cancel') { release(); forget(team!, exec.token, reservation) }
        return decision
      }

      if (args.draft !== undefined && (typeof args.draft !== 'string' || args.follows !== 'new' || (args.role !== undefined && args.role !== 'implementer'))) return { kind: 'deny', reason: 'Send a draft as new Implementer work, with follows set to new.' }
      const draft = args.draft === undefined ? undefined : await (ctx.get('symphonaiBoard') as { plans: { resolve(root: string, id: string, reserved?: string): Promise<{ agent_id?: string; wait_reason?: string }> } }).plans.resolve(agent.id, args.draft as string, pendingItem?.work_id)
      const role = (args.role ?? 'implementer') as Role
      const limits = roleSettings()
      if (role !== 'implementer' && role !== 'explorer' && role !== 'reviewer') return { kind: 'deny', reason: 'Unknown agent role.' }
      const limit = limits[role].limit
      using observation=await sessionQuery.observeSession(agent.id,{signal:exec.signal})
      const catalog=observation.projections?.values.subagentCatalog
      if(catalog===undefined)throw new Error('The direct-child catalog is unavailable.')
      const all = catalog.filter(child => child.mode === 'continuable')
      const roster = all.filter(child => (ctx.agents.get(child.id) === undefined ? child.label?.toLowerCase().startsWith(role) : ctx.agentPresets.composedPreset(ctx.agents.get(child.id)!.ctx) === role))
      const known = new Set(roster.map(child => child.id))
      for (const [token, claim] of team.pending) {
        if (known.has(claim.id) && (claim.seenRunning || ctx.agents.get(claim.id)?.status === 'running')) forget(team, token, claim)
      }
      const recoveryStore=ctx.get('symphonaiBoard') as {store:{read(id:string):Promise<{agents:{id:string;role?:string;entries:{stopped?:boolean;loop_id?:string;spec_id?:string;spec?:unknown;report?:unknown;error?:string;stop_reason?:string}[]}[];loops?:{id:string;state:string;cancel_requested?:boolean}[];queue?:{state:string;target_agent?:string;entry:{continuing?:boolean;follows?:string}}[]}>}}
      const durable=await recoveryStore.store.read(agent.id)
      const unfinished=new Set(durable.agents.filter(owner=>{const entry=owner.entries.at(-1);return entry?.spec&&!(entry.loop_id&&durable.loops?.some(loop=>loop.id===entry.loop_id&&(loop.cancel_requested||['kept','discarded','cancelled'].includes(loop.state))))&&!entry.report&&!entry.error&&!entry.stop_reason&&!(pendingItem?.entry?.continuing&&pendingItem.entry.follows===entry.spec_id)}).map(owner=>owner.id))
      for(const item of durable.queue??[])if(item.state==='queued'&&item.entry.continuing&&item.target_agent&&!(pendingItem?.entry?.continuing&&pendingItem.entry.follows===item.entry.follows))unfinished.add(item.target_agent)
      const checkingBoard=ctx.get('symphonaiBoard') as {loops:{decisions:{isCheckingAgent(id:string):boolean}}}
      const busy = (id: Child['id']) => ctx.agents.get(id)?.status === 'running' || claims.has(id) || unfinished.has(id) || checkingBoard.loops.decisions.isCheckingAgent(id)
      const active = new Set([...roster.filter(child => busy(child.id)).map(child => child.id), ...[...team.pending.values()].filter(claim => claim.role === role).map(claim => claim.id)])

      const members = roster.map(child => `${child.id} (${JSON.stringify(child.label)}) [${busy(child.id) ? 'busy' : 'idle'}]`).join(', ') || 'none'
      let id: Child['id'] | undefined
      let resumeNew=false
      let requested = args.agent_id ?? draft?.agent_id
      if (draft?.agent_id && args.agent_id !== undefined && args.agent_id !== draft.agent_id) return { kind: 'deny', reason: 'agent_id must match the approved draft.' }
      if (args.follows !== 'new') {
        const board = ctx.get('symphonaiBoard') as { store: { read(id: string): Promise<{ queue?: readonly { work_id: string; role: string; state: string; target_agent?: string }[]; agents: readonly { id: string; role?: string; entries: readonly { spec_id?: string; question_id?: string; review_id?: string; plan_id?: string }[] }[] }> } } | undefined
        if (board === undefined) return { kind: 'deny', reason: 'The spec store is unavailable; the follow-up cannot be routed.' }
        const saved = await board.store.read(agent.id)
        const owner = typeof args.follows === 'string' ? saved.agents.find(owner => owner.entries.some(entry => (entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id) === args.follows)) : undefined
        if (owner === undefined) {
          const pending = saved.queue?.find(item => item.work_id === args.follows && item.state === 'queued')
          if (pending) {
            if (pending.role !== role || requested !== undefined && requested !== pending.target_agent) return { kind: 'deny', reason: 'The queued parent must keep its role and eventual owner; omit agent_id.' }
            return wait(`for the agent assigned to ${String(args.follows)}, its owner`, pending.target_agent)
          }
          const ids = saved.agents.flatMap(owner => owner.entries.flatMap(entry => (entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id) ? [entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id] : []))
          return { kind: 'deny', reason: `Unknown spec ${String(args.follows)}. Use new or one of the spec ids: ${ids.join(', ') || 'none'}.` }
        }
        if ((owner.role ?? 'implementer') !== role) return { kind: 'deny', reason: `Work ${String(args.follows)} belongs to role ${owner.role ?? 'implementer'}; use that role for its follow-up.` }
        if (requested !== undefined && requested !== owner.id) return { kind: 'deny', reason: `Spec ${String(args.follows)} belongs to agent ${owner.id}; agent_id must name the same agent.` }
        requested = owner.id
      }
      if (requested !== undefined) {
        const target = roster.find(child => child.id === requested)
        if(target===undefined){
          const savedOwner=durable.agents.find(owner=>owner.id===requested),interrupted=savedOwner?.entries.at(-1)
          if((savedOwner?.role??'implementer')!==role||!interrupted?.stopped||!interrupted.spec||interrupted.report)return {kind:'deny',reason:`Unknown or unavailable agent. Your agents: ${members}.`}
          id=requested as Child['id']
          const query=ctx.get('sessionQuery') as {readSession(id:Child['id']):Promise<unknown>}
          try{await query.readSession(id)}catch{resumeNew=true}
        }else{
          if (busy(target.id)) {
            if(stopped)return wait('for resume',target.id)
            if (args.follows !== 'new') return wait(`for agent ${target.label ?? target.id}, the owner of ${String(args.follows)}`, target.id)
            if (active.size >= limit) return wait(`for a free ${role}`, target.id)
            return wait(`for agent ${target.label ?? target.id} to finish`,target.id)
          }
          id = target.id
        }
      } else {
        const idle = roster.filter(child => !busy(child.id))
        // Restore idle ordering from public, read-only session history after a
        // restart; subsequent live transitions update the process-local cache.
        const query = ctx.get('sessionQuery') as { readSession(id: Child['id']): Promise<{ session: { createdAt: number }; events: readonly { type: string; time: number }[] }> }
        await Promise.all(idle.map(async child => {
          if (!idleSince.has(child.id)) {
            const history = await query.readSession(child.id)
            idleSince.set(child.id, history.events.findLast(event => event.type === 'turn/end')?.time ?? history.session.createdAt)
          }
        }))
        idle.sort((a, b) => idleSince.get(a.id)! - idleSince.get(b.id)! || a.id.localeCompare(b.id))
        id = idle.find(child => !busy(child.id))?.id
      }
      if (draft?.wait_reason) return wait(draft.wait_reason, typeof requested === 'string' ? requested : undefined)
      if (active.size >= limit) return wait(`for a free ${role}`, typeof requested === 'string' ? requested : undefined)
      if(stopped)return wait('for resume',typeof requested==='string'?requested:undefined)
      if (forced&&!forced.immediate) return wait('for loop delivery', typeof requested === 'string' ? requested : undefined)
      const isNew = id === undefined || resumeNew
      if (isNew) {
        const occupied = new Set([...known, ...[...team.pending.values()].filter(claim => claim.isNew && claim.role === role).map(claim => claim.id)])
        if (occupied.size >= limit) return wait(`for a free ${role}`)
        id ??= `agent-${(globalThis as typeof globalThis & { crypto: { randomUUID(): string } }).crypto.randomUUID()}` as Child['id']
      }
      const reservation: Reservation = { role, id: id!, isNew, seenRunning: false, delivered: false, release }
      team.pending.set(exec.token, reservation)
      claims.set(reservation.id, reservation)
      reserved = true
      const decision = await next()
      if (decision.kind === 'deny' || decision.kind === 'cancel') { release(); forget(team, exec.token, reservation) }
      return decision
    } catch (error) {
      const reservation = team.pending.get(exec.token)
      if (reservation !== undefined) { reservation.release?.(); forget(team, exec.token, reservation) }
      throw error
    } finally {
      if (!reserved) release()
    }
  })
  // The shell DTO carries the calling session, even for background jobs.
  // Resolve the live Agent's composition, never its parent or saved mode.
  const isReadOnlyPolicy = (value: unknown): boolean => {
    if (value === undefined) return false
    const policy = fields(value)
    if (Reflect.get(policy, leaderPolicyMarker) === true) return true
    if (typeof policy.sessionId !== 'string') return false
    const agent = ctx.agents.get(policy.sessionId as Parameters<typeof ctx.agents.get>[0])
    return agent !== undefined && ['leader', 'explorer', 'reviewer'].includes(ctx.agentPresets.composedPreset(agent.ctx) ?? '')
  }

  ctx.tools.guard(exec => {
    if (exec.agent === undefined) return
    const preset = ctx.agentPresets.composedPreset(exec.agent.ctx)
    if ((preset === 'implementer' || preset === 'explorer' || preset === 'reviewer') && agentStartingTools.has(exec.name)) {
      return 'Only the SymphonAI leader starts agents; work agents carry out delegated work.'
    }
    if (preset === 'leader' && exec.name === 'exit_plan_mode') return "Use propose_plan for plans."
    if (preset !== 'leader' && preset !== 'explorer' && preset !== 'reviewer') return
    if (fileChangingTools.has(exec.name)) return `${delegateReason} It cannot edit files.`
    if (agentStartingTools.has(exec.name) && exec.name !== 'agent') {
      return 'The SymphonAI leader starts work agents only through agent.'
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
          return isReadOnlyPolicy(fields(spec).sandboxPolicy) ? readOnlySpec(spec) : spec
        },
        execute: (call, spec) => {
          if (!isReadOnlyPolicy(fields(spec).sandboxPolicy)) return call(spec)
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
          const requireFull = isReadOnlyPolicy(args[1])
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
