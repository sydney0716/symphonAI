import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, IconLoadingOutlineRegular, Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { modelKey, providerHeading, roleDefaults, type ModelChoice, type PlanLeft, type SlotModel, type SlotModels } from '../roles.js'
import type { PendingDecision, WorkResponse } from '../work.js'
import { teamSlots, visibleSlots, workCard, workCardLabel, workRoster } from '../work-card.js'
import { InlineWarning } from './inline-warning.js'
import { agentName, agentStateLabel } from './presentation.js'
import { elapsedTime } from '../mobile/protocol.js'
import { refreshWork } from './use-work.js'
import type { Actions } from './index.js'

type State = keyof typeof agentStateLabel
type Member = {
  id: SessionId
  name: string
  state: State
  label: string
  work?: ReturnType<typeof workCard>['work']
  since?: number
  queued?: number
}
type SlotMember = Member & { role: 'implementer'; number: number; editable: boolean }
type ModelDirectory = { models: ModelChoice[]; partial: boolean; planUsage?: Record<string, PlanLeft> }

export function useTeam(props: ScopeStandardProps<'session'>, root: SessionId, snapshot?: WorkResponse) {
  const projections = props.useSessions(state => state.projectionsBySession)
  const statuses = props.useSessionStatus(value => value)
  const catalog = projections[root]?.values.subagentCatalog ?? []
  const roster = workRoster(root, snapshot?.agents ?? [], catalog)
  const agents = roster.map(agent => {
    const id = agent.id as SessionId
    const status = statuses.get(id)
    const working = Boolean(status?.running || status?.pendingInteraction)
    const card = workCard(agent.entry, Boolean(status?.running), Boolean(status?.pendingInteraction))
    const since = projections[id]?.values.subagentTiming?.active?.since ?? agent.entry?.created_at ?? agent.createdAt
    return { ...agent, ...card, id, name: agentName(agent), working, state: working ? card.state : 'idle' as const,
      work: working ? card.work : undefined, since: working ? since : undefined }
  })
  const running = new Set(agents.filter(agent => statuses.get(agent.id)?.running).map(agent => String(agent.id)))
  const leaderRunning = statuses.get(root)?.running
  if (leaderRunning) running.add(root)
  const decision = snapshot?.pending?.[0]
  const waiting = decision !== undefined || Boolean(statuses.get(root)?.pendingInteraction)
  const queued = snapshot?.queue?.filter(item => item.state === 'queued' || item.state === 'held').length ?? 0
  const plan = (projections[root]?.values as { plan?: { active: boolean; pending: boolean } } | undefined)?.plan
  const following = agents.filter(agent => agent.state === 'running').length
  const activity = plan?.active || plan?.pending
  const label = waiting ? 'Question' : activity ? 'Planning' : following ? `Following ${following} ${following === 1 ? 'agent' : 'agents'}` : leaderRunning ? 'Working' : 'Idle'
  const leader: Member = { id: root, name: 'Leader', state: waiting ? 'waiting' : leaderRunning ? 'running' : 'idle',
    label, queued }
  const visible = visibleSlots(agents, snapshot?.limits)
  const limit = snapshot?.limits?.implementer ?? roleDefaults().implementer.limit
  const slots: SlotMember[] = snapshot ? teamSlots(visible, limit, number => ({
    id: `slot-${number}` as SessionId,
    role: 'implementer' as const,
    number,
    replaced: false,
    working: false,
    name: 'Implementer',
    state: 'idle' as const,
    label: 'Idle',
    work: undefined,
    since: undefined,
  })) : []
  return { members: [leader, ...visible], slots, running, decision, childRunning: running.size > Number(Boolean(leaderRunning)) }
}

export function TeamIcon({ state }: { state: State }) {
  if (state !== 'running') return null
  return <span className="symphonai-team-icon symphonai-status-spinner" aria-hidden="true">
    <IconLoadingOutlineRegular size={16}/>
  </span>
}

export function useTeamClock(members: Member[]) {
  const [now, setNow] = useState(Date.now)
  const ticking = members.some(member => member.since !== undefined)
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  return now
}

function SlotModelMenu({ slot, value, directory, catalogFailed, disabled, onOpen, onSelect }: {
  slot: number
  value: SlotModel
  directory?: ModelDirectory
  catalogFailed: boolean
  disabled: boolean
  onOpen(): void
  onSelect(model: SlotModel): void
}) {
  const [open, setOpen] = useState(false)
  const catalog = new Map(directory?.models.map(model => [modelKey(model), model]))
  const providers = new Map<string, ModelChoice[]>()
  for (const model of catalogFailed ? [] : catalog.values()) {
    const models = providers.get(model.provider)
    if (models) models.push(model)
    else providers.set(model.provider, [model])
  }
  const key = value === '' ? '' : modelKey(value)
  const selectedModel = catalog.get(key)
  const missing = value !== '' && directory !== undefined && !catalogFailed && !selectedModel
  const label = value === '' ? 'None' : selectedModel ? selectedModel.name : missing ? `${value.model} (unavailable)` : value.model
  const items: MenuEntry[] = [
    { id: '', label: 'None' },
    ...(missing ? [{ id: key, label, disabled: true }] : []),
    ...[...providers].flatMap(([provider, models]) => [
      { id: 'provider:' + provider, type: 'label' as const, text: providerHeading(models[0].providerName, directory?.planUsage?.[provider]) },
      ...models.map(model => ({ id: modelKey(model), label: model.name })),
    ]),
  ]
  return <span className="symphonai-slot-model-wrap">
    <Menu open={open && !disabled} portal autoFocus align="end" selectedId={key} items={items} onClose={() => setOpen(false)}
      onSelect={id => {
        setOpen(false)
        const chosen = catalog.get(id)
        onSelect(chosen ? { provider: chosen.provider, model: chosen.model } : '')
      }}
      anchor={<Button size="sm" variant="outline" className="symphonai-slot-model" disabled={disabled}
        title={label} aria-label={`Implementer ${slot} model, ${label}`} aria-haspopup="menu" aria-expanded={open && !disabled}
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next) onOpen()
        }}>
        <span>{label}</span><span aria-hidden="true">⌄</span>
      </Button>}/>
  </span>
}

