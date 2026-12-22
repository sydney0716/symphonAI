import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Animated, Modal, Platform, Pressable, ScrollView, View, useWindowDimensions } from 'react-native'
import type { ConversationPanel as PanelData, MemoryRows, ModelCatalog, ModelOption, PhaseDetail, Roadmap, RoadmapPhase, RoadmapSpec, SlotModel, SpecDetail, TeamSlot, WorkState } from '../../../plugins/board/src/mobile/protocol'
import { memoryScopes, providerHeading } from '../../../plugins/board/src/mobile/protocol'
import { get, ownerPath, post } from './api'
import type { Mobile, Route } from './model'
import { Action, Bar, Body, Row, useTheme } from './ui'
import Markdown from './Markdown'
import { AgentRow } from './Chat'

const modelKey = (route: { provider: string; model: string }) => JSON.stringify([route.provider, route.model])

export default function ConversationPanel({ route, model, close, openLeader, toggle, preview, initialWork }: {
  route: Route; model: Mobile; close(): void; openLeader(): void; toggle: ReactNode; preview?(): void; initialWork?: string
}) {
  const theme = useTheme()
  const { width } = useWindowDimensions()
  const panelWidth = Math.min(width * 0.91, 480)
  const offset = useRef(new Animated.Value(panelWidth)).current
  const [tab, setTab] = useState<'Agents' | 'Roadmap'>(initialWork ? 'Roadmap' : 'Agents')
  const [teamSpec, setTeamSpec] = useState<string | undefined>(initialWork)
  const [data, setData] = useState<PanelData>()
  const [memoryItem, setMemoryItem] = useState<string>()
  const [catalog, setCatalog] = useState<ModelCatalog>()
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [menuSlot, setMenuSlot] = useState<number>()
  const [optimistic, setOptimistic] = useState<Record<string, SlotModel>>({})
  const [savingSlot, setSavingSlot] = useState<number>()
  const root = route.parent ?? route.id
  const online = model.isOnline(route.computer)
  const loadCatalog = useCallback((withUsage: boolean, isActive: () => boolean = () => true) => {
    void get(ownerPath(route.computer, 'models'), withUsage ? { usage: '1' } : undefined).then(value => {
      if (!isActive()) return
      setCatalog(previous => ({ ...value, planUsage: value.planUsage ?? previous?.planUsage }))
      setCatalogFailed(false)
    }).catch(() => {
      if (isActive()) setCatalogFailed(true)
    })
  }, [route.computer])
  useEffect(() => {
    const animation = Animated.timing(offset, { toValue: 0, duration: 140, useNativeDriver: Platform.OS !== 'web' })
    animation.start()
    return () => animation.stop()
  }, [offset])
  useEffect(() => {
    if (!online) return
    let active = true
    void get(ownerPath(route.computer, `panel/${root}`)).then(value => {
      if (active) setData(value)
    }).catch(() => {})
    loadCatalog(false, () => active)
    return () => { active = false }
  }, [root, route.computer, model.revision, online, loadCatalog])
  useEffect(() => {
    setOptimistic({})
  }, [model.team])
  const remove = (scope: keyof MemoryRows, id: string) => {
    void post(ownerPath(route.computer, `memory/${root}`), { scope, id }).then(memory => {
      setData(previous => ({ ...previous, memory }))
      setMemoryItem(current => current === scope + ':' + id ? undefined : current)
    }).catch(() => {})
  }
  const selectTab = (next: typeof tab) => {
    if (next === tab) return
    setTeamSpec(undefined)
    setTab(next)
  }
  const modelMap = new Map(catalog?.models.map(item => [modelKey(item), item]))
  const providers = new Map<string, ModelOption[]>()
  for (const item of catalogFailed ? [] : modelMap.values()) {
    const list = providers.get(item.provider)
    if (list) list.push(item)
    else providers.set(item.provider, [item])
  }
  const slotModelLabel = (value: SlotModel) => {
    if (value === '') return 'None'
    const found = modelMap.get(modelKey(value))
    if (found) return found.name
    return catalog && !catalogFailed ? `${value.model} (unavailable)` : value.model
  }
  const chooseModel = (slot: number, chosen: SlotModel) => {
    setMenuSlot(undefined)
    if (savingSlot !== undefined) return
    setSavingSlot(slot)
    setOptimistic(previous => ({ ...previous, [String(slot)]: chosen }))
    void post(ownerPath(route.computer, `conversations/${root}/slots`), { slot, model: chosen }).then(() => {
      model.refresh()
    }).catch(() => {
      setOptimistic(previous => {
        const next = { ...previous }
        delete next[String(slot)]
        return next
      })
    }).finally(() => setSavingSlot(undefined))
  }
  const leaderMember = model.team?.agents.find(member => member.id === root)
  const slots: TeamSlot[] = model.team?.slots ?? (model.team?.agents.filter(member => member.id !== root).map((member, index) => ({
    number: index + 1, title: member.title, editable: false, model: '' as const,
    state: member.state, label: member.label, spec: member.spec, workId: member.workId, running: member.running, since: member.since,
  })) ?? [])
  const activeSlot = menuSlot === undefined ? undefined : slots.find(slot => slot.number === menuSlot)
  const activeModel = activeSlot ? (optimistic[String(activeSlot.number)] ?? activeSlot.model) : ''
  const activeKey = activeModel === '' ? '' : modelKey(activeModel)
  const activeMissing = activeModel !== '' && catalog !== undefined && !catalogFailed && !modelMap.has(activeKey)
  return <View style={{ position: 'absolute', inset: 0, zIndex: 12, alignItems: 'flex-end' }}>
    <Pressable accessibilityRole="button" accessibilityLabel="Close panel" onPress={close}
      style={{ position: 'absolute', inset: 0, backgroundColor: theme.backdrop }} />
    <Animated.View accessibilityViewIsModal style={{ flex: 1, width: panelWidth, backgroundColor: theme.sidebar,
      borderLeftWidth: 1, borderColor: theme.border, transform: [{ translateX: offset }] }}>
      <Bar title={route.title} trailing={toggle} />
      <View accessibilityRole="tablist" style={{ flexDirection: 'row', padding: theme.spacing.sm, gap: theme.spacing.sm }}>
        {(['Agents', 'Roadmap'] as const).map(label => <Pressable key={label} accessibilityRole="tab"
          accessibilityState={{ selected: tab === label }} onPress={() => selectTab(label)}
          style={{ flex: 1, alignItems: 'center', padding: theme.spacing.md, borderRadius: theme.radius.sm,
            backgroundColor: tab === label ? theme.selected : theme.sidebar }}>
          <Body weight="600">{label}</Body>
        </Pressable>)}
      </View>
      {tab === 'Agents' && online ? <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.md }}>
        <Body weight="bold">Team</Body>
        {leaderMember ? <View style={{ backgroundColor: theme.surface, borderWidth: 1,
          borderColor: theme.border, borderRadius: theme.radius.md, padding: theme.spacing.md }}>
          <AgentRow member={leaderMember} leader open={openLeader} />
        </View> : null}
        {slots.map(slot => {
          const current = optimistic[String(slot.number)] ?? slot.model
          const label = slotModelLabel(current)
          const working = Boolean(slot.workId)
          const picker = slot.editable ? <Pressable accessibilityRole="button" accessibilityLabel={`Implementer ${slot.number} model, ${label}`}
            disabled={savingSlot !== undefined}
            onPress={() => { setMenuSlot(slot.number); loadCatalog(true) }}
            style={({ pressed }) => ({ alignSelf: working ? 'flex-start' : undefined, maxWidth: working ? '100%' : '52%', minHeight: 36, justifyContent: 'center', paddingHorizontal: theme.spacing.sm,
              borderWidth: 1, borderColor: theme.border, borderRadius: theme.radius.sm,
              backgroundColor: pressed ? theme.selected : theme.sidebar })}>
            <Body small lines={1}>{label} ⌄</Body>
          </Pressable> : null
          return <View key={slot.editable ? `slot-${slot.number}` : `extra-${slot.number}`} style={{ backgroundColor: theme.surface, borderWidth: 1,
            borderColor: theme.border, borderRadius: theme.radius.md, padding: theme.spacing.md,
            flexDirection: working ? 'column' : 'row', alignItems: working ? 'stretch' : 'center', gap: theme.spacing.sm }}>
            <View style={{ flex: working ? undefined : 1, minWidth: 0 }}>
              {working ? <AgentRow member={{ id: `slot-${slot.number}`, title: slot.title, state: slot.state,
                label: slot.label, spec: slot.spec, workId: slot.workId, running: slot.running, since: slot.since }}
                leader={false} open={() => { setTeamSpec(slot.workId); setTab('Roadmap') }} /> : <Body weight="bold">{slot.title}</Body>}
            </View>
            {picker}
          </View>
        })}
        <Body weight="bold">Memory</Body>
        {data?.memory && <View>
          {memoryScopes.flatMap(([scope, label]) => (data.memory?.[scope] ?? []).map(item => {
            const key = scope + ':' + item.id
            const expanded = memoryItem === key
            return <View key={key} style={{ borderBottomWidth: 1, borderColor: theme.border }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm, minHeight: 44 }}>
                <Body small style={{ width: 48 }}>{label}</Body>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded }} accessibilityLabel={item.title}
                  style={{ flex: 1, minHeight: 44, justifyContent: 'center' }}
                  onPress={() => setMemoryItem(current => current === key ? undefined : key)}>
                  <Body>{item.title}</Body>
                </Pressable>
                <Body small>{item.age}</Body>
                {!data.memoryOffline && <Action label="Remove" name={'Remove ' + item.title} onPress={() => remove(scope, item.id)} />}
              </View>
              {expanded && <Body style={{ paddingVertical: theme.spacing.sm }}>{item.text}</Body>}
            </View>
          }))}
        </View>}
        {data?.cost ? <Body>{data.cost}</Body> : null}
      </ScrollView> : tab === 'Roadmap' && online ? <RoadmapTab key={route.computer + ':' + root}
        computer={route.computer} root={root} revision={model.revision} teamSpec={teamSpec} backToAgents={() => selectTab('Agents')} /> : null}
      {preview ? <View style={{ marginTop: 'auto', alignItems: 'flex-start', borderTopWidth: 1, borderColor: theme.border,
        paddingHorizontal: theme.spacing.sm }}><Action label="Preview" onPress={preview} /></View> : null}
    </Animated.View>
    {menuSlot !== undefined ? <Modal visible transparent animationType="fade" onRequestClose={() => setMenuSlot(undefined)}>
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: theme.spacing.lg }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Close model menu" onPress={() => setMenuSlot(undefined)}
          style={{ position: 'absolute', inset: 0, backgroundColor: theme.backdrop }} />
        <View accessibilityViewIsModal style={{ width: '100%', maxWidth: 400, maxHeight: '75%', backgroundColor: theme.surface,
          borderColor: theme.border, borderWidth: 1, borderRadius: theme.radius.md, overflow: 'hidden' }}>
          <ScrollView contentContainerStyle={{ padding: theme.spacing.sm }}>
            <Row title="None" value={activeModel === '' ? '✓' : undefined} selected={activeModel === ''}
              onPress={() => chooseModel(menuSlot, '')} />
            {activeMissing ? <Row title={slotModelLabel(activeModel)} value="✓" offline disabled /> : null}
            {[...providers].map(([provider, models]) => <View key={provider}>
              <Body small weight="600" color={theme.offline} style={{ paddingHorizontal: theme.spacing.md, paddingTop: theme.spacing.md, paddingBottom: theme.spacing.xs }}>
                {providerHeading(models[0].providerName, catalog?.planUsage?.[provider])}
              </Body>
              {models.map(item => {
                const key = modelKey(item)
                const selected = key === activeKey
                return <Row key={key} title={item.name} value={selected ? '✓' : undefined} selected={selected}
                  onPress={() => chooseModel(menuSlot, { provider: item.provider, model: item.model })} />
              })}
            </View>)}
          </ScrollView>
        </View>
      </View>
    </Modal> : null}
  </View>
}

