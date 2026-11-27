import { useRef, useState, type ComponentRef } from 'react'
import { Pressable, ScrollView, TextInput, View } from 'react-native'
import type { Answer, TranscriptItem } from '../../../plugins/board/src/mobile/protocol'
import { errorText, offlineText, type Mobile, type Pending, type Route } from './model'
import Markdown from './Markdown'
import { Action, Body, useTheme } from './ui'

function DecisionCard({ item, canAnswer, answer }: { item: Pending; canAnswer: boolean; answer(answer: Answer): Promise<void> }) {
  const theme = useTheme()
  const [selected, setSelected] = useState<string[]>([])
  const [custom, setCustom] = useState('')
  const [confirm, setConfirm] = useState<string>()
  const [error, setError] = useState('')
  const title = item.kind === 'plan' ? 'Plan approval' : item.kind === 'tool' ? 'Tool approval' : item.kind === 'merge' ? 'Merge approval' : 'Question'
  const showsCustom = item.custom && (!item.customOption || selected.includes(item.customOption))
  const submit = (answerValue: Answer) => {
    setError('')
    void answer(answerValue).catch(failure => setError(errorText(failure)))
  }
  return <View style={{ gap: theme.spacing.sm, padding: theme.spacing.lg, backgroundColor: theme.sidebar,
    borderRadius: theme.spacing.md, borderWidth: 1, borderColor: theme.border }}>
    <Body weight="bold">{title}</Body>
    <Body>{item.title}</Body>
    {item.tool ? <Body>{item.tool}</Body> : null}
    {item.detail || item.reason ? <Markdown text={(item.detail ?? item.reason)!} /> : null}
    {item.specs?.map((spec, index) => <Body key={index}>• {spec}</Body>)}
    {item.status === 'elsewhere' ? <Body weight="600">Answered elsewhere</Body> : item.status === 'answered' ? <Body weight="600">Answered</Body> :
      item.status === 'sending' ? <Body>Sending answer…</Body> : canAnswer ? <>
        {item.options.map(option => <Pressable key={option.label} accessibilityRole={item.multi ? 'checkbox' : 'button'}
          accessibilityState={item.multi ? { checked: selected.includes(option.label) } : undefined}
          style={{ borderWidth: 1, borderColor: theme.border, borderRadius: theme.spacing.sm, padding: theme.spacing.md,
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
            backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.border, borderRadius: theme.spacing.sm }} /> : null}
        {item.multi || showsCustom ? <Action label="Submit answer" primary disabled={!selected.length && !custom.trim()}
          onPress={() => submit({ selected, ...(showsCustom && custom.trim() ? { custom: custom.trim() } : {}) })} /> : null}
      </> : null}
    {error ? <Body color={theme.warning}>{error}</Body> : null}
  </View>
}

function TranscriptRow({ item }: { item: TranscriptItem }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  if (item.kind === 'tool') return <View style={{ borderWidth: 1, borderColor: theme.border, borderRadius: theme.spacing.sm }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
      style={{ padding: theme.spacing.md, flexDirection: 'row', justifyContent: 'space-between', gap: theme.spacing.sm }}>
      <Body lines={1} weight="600" style={{ flex: 1 }}>{item.name ?? item.summary ?? 'Tool'}</Body>
      <Body>{expanded ? '⌃' : '⌄'}</Body>
    </Pressable>
    {expanded ? <Body padded>{item.excerpt ?? (item.state === 'running' ? 'The tool is running.' : 'No details are available.')}</Body> : null}
  </View>
  if (item.kind === 'assistant') return <Markdown text={item.text ?? ''} />
  return <View style={item.kind === 'user' ? { alignSelf: 'flex-end', maxWidth: '92%',
    padding: theme.spacing.md, borderRadius: theme.spacing.lg, backgroundColor: theme.selected } : undefined}>
    <Body>{item.text}</Body>
  </View>
}

export default function Chat({ model, route, running }: { model: Mobile; route: Route; running: boolean }) {
  const theme = useTheme()
  const bottom = useRef(true)
  const lastOffset = useRef(0)
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null)
  const online = model.isOnline(route.computer)
  const disabled = !online || model.submitting
  const current = model.transcript
  const cards = route.parent ? [] : model.decisions.filter(item => item.computer === route.computer && item.session === route.id)
  const timeline = [...(current?.items ?? []).map(item => ({ time: item.time, item })),
    ...cards.map(decision => ({ time: decision.time, decision }))].sort((a, b) => a.time - b.time)
  const reason = !model.connected ? 'Reconnecting…' : offlineText(route.computer)
  return <View style={{ flex: 1 }}>
    {!online && model.connected ? <View style={{ backgroundColor: theme.sidebar, paddingHorizontal: theme.spacing.lg, paddingVertical: theme.spacing.sm }}>
      <Body>{reason}</Body>
    </View> : null}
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
      {online && !current && !route.workspace ? <Body>{model.failed || 'Loading conversation…'}</Body> : null}
      {!timeline.length && (route.workspace || current) && !current?.live?.text ? <Body>{route.parent ? 'This agent has no messages yet.' : 'No messages yet.'}</Body> : null}
      {timeline.map(entry => 'item' in entry ? <TranscriptRow key={entry.item.id} item={entry.item} /> :
        <DecisionCard key={entry.decision.id} item={entry.decision} canAnswer={online} answer={answer => model.answer(entry.decision, answer)} />)}
      {current?.live?.text && online ? <TranscriptRow item={current.live} /> : null}
    </ScrollView>
    {model.error && model.connected ? <Body padded color={theme.warning}>{model.error}</Body> : null}
    {!route.parent ? <View style={{ borderTopWidth: 1, borderColor: theme.border, padding: theme.spacing.md,
      flexDirection: 'row', alignItems: 'flex-end', gap: theme.spacing.sm }}>
      <TextInput multiline maxLength={16000} accessibilityLabel="Message" editable={!disabled} value={model.draft}
        onChangeText={model.edit} placeholder={online ? 'Message' : reason} placeholderTextColor={theme.offline}
        style={{ ...theme.type.body, flex: 1, minHeight: 44, maxHeight: 148, padding: theme.spacing.sm, color: theme.text,
          backgroundColor: theme.sidebar, borderRadius: theme.spacing.sm }} />
      {running ? <Action label="Stop" disabled={disabled} onPress={model.stop} /> : null}
      <Action label="Send" primary disabled={disabled || !model.draft.trim()} onPress={() => { bottom.current = true; model.send() }} />
    </View> : null}
  </View>
}
