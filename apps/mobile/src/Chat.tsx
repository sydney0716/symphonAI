import { useEffect, useRef, useState, type ComponentRef } from 'react'
import { ActivityIndicator, Pressable, ScrollView, TextInput, View } from 'react-native'
import { elapsedTime, hiddenTurns, type Agent, type Answer, type TranscriptItem } from '../../../plugins/board/src/mobile/protocol'
import type { Mobile, Pending, Route } from './model'
import Markdown from './Markdown'
import { Action, Body, useTheme } from './ui'

function DecisionCard({ item, canAnswer, answer }: { item: Pending; canAnswer: boolean; answer(answer: Answer): Promise<void> }) {
  const theme = useTheme()
  const [selected, setSelected] = useState<string[]>([])
  const [custom, setCustom] = useState('')
  const [confirm, setConfirm] = useState<string>()
  const title = item.kind === 'plan' ? 'Plan approval' : item.kind === 'tool' ? 'Tool approval' : item.kind === 'merge' ? 'Merge approval' : 'Question'
  const showsCustom = item.custom && (!item.customOption || selected.includes(item.customOption))
  const submit = (answerValue: Answer) => {
    void answer(answerValue).catch(() => {})
  }
  return <View style={{ gap: theme.spacing.sm, padding: theme.spacing.lg, backgroundColor: theme.sidebar,
    borderRadius: theme.radius.md, borderWidth: 1, borderColor: theme.border }}>
    <Body weight="bold">{title}</Body>
    <Body>{item.title}</Body>
    {item.tool ? <Body>{item.tool}</Body> : null}
    {item.detail || item.reason ? <Markdown text={(item.detail ?? item.reason)!} /> : null}
    {item.specs?.map((spec, index) => <Body key={index}>• {spec}</Body>)}
    {item.status === 'elsewhere' ? <Body weight="600">Answered elsewhere</Body> : item.status === 'answered' ? <Body weight="600">Answered</Body> :
      item.status === 'sending' ? <Body>Sending answer…</Body> : canAnswer ? <>
        {item.options.map(option => <Pressable key={option.label} accessibilityRole={item.multi ? 'checkbox' : 'button'}
          accessibilityState={item.multi ? { checked: selected.includes(option.label) } : undefined}
          style={{ borderWidth: 1, borderColor: theme.border, borderRadius: theme.radius.sm, padding: theme.spacing.md,
            backgroundColor: selected.includes(option.label) ? theme.selected : theme.surface }}
          onPress={() => {
            if (item.multi) setSelected(old => old.includes(option.label) ? old.filter(value => value !== option.label) : [...old, option.label])
            else if (/^(deny|reject)$/i.test(option.label)) setConfirm(option.label)
            else if (item.custom && option.label === item.customOption) setSelected([option.label])
            else submit({ selected: [option.label] })
          }}>
          <Body weight="600">{option.description ? `${option.label} — ${option.description}` : option.label}</Body>
        </Pressable>)}
        {confirm ? <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Body>{confirm} this request?</Body>
          <Action label="Cancel" onPress={() => setConfirm(undefined)} />
          <Action label={confirm} name={`Confirm ${confirm}`} primary onPress={() => {
            submit({ selected: [confirm] }); setConfirm(undefined)
          }} />
        </View> : null}
        {item.summary ? <Body>{item.summary}</Body> : null}
        {showsCustom ? <TextInput accessibilityLabel="Your answer" placeholder="Your answer" value={custom} onChangeText={setCustom}
          placeholderTextColor={theme.offline} style={{ ...theme.type.body, padding: theme.spacing.sm, color: theme.text,
            backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.border, borderRadius: theme.radius.sm }} /> : null}
        {item.multi || showsCustom ? <Action label="Submit answer" primary disabled={!selected.length && !custom.trim()}
          onPress={() => submit({ selected, ...(showsCustom && custom.trim() ? { custom: custom.trim() } : {}) })} /> : null}
      </> : null}
  </View>
}