function RoadmapTab({ computer, root, revision, teamSpec, backToAgents }: {
  computer: Route['computer']; root: string; revision: number; teamSpec?: string; backToAgents(): void
}) {
  const theme = useTheme()
  const [roadmap, setRoadmap] = useState<Roadmap>()
  const [phase, setPhase] = useState<{ row: RoadmapPhase; detail?: PhaseDetail }>()
  const [selection, setSelection] = useState<{ owner: string; id: string; fromTeam?: boolean } | undefined>(
    () => teamSpec ? { owner: root, id: teamSpec, fromTeam: true } : undefined)
  const [spec, setSpec] = useState<SpecDetail>()
  const [costs, setCosts] = useState(false)
  const [saving, setSaving] = useState(false)
  const phaseId = phase?.row.id
  const owner = phase?.row.owner
  const color = (state: WorkState) => state === 'Planned' ? theme.offline : state === 'Done' ? theme.success : theme.text
  useEffect(() => {
    let active = true
    void get(ownerPath(computer, `roadmap/${root}`)).then(value => { if (active) setRoadmap(value) }).catch(() => {})
    return () => { active = false }
  }, [computer, root, revision])
  useEffect(() => {
    if (!phaseId || !owner) return
    let active = true
    void get(ownerPath(computer, `phases/${owner}/${phaseId}`)).then(detail => {
      if (active) setPhase(current => current && { ...current, detail })
    }).catch(() => {})
    return () => { active = false }
  }, [computer, phaseId, owner, revision])
  useEffect(() => {
    if (!selection) return
    let active = true
    void get(ownerPath(computer, `specs/${selection.owner}/${selection.id}`)).then(value => {
      if (active) setSpec(value)
    }).catch(() => {
      if (active && !selection.fromTeam) setSelection(undefined)
    })
    return () => { active = false }
  }, [computer, selection])
  const backFromSpec = () => {
    if (selection?.fromTeam) backToAgents()
    else {
      setSpec(undefined)
      setSelection(undefined)
    }
  }
  const rows = (specs: RoadmapSpec[]) => specs.map(row => <Pressable key={row.owner + '/' + row.id}
    accessibilityRole="button" onPress={() => setSelection(row)} style={{ paddingVertical: theme.spacing.sm }}>
    <Body color={color(row.state)}><Body weight="bold" color={color(row.state)}>{row.id}</Body> {row.title}</Body>
  </Pressable>)
  const decide = (kind: 'merge' | 'leave') => {
    if (!phaseId || !owner || saving) return
    setSaving(true)
    const path = ownerPath(computer, `phases/${owner}/${phaseId}`)
    void post(path, { kind }).then(() => get(path)).then(detail => {
      setPhase(current => current && { ...current, detail })
    }).catch(() => {}).finally(() => setSaving(false))
  }
  return <ScrollView key={selection?.id ?? phaseId ?? (phase ? phase.row.title : 'roadmap')}
    contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.md }}>
    {selection ? <>
      <Action label="Back" onPress={backFromSpec} />
      {spec ? <>
        <Body weight="bold">{spec.id} {spec.name}</Body>
        {spec.followUp ? <Body>{spec.followUp}</Body> : null}
        {spec.sections.map(section => <View key={section.title} style={{ gap: theme.spacing.sm }}>
          <Body weight="bold">{section.title}</Body>
          {typeof section.body === 'string' ? <Markdown text={section.body} /> : section.body.map((line, index) => {
            const met = spec.criteria?.find(criterion => criterion.number === index + 1)?.met
            return <Body key={index}>{index + 1}. {line}{met === undefined ? '' : met ? ' ✓' : ' ✗'}</Body>
          })}
        </View>)}
        {spec.summary ? <><Body weight="bold">Summary</Body><Body>{spec.summary}</Body></> : null}
      </> : null}
    </> : phase ? <>
      <Action label="Back" onPress={() => { setPhase(undefined); setCosts(false) }} />
      <Body weight="bold" color={color(phase.detail?.state ?? phase.row.state)}>{phase.row.title}</Body>
      {rows(phase.detail?.specs ?? phase.row.specs)}
      {phase.detail?.actions ? <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
        <Action label="Merge" disabled={saving} onPress={() => decide('merge')} />
        <Action label="Leave" disabled={saving} onPress={() => decide('leave')} />
      </View> : null}
      {phase.detail?.cost ? <Action label={phase.detail.cost} onPress={() => setCosts(!costs)} /> : null}
      {costs && phase.detail?.costs && <ScrollView horizontal>
        <View>
          {[['Role', 'Model', 'Input', 'Output', 'Cache read', 'Cache write', 'Cost'], ...phase.detail.costs].map((row, index) =>
            <View key={index} style={{ flexDirection: 'row', borderBottomWidth: 1, borderColor: theme.border }}>
              {row.map((value, column) => <Body key={column} small weight={index === 0 ? 'bold' : undefined}
                style={{ width: column === 1 ? 150 : 95, padding: theme.spacing.sm }}>{value}</Body>)}
            </View>)}
        </View>
      </ScrollView>}
    </> : <>
      {roadmap?.phases.map((row, index) => <View key={row.owner + '/' + (row.id ?? index)} style={{ gap: theme.spacing.sm }}>
        <Pressable accessibilityRole="button" onPress={() => setPhase({ row })}>
          <Body weight="bold" color={color(row.state)}>{row.title}</Body>
        </Pressable>
        <Body>{row.description}</Body>
        {rows(row.specs)}
      </View>)}
      {roadmap?.other.length ? <><Body weight="bold">Other work</Body>{rows(roadmap.other)}</> : null}
    </>}
  </ScrollView>
}