export function Team({ leader, slots, slotModels, decision, root, openLeader, openWork }: {
  leader: Member
  slots: SlotMember[]
  slotModels?: SlotModels
  decision?: PendingDecision
  root: SessionId
  openLeader: Actions['openLeader']
  openWork(id: string): void
}) {
  const now = useTeamClock([leader, ...slots])
  const [directory, setDirectory] = useState<ModelDirectory>()
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [optimistic, setOptimistic] = useState<SlotModels>({})
  const [saving, setSaving] = useState<number>()
  const [saveError, setSaveError] = useState<string>()
  const loadRequest = useRef(0)

  const loadModels = useCallback((withUsage: boolean, signal?: AbortSignal) => {
    const requestId = ++loadRequest.current
    const url = new URL('symphonai/models', document.baseURI)
    if (withUsage) url.searchParams.set('usage', '1')
    void fetch(url, { credentials: 'same-origin', cache: 'no-store', signal })
      .then(async response => {
        if (!response.ok) throw new Error('Models unavailable')
        const value = await response.json() as ModelDirectory
        if (!Array.isArray(value.models)) throw new Error('Invalid models')
        if (signal?.aborted || requestId !== loadRequest.current) return
        setDirectory(previous => ({ ...value, planUsage: value.planUsage ?? previous?.planUsage }))
        setCatalogFailed(false)
      })
      .catch(() => {
        if (!signal?.aborted && requestId === loadRequest.current) setCatalogFailed(true)
      })
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    loadModels(false, controller.signal)
    return () => controller.abort()
  }, [root, loadModels])

  useEffect(() => {
    setOptimistic({})
  }, [slotModels])

  const changeSlot = async (slot: number, model: SlotModel) => {
    if (window.symphonaiShell?.readOnlyPreview || saving !== undefined) return
    setSaveError(undefined)
    setSaving(slot)
    setOptimistic(previous => ({ ...previous, [String(slot)]: model }))
    try {
      const url = new URL('symphonai/slot-model', document.baseURI)
      url.searchParams.set('session', root)
      const response = await fetch(url, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot, model }),
      })
      if (!response.ok) throw new Error('Could not save model')
      refreshWork(root)
    } catch {
      setOptimistic(previous => {
        const next = { ...previous }
        delete next[String(slot)]
        return next
      })
      setSaveError('Could not save the slot model.')
    } finally {
      setSaving(undefined)
    }
  }

  const leaderState = agentStateLabel[leader.state]
  const leaderTooltip = [leader.name, leaderState, leader.label !== workCardLabel[leader.state] && leader.label, decision?.question].filter(Boolean).join('\n')
  return <>
    <h2>Team<InlineWarning message={saveError}/></h2>
    <div className="symphonai-team">
      <div className="symphonai-team-card">
        <div className="symphonai-team-line">
          <button type="button" className="symphonai-team-member" title={leaderTooltip} aria-label={`${leader.name} (${leaderState})`}
            onClick={() => openLeader(root)}>{leader.name}</button>
          <TeamIcon state={leader.state}/>
          {!!leader.queued && <span>{leader.queued} queued</span>}
        </div>
      </div>
      {slots.map(slot => {
        const work = slot.work
        const state = agentStateLabel[slot.state]
        const model = optimistic[String(slot.number)] ?? slotModels?.[String(slot.number)] ?? ''
        return <div key={slot.editable ? `slot-${slot.number}` : slot.id} className="symphonai-team-card">
          <div className="symphonai-team-line">
            {work ? <button type="button" className="symphonai-team-work"
              title={`${work.id} ${work.title} (${state})`} onClick={() => openWork(work.id)}>
              <span>{slot.name}</span><strong>{work.id}</strong><span className="symphonai-team-label">{work.title}</span>
              <TeamIcon state={slot.state}/>
              {slot.since !== undefined && <span>{elapsedTime(slot.since, now)}</span>}
            </button> : <span className="symphonai-team-slot-name">{slot.name}</span>}
            {slot.editable && <SlotModelMenu slot={slot.number} value={model} directory={directory} catalogFailed={catalogFailed}
              disabled={saving !== undefined} onOpen={() => loadModels(true)} onSelect={chosen => void changeSlot(slot.number, chosen)}/>}
          </div>
        </div>
      })}
    </div>
  </>
}