function TranscriptRow({ item }: { item: TranscriptItem }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  if (item.kind === 'tool') return <View style={{ borderWidth: 1, borderColor: theme.border, borderRadius: theme.radius.sm }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
      style={{ padding: theme.spacing.md, flexDirection: 'row', justifyContent: 'space-between', gap: theme.spacing.sm }}>
      <Body lines={1} style={{ flex: 1 }}>{item.name ?? 'Tool'}{item.summary && item.summary !== item.name ? '  ' + item.summary : ''}</Body>
      {item.state === 'running' ? <ActivityIndicator accessibilityLabel="Running" color={theme.text} size="small" /> :
        <Body>{item.state === 'failed' ? '✗' : '✓'}</Body>}
    </Pressable>
    {expanded && item.excerpt ? <Body padded>{item.excerpt}</Body> : null}
  </View>
  if (item.kind === 'assistant') return <Markdown text={item.text ?? ''} />
  return <View style={item.kind === 'user' ? { alignSelf: 'flex-end', maxWidth: '92%',
    padding: theme.spacing.md, borderRadius: theme.radius.lg, backgroundColor: theme.selected } : undefined}>
    <Body>{item.text}</Body>
  </View>
}

export function AgentRow({ member, leader, open, compact }: {
  member: Agent; leader: boolean; open(): void; compact?: boolean
}) {
  const theme = useTheme()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (member.since === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [member.since])
  const style = { flexDirection: 'row' as const, alignItems: 'center' as const,
    minHeight: compact ? 44 : 28, gap: theme.spacing.xs }
  const contents = <>
    <Body weight={compact ? undefined : 'bold'}>{member.title}</Body>
    {member.workId && <><Body weight="bold">{member.workId}</Body>
      <Body lines={1} style={compact ? { maxWidth: 160 } : { flex: 1 }}>{member.spec}</Body></>}
    {member.running && <ActivityIndicator size="small" color={theme.text} />}
    {member.since !== undefined && <Body small>{elapsedTime(member.since, now)}</Body>}
  </>
  return leader || member.workId
    ? <Pressable accessibilityRole="button" accessibilityLabel={[member.title, member.workId, member.spec, member.label].filter(Boolean).join(', ')}
      onPress={open} style={style}>{contents}</Pressable>
    : <View style={style}>{contents}</View>
}

export default function Chat({ model, route, running, openLeader, openWork }: {
  model: Mobile; route: Route; running: boolean; openLeader(): void; openWork(id: string): void
}) {
  const theme = useTheme()
  const bottom = useRef(true)
  const lastOffset = useRef(0)
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null)
  const online = model.isOnline(route.computer)
  const disabled = !online || model.submitting
  const current = model.transcript
  const cards = route.parent ? [] : model.decisions.filter(item => item.computer === route.computer && item.session === route.id)
  const leader = route.parent ?? route.id
  const members = model.team?.agents ?? []
  const hidden = new Set(hiddenTurns(current?.activity ?? [], members.some(member => member.id !== leader && member.running), false))
  const visible = (current?.items ?? []).filter(item => item.kind !== 'error' && (
    item.kind === 'tool' ? item.name !== 'agent' && item.name !== 'wait_agent' && !!route.parent :
    item.kind !== 'assistant' || !!route.parent || item.turn === undefined || !hidden.has(item.turn)))
  const timeline = [...visible.map(item => ({ time: item.time, item })),
    ...cards.map(decision => ({ time: decision.time, decision }))].sort((a, b) => a.time - b.time)
  return <View style={{ flex: 1 }}>
    <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" scrollEventThrottle={32}
      maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
      onScroll={({ nativeEvent: e }) => {
        const offset = e.contentOffset.y
        bottom.current = e.contentSize.height - e.layoutMeasurement.height - offset < 72
        if (offset <= 8 && offset < lastOffset.current && online && current?.before && !model.loadingOlder) void model.older()
        lastOffset.current = offset
      }}
      onContentSizeChange={() => { if (bottom.current) scroll.current?.scrollToEnd({ animated: false }) }}
      contentContainerStyle={{ width: '100%', maxWidth: 820, alignSelf: 'center', padding: theme.spacing.lg, gap: theme.spacing.lg }}>
      {current?.before && online ? <Action label={model.loadingOlder ? 'Loading earlier messages…' : 'Load earlier messages'}
        disabled={model.loadingOlder} onPress={() => { bottom.current = false; void model.older() }} /> : null}
      {!timeline.length && (route.workspace || current) && !current?.live?.text ? <Body>{route.parent ? 'This agent has no messages yet.' : 'No messages yet.'}</Body> : null}
      {timeline.map(entry => 'item' in entry ? <TranscriptRow key={entry.item.id} item={entry.item} /> :
        <DecisionCard key={entry.decision.id} item={entry.decision} canAnswer={online} answer={answer => model.answer(entry.decision, answer)} />)}
      {current?.live?.text && online ? <TranscriptRow item={current.live} /> : null}
    </ScrollView>
    {!route.workspace && <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: theme.spacing.md }}>
      <ScrollView horizontal style={{ flex: 1 }} showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ alignItems: 'center', gap: theme.spacing.md }}>
        {members.map(member => <AgentRow key={member.id} member={member} leader={member.id === leader} compact
          open={() => member.workId ? openWork(member.workId) : openLeader()} />)}
      </ScrollView>
      {model.team?.stopped && <View accessible accessibilityLabel="Work stopped" style={{ marginHorizontal: theme.spacing.xs }}><Body>■</Body></View>}
    </View>}
    {!route.parent ? <View style={{ borderTopWidth: 1, borderColor: theme.border, padding: theme.spacing.md,
      flexDirection: 'row', alignItems: 'flex-end', gap: theme.spacing.sm }}>
      <TextInput multiline maxLength={16000} accessibilityLabel="Message" editable={!disabled} value={model.draft}
        onChangeText={model.edit} placeholder={online ? 'Message' : 'Offline'} placeholderTextColor={theme.offline}
        style={{ ...theme.type.body, flex: 1, minHeight: 44, maxHeight: 148, padding: theme.spacing.sm, color: theme.text,
          backgroundColor: theme.sidebar, borderRadius: theme.radius.sm }} />
      {running ? <Action label="Stop" disabled={disabled} onPress={model.stop} /> : null}
      <Action label="Send" primary disabled={disabled || !model.draft.trim()} onPress={() => { bottom.current = true; model.send() }} />
    </View> : null}
  </View>
}
