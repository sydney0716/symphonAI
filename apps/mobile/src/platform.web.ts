import type { Agents, Answer, Computer, Conversation, Device, ModelCatalog, PhoneDecision, Preview, SendBody, SlotModel, TeamSlot, Transcript, Workspace } from '../../../plugins/board/src/mobile/protocol'
import { RequestError, type Stream, type Transport } from './transport'

const address = 'https://home.example.net:8443/'
const decks: Record<Computer, Workspace[]> = {
  ubuntu: [{ id: 'studio', title: 'Studio' }, { id: 'research', title: 'Research' }, { id: 'ungrouped', title: 'Without a workspace' }],
  mac: [{ id: 'local', title: 'Local work', available: false }],
}
const now = Date.now()
const row = (id: string, title: string, minutes: number, waiting = false, available = true): Conversation => ({
  id, title, updatedAt: now - minutes * 60_000, running: false, waiting, available,
})
const catalog: Record<string, Conversation[]> = {
  studio: [row('release', 'Release notes', 4, true), row('layout', 'Navigation sketch', 35)],
  research: [row('brief', 'Research brief', 90, true)], local: [row('mac-notes', 'Local meeting notes', 65, false, false)],
  ungrouped: [],
}
const plan: PhoneDecision = {
  id: 'plan', session: 'release', conversation: 'Release notes', time: now - 220_000, kind: 'plan',
  title: 'Prepare the release notes?', detail: 'Summarize the verified changes and include the upgrade steps.',
  specs: ['Write the overview', 'Check the upgrade instructions'], options: [{ label: 'Approve' }, { label: 'Request changes' }],
  custom: false, multi: false,
}
const question: PhoneDecision = {
  id: 'question', session: 'brief', conversation: 'Research brief', time: now - 100_000, kind: 'question',
  title: 'Which audience is this brief for?', options: [{ label: 'Engineering' }, { label: 'Design' }], custom: true, multi: false,
}
const sampleModels: ModelCatalog = {
  models: [
    { provider: 'codex-cli', model: 'gpt-5.3-codex', name: 'gpt-5.3-codex', providerName: 'Codex' },
    { provider: 'codex-cli', model: 'gpt-5.4', name: 'gpt-5.4', providerName: 'Codex' },
    { provider: 'agy-cli', model: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', providerName: 'Gemini' },
    { provider: 'anthropic', model: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', providerName: 'Anthropic' },
  ],
  planUsage: {
    'codex-cli': { fiveHour: 62, weekly: 29 },
    'agy-cli': { fiveHour: 84, weekly: 71 },
  },
}
const sampleSlots: TeamSlot[] = [
  {
    number: 1, title: 'Implementer', editable: true,
    model: { provider: 'codex-cli', model: 'gpt-5.3-codex' },
    state: 'running', spec: 'Write the overview', workId: 'S1', running: true, since: now - 60_000,
  },
  {
    number: 2, title: 'Implementer', editable: true,
    model: { provider: 'agy-cli', model: 'gemini-2.5-pro' },
    state: 'idle',
  },
  {
    number: 3, title: 'Implementer', editable: true,
    model: '',
    state: 'idle',
  },
]
const agents: Agents = { agents: [
  { id: 'release', title: 'Leader', state: 'waiting' },
  { id: 'editor', title: 'Implementer', state: 'running', spec: 'Write the overview', workId: 'S1', running: true, since: now - 60_000 },
], slots: sampleSlots, phaseRuns: [] }
const ports: Preview[] = [
  { id: 'site', name: 'Documentation', port: 4173, state: 'running', address: 'https://4173.home.example.net:8443/' },
  { id: 'draft', name: 'Draft site', port: 5173, state: 'stopped', address: 'https://5173.home.example.net:8443/' },
]
const base: Record<string, Transcript> = {
  release: { running: false, items: [
    { id: 'ask', time: now - 340_000, kind: 'user', text: 'Prepare the release notes for the mobile update.' },
    { id: 'tool', time: now - 320_000, kind: 'tool', name: 'Read release checklist', excerpt: 'The tool completed.', state: 'finished' },
    { id: 'reply', time: now - 300_000, kind: 'assistant', text: [
      '## Release checklist', 'The mobile update is ready to document.',
      '- Keep existing pairings.\n- Include the update steps.',
      '| Area | Status |\n| --- | --- |\n| Chat | Ready |\n| Preview | Ready |',
      '`pnpm run android:build`', '[Expo documentation](https://docs.expo.dev/)',
    ].join('\n\n') },
  ] },
  brief: { running: false, items: [{ id: 'brief-ask', time: now - 180_000, kind: 'user', text: 'Put together a research brief.' }] },
}
let currentAddress: string | undefined = address
let lastConversation: string | null = JSON.stringify({ computer: 'ubuntu', id: 'release', title: 'Release notes' })
let pending = [plan, question]
let seq = 0
let nextId = 0
let notifications = true
const folds = new Map<string, boolean>()
const drafts = new Map<string, string>()
const listeners = new Set<(event: Stream) => void>()
const replies = new Map<string, ReturnType<typeof setTimeout>>()
const devices: Device[] = [{ id: 'ubuntu', title: 'Ubuntu', state: 'connected' }, { id: 'mac', title: 'This Mac', state: 'offline' }]
function notify(type: 'list.changed' | 'decision.changed' | 'conversation.changed' | 'agents.changed', session?: string) {
  const frame = { seq: ++seq, event: { type, session, computer: 'ubuntu' as const } }
  for (const listener of listeners) listener({ kind: 'frame', frame })
}
function send(id: string, body: SendBody) {
  const old = base[id] ?? { running: false, items: [] }
  base[id] = { running: true, items: [...old.items, { id: body.requestId, time: Date.now(), kind: 'user', text: body.text }] }
  notify('list.changed', id)
  const reply = 'The sample reply is ready.\n\n- Saved your message.\n- Updated the conversation.'
  clearTimeout(replies.get(id))
  const time = Date.now()
  const item = { id: 'reply-' + body.requestId, time, kind: 'assistant' as const, text: reply.slice(0, 30) }
  replies.set(id, setTimeout(() => {
    base[id].live = item
    notify('conversation.changed', id)
    replies.set(id, setTimeout(() => {
      const current = base[id]
      base[id] = { running: false, items: [...current.items, { ...item, text: reply }] }
      replies.delete(id)
      notify('list.changed', id)
    }, 1200))
  }, 400))
}

export const transport: Transport = {
  settings: () => ({ address: currentAddress, lastConversation }),
  rememberConversation: route => { lastConversation = route },
  loadDraft: route => drafts.get(route) ?? '',
  saveDraft: (route, text) => { drafts.set(route, text) },
  isFolded: section => folds.get(section) ?? false,
  setFolded: (section, folded) => { folds.set(section, folded) },
  pairingAddress: link => link === 'symphonai://pair?sample' ? address : null,
  scan: async () => 'symphonai://pair?sample',
  pair: async () => { currentAddress = address; return address },
  removePairing: async () => { currentAddress = undefined; lastConversation = null; drafts.clear() },
  events(listener) {
    listeners.add(listener)
    queueMicrotask(() => { if (listeners.has(listener)) listener({ kind: 'open' }) })
    return () => { listeners.delete(listener) }
  },
  async request(method, path, body) {
    const url = new URL(path, address)
    if (!currentAddress) throw new RequestError('Connect to SymphonAI first.', 401)
    if (url.pathname === '/v1/push/preferences') {
      if (method === 'POST') notifications = (body as { enabled: boolean }).enabled
      return { enabled: notifications }
    }
    if (url.pathname === '/v1/info') return { apiVersion: 1, serverVersion: 'sample', computers: devices }
    const [, , , raw, area, id, action] = url.pathname.split('/')
    const owner = raw as Computer
    if (method === 'GET' && area === 'workspaces') return id ? {
      conversations: (catalog[id] ?? []).map(item => ({ ...item, waiting: pending.some(decision => decision.session === item.id), running: base[item.id]?.running ?? false })),
    } : { workspaces: decks[owner] }
    if (owner === 'mac') throw new RequestError('This Mac is offline.', 503)
    if (method === 'GET') {
      if (area === 'decisions') return { decisions: pending }
      if (area === 'conversations') return base[id] ?? { items: [], running: false }
      if (area === 'models') return sampleModels
      if (area === 'agents') return {
        agents: url.searchParams.has('running') ? agents.agents.filter(agent => agent.running) :
          url.searchParams.get('conversation') === 'release' ? agents.agents : [],
        slots: url.searchParams.get('conversation') === 'release' ? sampleSlots.map(slot => ({ ...slot })) : [],
        phaseRuns: [],
      }
      if (area === 'specs' && id === 'release' && action === 'S1') return {
        id: 'S1', name: 'Write the overview', sections: [{ title: 'Goal', body: 'Summarize the verified changes for the release notes.' }],
      }
      if (area === 'previews') return { previews: ports }
    } else {
      if (area === 'decisions') {
        const decision = pending.find(item => item.id === id)
        if (!decision) throw new RequestError('Decision is no longer pending.', 409)
        const { answer } = body as { answer: Answer }
        if (!answer.selected.length && !answer.custom) throw new RequestError('Enter an answer.', 400)
        pending = pending.filter(item => item.id !== id)
        notify('decision.changed')
        return { ok: true }
      }
      if (area === 'conversations' && !id) {
        const input = body as SendBody & { workspace: string }
        const created = 'new-' + ++nextId
        catalog[input.workspace] = [row(created, input.text.trim().slice(0, 36), 0), ...(catalog[input.workspace] ?? [])]
        send(created, input)
        return { id: created }
      }
      if (action === 'slots') {
        const input = body as { slot: number; model: SlotModel }
        const slot = sampleSlots.find(item => item.number === input.slot)
        if (!slot) throw new RequestError('Invalid slot model.', 400)
        slot.model = input.model
        notify('agents.changed', id)
        return { slot_models: Object.fromEntries(sampleSlots.map(item => [String(item.number), item.model])) }
      }
      if (action === 'messages') { send(id, body as SendBody); return {} }
      if (action === 'stop') {
        clearTimeout(replies.get(id))
        replies.delete(id)
        if (base[id]) base[id] = { ...base[id], running: false, live: undefined }
        notify('list.changed', id)
        return {}
      }
    }
    throw new RequestError('The request is unavailable.', 404)
  },
}

// A web-only desktop stand-in for demonstrating the first-answer-wins update.
if (typeof window !== 'undefined') window.addEventListener('sample-desktop-answer', () => {
  pending = pending.filter(item => item.id !== question.id)
  notify('decision.changed')
})
