/// <reference lib="esnext.disposable" />
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/cordis' {
  interface Context {
    symphonaiRouting: {
      get(exec: Pick<ToolExecution, 'agent' | 'token'>): { id: NonNullable<ToolExecution['agent']>['id']; isNew: boolean; replaces?: string; slot?: number; queued?: boolean; reason?: string; target_agent?: string }
    }
  }
}

export const name = 'symphonai-leader'
export const inject = ['tools', 'agentPresets', 'agents', 'subagents', 'symphonaiBoard', 'sessionQuery']

const agentStartingTools = new Set(['agent', 'subagent', 'subagent_fork', 'workflow'])

type Fields = Record<string, unknown>

export function apply(ctx: Context): void {
  type Role = 'implementer'
  type RoutingAgent = NonNullable<ToolExecution['agent']>
  type Session = RoutingAgent['session']
  type Child = {
    readonly id: RoutingAgent['id']
    readonly mode?: string
    readonly label?: string
  }
  type Continuation = { continuing?: boolean; follows?: string }
  type SavedEntry = {
    stopped?: boolean
    batch_id?: string
    spec_id?: string
    plan_id?: string
    spec?: unknown
    report?: unknown
    error?: string
    stop_reason?: string
  }
  type SlotModel = '' | { provider: string; model: string }
  interface RoutingBoard {
    roles: {
      settings(): Record<Role, { limit: number }>
      slotNumber(agent: { number?: number; label?: string }, index: number): number
      slotModels(root: string, snapshot?: unknown): Promise<Record<string, SlotModel>>
    }
    queue: {
      forced(callId: string): { continuing?: boolean; immediate?: boolean } | undefined
      current(callId: string): { work_id: string; entry: Continuation } | undefined
    }
    stops: { isHeld(root: string): boolean }
    plans: { resolve(root: string, id: string, reserved?: string): Promise<void> }
    store: {
      read(root: string): Promise<{
        slot_models?: Record<string, SlotModel>
        agents: { id: string; role?: string; label: string; number?: number; replaced_by?: string; model?: { provider: string; model: string }; entries: SavedEntry[] }[]
        phaseRuns?: { batch_id: string; state: string; cancel_requested?: boolean }[]
        queue?: { work_id: string; role: string; state: string; target_agent?: string; entry: Continuation }[]
      }>
    }
    phaseRuns: { decisions: { isCheckingAgent(id: string): boolean } }
  }
  type History = { session: { createdAt: number }; events: readonly {
    type: string
    time: number
    data?: { usage?: { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } }
  }[] }
  interface RoutingSessions {
    observeSession(id: Child['id'], options: { signal: AbortSignal }): Promise<Disposable & {
      projections?: { values: { subagentCatalog?: readonly Child[] } }
    }>
    readSession(id: Child['id']): Promise<History>
  }
  const board = () => ctx.get('symphonaiBoard') as RoutingBoard | undefined
  const sessions = () => ctx.get('sessionQuery') as RoutingSessions
  type Reservation = ReturnType<Context['symphonaiRouting']['get']> & { role: Role; seenRunning: boolean; delivered: boolean; release?: () => void }
  type TeamState = { pending: Map<ToolExecution['token'], Reservation>; tail: Promise<void> }
  const teams = new WeakMap<Session, TeamState>()
  const malformedRetries = new WeakMap<Session, { turn: number; step: number; count: number }>()
  const claims = new Map<Child['id'], Reservation>()
  const idleSince = new Map<Child['id'], number>()
  const running = new Set<Child['id']>()
  // Recheck the dsh-agent request-error hook on every Harness upgrade.
  ctx.on('agent/request-error', async ({ agent, turn, step, failure, retryPolicy, signal }, next) => {
    if (failure.code !== 'MALFORMED_RESPONSE' ||
        !['leader', 'implementer'].includes(ctx.agentPresets.composedPreset(agent.ctx) ?? '') ||
        retryPolicy?.mode === 'always' || retryPolicy?.retryableCodes.includes(failure.code)) return next()
    if (signal.aborted) return
    const previous = malformedRetries.get(agent.session)
    const count = previous?.turn === turn && previous.step === step ? previous.count : 0
    if (count >= 2) return
    malformedRetries.set(agent.session, { turn, step, count: count + 1 })
    return { kind: 'retry' }
  })
  const forget = (team: TeamState, token: ToolExecution['token'], reservation: Reservation) => {
    team.pending.delete(token)
    if (claims.get(reservation.id) === reservation) claims.delete(reservation.id)
  }
  ctx.provide('symphonaiRouting', {
    get(exec) {
      const chosen = exec.agent === undefined ? undefined : teams.get(exec.agent.session)?.pending.get(exec.token)
      if (chosen === undefined) throw new Error('No Leader routing reservation exists for this spec.')
      return { id: chosen.id, isNew: chosen.isNew, replaces: chosen.replaces, slot: chosen.slot, queued: chosen.queued, reason: chosen.reason, target_agent: chosen.target_agent }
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

  function admissionRefusal(agent: RoutingAgent, args: Fields): string | undefined {
    const mode = (ctx.agentPresets.serviceFor(agent, 'planMode' as string & keyof Context) as {
      get(caller: RoutingAgent): { active: boolean; pending?: boolean }
    }).get(agent)
    // Approval selects off before a phase queues drafts in this same turn.
    if (mode.pending ?? mode.active) {
      return 'Plan mode is on: propose the plan with propose_plan. Work starts when the person approves it.'
    }
    if (args.follows === undefined) {
      return 'follows is required: use new, or the id of the spec this continues (for example S2).'
    }
  }

  function unfinishedAgents(saved: Awaited<ReturnType<RoutingBoard['store']['read']>>, current?: Continuation) {
    const isCurrent = (follows?: string) => current?.continuing && current.follows === follows
    const unfinished = new Set(saved.agents.filter(owner => {
      const entry = owner.entries.at(-1)
      if (!entry?.spec || entry.report || entry.error || entry.stop_reason || isCurrent(entry.spec_id)) return false
      const phaseRun = saved.phaseRuns?.find(run => run.batch_id === entry.batch_id)
      if (!phaseRun) return !/\/phase-P[1-9]\d*$/u.test(entry.batch_id ?? '')
      return !(phaseRun.cancel_requested || ['kept', 'discarded', 'cancelled'].includes(phaseRun.state))
    }).map(owner => owner.id))
    for (const item of saved.queue ?? []) {
      if (item.state === 'queued' && item.entry.continuing && item.target_agent && !isCurrent(item.entry.follows)) {
        unfinished.add(item.target_agent)
      }
    }
    return unfinished
  }

  const workId = (entry: SavedEntry) => entry.spec_id ?? entry.plan_id
  function followUpOwner(saved: Awaited<ReturnType<RoutingBoard['store']['read']>>, follows: unknown, requested: unknown) {
    const owner = typeof follows === 'string'
      ? saved.agents.find(owner => owner.entries.some(entry => workId(entry) === follows))
      : undefined
    if (!owner) {
      const pending = saved.queue?.find(item => item.work_id === follows && item.state === 'queued')
      if (pending) {
        if (pending.role !== 'implementer' || requested !== undefined && requested !== pending.target_agent) {
          return { deny: 'The queued parent must keep its role and eventual owner; omit agent_id.' }
        }
        return { wait: `for the agent assigned to ${String(follows)}, its owner`, target: pending.target_agent }
      }
      const ids = saved.agents.flatMap(owner => owner.entries.map(workId).filter(Boolean))
      return { deny: `Unknown spec ${String(follows)}. Use new or one of the spec ids: ${ids.join(', ') || 'none'}.` }
    }
    if ((owner.role ?? 'implementer') !== 'implementer') {
      return { deny: `Work ${String(follows)} cannot be continued.` }
    }
    const lineage = new Set([owner.id])
    let target = owner
    while (target.replaced_by && !lineage.has(target.replaced_by)) {
      const replacement = saved.agents.find(agent => agent.id === target.replaced_by)
      if (!replacement) break
      target = replacement
      lineage.add(target.id)
    }
    if (requested !== undefined && (typeof requested !== 'string' || !lineage.has(requested))) {
      return { deny: `Spec ${String(follows)} belongs to agent ${owner.id}; agent_id must name the same agent.` }
    }
    return { target: target.id }
  }

  const lastIdle = (id: Child['id'], history: History) =>
    idleSince.get(id) ?? history.events.findLast(event => event.type === 'turn/end')?.time ?? history.session.createdAt

  async function chooseIdle(roster: readonly Child[], busy: (id: Child['id']) => boolean) {
    const idle = roster.filter(child => !busy(child.id))
    // Restore idle ordering from public session history after a restart.
    const query = sessions()
    await Promise.all(idle.map(async child => {
      if (!idleSince.has(child.id)) {
        const history = await query.readSession(child.id)
        idleSince.set(child.id, lastIdle(child.id, history))
      }
    }))
    idle.sort((a, b) => idleSince.get(a.id)! - idleSince.get(b.id)! || a.id.localeCompare(b.id))
    return idle.find(child => !busy(child.id))?.id
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    if (exec.name !== 'agent' || agent === undefined
      || ctx.agentPresets.composedPreset(agent.ctx) !== 'leader') return next()
    if (exec.arguments === null || typeof exec.arguments !== 'object') throw new Error('Invalid agent arguments.')
    const args = exec.arguments as Fields
    const role: Role = 'implementer'
    const refusal = admissionRefusal(agent, args)
    if (refusal) return { kind: 'deny', reason: refusal }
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
    const routeTeam = team
    const reserve = async (reservation: Reservation) => {
      routeTeam.pending.set(exec.token, reservation)
      if (!reservation.queued) claims.set(reservation.id, reservation)
      reserved = true
      const decision = await next()
      if (decision.kind === 'deny' || decision.kind === 'cancel') {
        release()
        forget(routeTeam, exec.token, reservation)
      }
      return decision
    }
    const wait = (role: Role, reason: string, target_agent?: string) => reserve({
      role, id: agent.id, isNew: false, seenRunning: false, delivered: false, queued: true, reason, target_agent, release,
    })

    try {
      exec.signal.throwIfAborted()
      const service = board()!
      const saved = await service.store.read(agent.id)
      const limit = service.roles.settings()[role].limit
      const slotModels = await service.roles.slotModels(agent.id, saved)
      const enabledSlots = Array.from({ length: limit }, (_, index) => index + 1).filter(slot => slotModels[String(slot)] !== '')
      if (enabledSlots.length === 0) {
        return { kind: 'deny', reason: 'Every Implementer slot is set to None. Ask the person to choose a model in the Agents panel.' }
      }
      const stopped = service.stops.isHeld(agent.id)
      const forced = service.queue.forced(exec.callId)
      const pendingItem = service.queue.current(exec.callId) ??
        (forced?.continuing && forced.immediate ? { work_id: '', entry: { continuing: true, follows: args.follows as string } } : undefined)
      if (args.draft !== undefined && (typeof args.draft !== 'string' || args.follows !== 'new')) {
        return { kind: 'deny', reason: 'Send a draft as new Implementer work, with follows set to new.' }
      }
      if (args.draft !== undefined) await service.plans.resolve(agent.id, args.draft as string, pendingItem?.work_id)
      const choice = args.follow_up
      if (choice !== undefined && (args.follows === 'new' || choice !== 'continue' && choice !== 'fresh')) {
        return { kind: 'deny', reason: 'Use follow_up with a parent work ID and choose continue or fresh.' }
      }
      using observation = await sessions().observeSession(agent.id, { signal: exec.signal })
      const catalog = observation.projections?.values.subagentCatalog
      if (catalog === undefined) throw new Error('The direct-child catalog is unavailable.')
      const replaced = new Set(saved.agents.filter(agent => agent.replaced_by).map(agent => agent.id))
      const roster = catalog.filter(child => {
        if (child.mode !== 'continuable' || replaced.has(child.id)) return false
        const live = ctx.agents.get(child.id)
        return live ? ctx.agentPresets.composedPreset(live.ctx) === role : child.label?.toLowerCase().startsWith(role)
      })
      const sameRole = saved.agents.filter(owner => (owner.role ?? 'implementer') === role)
      const slots = new Map(sameRole.map((owner, index) => [owner.id, service.roles.slotNumber(owner, index)]))
      const slotOf = (id: string, fallbackIndex = 0) => slots.get(id) ?? service.roles.slotNumber(roster.find(child => child.id === id) ?? { label: undefined }, fallbackIndex)
      const eligible = roster.filter((child, index) =>
        (slots.get(child.id) ?? service.roles.slotNumber(child, index)) <= limit)
      const eligibleIds = new Set(eligible.map(child => child.id))
      const known = new Set(roster.map(child => child.id))
      const aboveLimit = (id: unknown) => typeof id === 'string' &&
        ((slots.get(id) ?? 0) > limit || known.has(id as Child['id']) && !eligibleIds.has(id as Child['id']))
      const inNoneSlot = (id: unknown) => typeof id === 'string' && !aboveLimit(id) && slotModels[String(slotOf(id))] === ''
      for (const [token, claim] of team.pending) {
        if (known.has(claim.id) && (claim.seenRunning || ctx.agents.get(claim.id)?.status === 'running')) forget(team, token, claim)
      }
      const unfinished = unfinishedAgents(saved, pendingItem?.entry)
      const busy = (id: Child['id']) => ctx.agents.get(id)?.status === 'running' || claims.has(id) ||
        unfinished.has(id) || service.phaseRuns.decisions.isCheckingAgent(id)
      const active = new Set([
        ...roster.filter(child => busy(child.id)).map(child => child.id),
        ...[...team.pending.values()].filter(claim => claim.role === role).map(claim => claim.id),
      ])
      const slotAgent = new Map<number, Child['id']>()
      for (const owner of sameRole) {
        if (owner.replaced_by) continue
        const slot = slots.get(owner.id)!
        if (slot <= limit && (owner.entries.some(entry => entry.error === undefined) || eligibleIds.has(owner.id as Child['id']) || claims.has(owner.id as Child['id']))) {
          slotAgent.set(slot, owner.id as Child['id'])
        }
      }
      for (const [index, child] of eligible.entries()) {
        const slot = slots.get(child.id) ?? service.roles.slotNumber(child, index)
        if (slot <= limit && !slotAgent.has(slot)) slotAgent.set(slot, child.id)
      }
      const modelMatches = (agentId: string, chosen: SlotModel) => {
        if (chosen === '') return false
        const actual = saved.agents.find(owner => owner.id === agentId)?.model ?? ctx.agents.get(agentId as Child['id'])?.model.current()
        return actual !== undefined && actual.provider === chosen.provider && actual.model === chosen.model
      }
      const members = eligible.map(child => `${child.id} (${JSON.stringify(child.label)}) [${busy(child.id) ? 'busy' : 'idle'}]`).join(', ') || 'none'
      let requested = args.agent_id
      if (args.follows !== 'new') {
        const owner = followUpOwner(saved, args.follows, requested)
        if (owner.deny !== undefined) return { kind: 'deny', reason: owner.deny }
        if (owner.wait !== undefined) return wait(role, owner.wait, owner.target)
        requested = owner.target
      }
      const moveToAllowedSlot = aboveLimit(requested) || inNoneSlot(requested)
      if (args.agent_id !== undefined) {
        if (aboveLimit(args.agent_id)) return { kind: 'deny', reason: 'The requested agent is above the current role limit.' }
        if (inNoneSlot(args.agent_id)) return { kind: 'deny', reason: 'The requested agent is in a slot set to None.' }
      }
      if (moveToAllowedSlot) {
        if (typeof requested === 'string' && busy(requested as Child['id'])) {
          if (stopped) return wait(role, 'for resume', requested)
          return wait(role, `for agent ${requested} to finish`, requested)
        }
        requested = undefined
      }

      let id: Child['id'] | undefined
      let replaces: Child['id'] | undefined
      let slot: number | undefined
      let resumeNew = false
      if (requested === undefined) {
        const pendingSlots = new Set([...team.pending.values()].filter(claim => !claim.queued && claim.slot !== undefined).map(claim => claim.slot!))
        const emptySlot = enabledSlots.find(number => !slotAgent.has(number) && !pendingSlots.has(number))
        if (emptySlot !== undefined) {
          slot = emptySlot
        } else {
          const enabledSet = new Set(enabledSlots)
          const idleNonRosterSlot = enabledSlots.find(number => {
            const occupant = slotAgent.get(number)
            return occupant !== undefined && !busy(occupant) && !pendingSlots.has(number) && !eligibleIds.has(occupant)
          })
          if (idleNonRosterSlot !== undefined) {
            slot = idleNonRosterSlot
            replaces = slotAgent.get(idleNonRosterSlot)
          } else {
            const enabledEligible = eligible.filter(child => {
              const number = slotOf(child.id)
              return enabledSet.has(number) && !pendingSlots.has(number)
            })
            const chosenIdle = await chooseIdle(enabledEligible, busy)
            if (chosenIdle === undefined) return wait(role, `for a free ${role}`)
            id = chosenIdle
            replaces = id
            slot = slotOf(chosenIdle)
          }
        }
      } else {
        slot = slotOf(String(requested))
        const chosenModel = slotModels[String(slot)]
        const target = eligible.find(child => child.id === requested)
        if (target === undefined) {
          const savedOwner = saved.agents.find(owner => owner.id === requested)
          const interrupted = savedOwner?.entries.at(-1)
          if (!savedOwner || savedOwner.replaced_by || (savedOwner.role ?? 'implementer') !== role) {
            return { kind: 'deny', reason: `Unknown or unavailable agent. Your agents: ${members}.` }
          }
          if (interrupted?.stopped && interrupted.spec && !interrupted.report) {
            id = requested as Child['id']
            if (!modelMatches(id, chosenModel)) replaces = id
            else {
              try { await sessions().readSession(id) } catch { resumeNew = true }
            }
          } else if (interrupted && !modelMatches(savedOwner.id, chosenModel)) {
            replaces = savedOwner.id as Child['id']
          } else {
            return { kind: 'deny', reason: `Unknown or unavailable agent. Your agents: ${members}.` }
          }
        } else {
          if (busy(target.id)) {
            if (stopped) return wait(role, 'for resume', target.id)
            if (args.follows !== 'new') return wait(role, `for agent ${target.label ?? target.id}, the owner of ${String(args.follows)}`, target.id)
            if (active.size >= limit) return wait(role, `for a free ${role}`, target.id)
            return wait(role, `for agent ${target.label ?? target.id} to finish`, target.id)
          }
          id = target.id
          if (!modelMatches(target.id, chosenModel)) {
            replaces = id
          } else {
            if (args.follows !== 'new' && choice === undefined && !forced && !pendingItem) {
              const history = await sessions().readSession(target.id)
              const idleMs = ctx.agents.get(target.id)?.status === 'running' ? 0 : Math.max(0, Date.now() - lastIdle(target.id, history))
              const usage = history.events.findLast(event => event.type === 'assistant/message')?.data?.usage
              const tokens = usage && ((usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
              if (idleMs > 60 * 60 * 1000 || (tokens ?? 0) > 200_000) {
                return { kind: 'deny', reason: `${target.label ?? target.id} has been idle for ${Math.floor(idleMs / 60_000)} min and used ${tokens?.toLocaleString('en-US') ?? 'unknown'} prompt tokens on its last call. Resend with follow_up set to continue or fresh.` }
              }
            }
            if (choice === 'fresh') replaces = id
          }
        }
      }
      const target = typeof requested === 'string' ? requested : undefined
      if (active.size >= limit) return wait(role, `for a free ${role}`, target)
      if (stopped) return wait(role, 'for resume', target)
      if (forced && !forced.immediate) return wait(role, 'for phase delivery', target)
      const isNew = id === undefined || resumeNew || replaces !== undefined
      if (isNew) {
        if (replaces !== undefined) id = undefined
        id ??= `agent-${(globalThis as typeof globalThis & { crypto: { randomUUID(): string } }).crypto.randomUUID()}` as Child['id']
      }
      return await reserve({ role, id: id!, isNew, replaces, slot, seenRunning: false, delivered: false, release })
    } catch (error) {
      const reservation = team.pending.get(exec.token)
      if (reservation !== undefined) { reservation.release?.(); forget(team, exec.token, reservation) }
      throw error
    } finally {
      if (!reserved) release()
    }
  })
  ctx.tools.guard(exec => {
    if (exec.agent === undefined) return
    const preset = ctx.agentPresets.composedPreset(exec.agent.ctx)
    if (preset === 'implementer' && agentStartingTools.has(exec.name)) {
      return 'Only the SymphonAI leader starts agents; work agents carry out delegated work.'
    }
    if (preset === 'leader' && exec.name === 'exit_plan_mode') return "Use propose_plan for plans."
    if (preset === 'leader' && agentStartingTools.has(exec.name) && exec.name !== 'agent') {
      return 'The SymphonAI leader starts work agents only through agent.'
    }
  })
}
