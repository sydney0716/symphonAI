import { createPrivateKey, randomUUID, sign } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

type ServiceAccount = { project_id: string; client_email: string; private_key: string }
export type PushEvent = {
  key: string
  title: string
  state?: 'Question' | 'Problem' | 'Done'
  reply: string
  computer: 'ubuntu' | 'mac'
  session: string
  reveal?: string
}
type Presence = { active: boolean; view?: { computer: PushEvent['computer']; session: string } }
type EventRecord = PushEvent & { id: string; expires: number; sent: string[]; delivered: string[]; opened?: boolean; question?: string }
type Journal = { active: string[]; events: EventRecord[] }
const day = 24 * 60 * 60_000
const oauth = 'https://oauth2.googleapis.com/token'
const scope = 'https://www.googleapis.com/auth/firebase.messaging'
export const invalidPushKey = 'Not a Firebase service-account key.'
const optional = (file: string) => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error
})
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

function serviceAccount(text: unknown): ServiceAccount {
  try {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 8192) throw new Error()
    const { type, project_id, client_email, private_key } = JSON.parse(text)
    if (type !== 'service_account' || typeof project_id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(project_id) ||
        typeof client_email !== 'string' || !/^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/u.test(client_email) ||
        createPrivateKey(private_key).asymmetricKeyType !== 'rsa') throw new Error()
    return { project_id, client_email, private_key }
  } catch { throw new Error(invalidPushKey) }
}

export function createHomePush(directory: string, publish: (file: string, text: string) => Promise<void>, send = fetch) {
  const keyFile = join(directory, 'firebase-push.json')
  const journalFile = join(directory, 'push-events.json')
  const tokenFile = (fingerprint: string) => join(directory, 'push-device-' + fingerprint)
  const disabledFile = (fingerprint: string) => join(directory, 'push-disabled-' + fingerprint)
  const enabled = async (device: string) => (await optional(disabledFile(device))) === undefined
  let access: { account: string; token: string; expires: number } | undefined
  const phones = new Map<string, { expires: number; view?: Presence['view'] }>()
  let tail = Promise.resolve<unknown>(undefined)
  const transact = <T>(operation: () => Promise<T>) => {
    const next = tail.catch(() => {}).then(operation)
    tail = next
    return next
  }
  const readJournal = async (): Promise<Journal> => {
    const saved = await optional(journalFile)
    return saved ? JSON.parse(saved) as Journal : { active: [], events: [] }
  }
  const save = (journal: Journal) => publish(journalFile, JSON.stringify(journal))
  const keySet = async () => (await optional(keyFile)) !== undefined
  const changeKey = (json: unknown) => transact(async () => {
    if (json === null) await rm(keyFile, { force: true })
    else await publish(keyFile, JSON.stringify(serviceAccount(json)))
    access = undefined
  })
  async function bearer(account: ServiceAccount, accountText: string) {
    if (access?.account === accountText && access.expires > Date.now()) return access.token
    const iat = Math.floor(Date.now() / 1000)
    const assertion = encode({ alg: 'RS256', typ: 'JWT' }) + '.' +
      encode({ iss: account.client_email, scope, aud: oauth, iat, exp: iat + 3600 })
    const response = await send(oauth, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: assertion + '.' + sign('RSA-SHA256', Buffer.from(assertion), account.private_key).toString('base64url') }),
    })
    if (!response.ok) { await response.body?.cancel(); throw new Error('FCM token exchange failed') }
    const { access_token, expires_in } = await response.json() as { access_token?: string; expires_in?: number }
    if (typeof access_token !== 'string' || typeof expires_in !== 'number' || !Number.isFinite(expires_in)) throw new Error('Invalid FCM token response')
    access = { account: accountText, token: access_token, expires: Date.now() + (expires_in - 60) * 1000 }
    return access_token
  }
  const validDevice = (value: string) => /^[a-f0-9]{64}$/u.test(value)
  const markOpened = (journal: Journal, view: Presence['view']) => {
    if (!view) return
    for (const event of journal.events) {
      if (event.state !== 'Question' && event.computer === view.computer && event.session === view.session)
        event.opened = true
    }
  }
  async function publishEvents(homeEvents: PushEvent[], devices: string[], mac?: { presence: Presence; events: PushEvent[] }) {
    const accountText = await optional(keyFile)
    if (!accountText) return
    const account = JSON.parse(accountText) as ServiceAccount
    const now = Date.now()
    const events = [...homeEvents, ...(mac?.events ?? [])]
    const enrolled = new Set(devices.filter(validDevice))
    for (const [device, phone] of phones)
      if (!enrolled.has(device) || phone.expires <= now) phones.delete(device)
    const quiet = () => mac?.presence.active || [...phones.values()].some(phone => phone.expires > Date.now())
    const messages = await transact(async () => {
      const journal = await readJournal()
      const before = JSON.stringify(journal)
      const seen = new Set([...journal.active, ...journal.events.filter(item => item.expires > now).map(item => item.key)])
      journal.active = events.map(event => event.key).sort()
      journal.events = journal.events.filter(event => event.expires > now)
      for (const event of events) if (!seen.has(event.key)) {
        seen.add(event.key)
        journal.events.push({ ...event, id: randomUUID(), expires: now + day, sent: [], delivered: [] })
      }
      if (mac?.presence.active) markOpened(journal, mac.presence.view)
      for (const phone of phones.values()) if (phone.expires > Date.now()) markOpened(journal, phone.view)
      const open = new Set(journal.active)
      const messages: { event: EventRecord; token: string; device: string }[] = []
      for (const device of enrolled) {
        if (quiet()) break
        if (!await enabled(device)) continue
        const token = await optional(tokenFile(device))
        if (!token) continue
        for (const event of journal.events) {
          if (!open.has(event.key) || event.opened || event.sent.includes(device)) continue
          event.sent.push(device)
          messages.push({ event, token, device })
        }
      }
      if (before !== JSON.stringify(journal)) await save(journal)
      return messages
    })
    const deferred = new Map<string, Set<string>>()
    for (const { event, token, device } of messages) {
      try {
        if (await optional(keyFile) !== accountText || await optional(tokenFile(device)) !== token) continue
        const authorization = quiet() ? undefined : 'Bearer ' + await bearer(account, accountText)
        if (!authorization || !await enabled(device) || quiet()) {
          const waiting = deferred.get(event.id) ?? new Set()
          waiting.add(device)
          deferred.set(event.id, waiting)
          continue
        }
        const response = await send(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
          headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: { token, data: { eventId: event.id },
            android: { priority: 'HIGH', ttl: Math.max(0, Math.floor((event.expires - Date.now()) / 1000)) + 's' } } }),
        })
        await response.body?.cancel()
        if (response.status === 401) access = undefined
        if (!response.ok) throw new Error('FCM rejected the wake message')
      } catch { console.error('Could not send a phone push notification.') }
    }
    if (deferred.size) await transact(async () => {
      const journal = await readJournal()
      for (const event of journal.events) {
        const waiting = deferred.get(event.id)
        if (waiting) event.sent = event.sent.filter(device => !waiting.has(device))
      }
      await save(journal)
    })
  }
  return {
    keySet, changeKey, publishEvents,
    removeDevice: (fingerprint: string) => transact(async () => {
      phones.delete(fingerprint)
      if (validDevice(fingerprint)) {
        await rm(tokenFile(fingerprint), { force: true })
        await rm(disabledFile(fingerprint), { force: true })
      }
    }),
    async request(device: string, method: string, path: string, body?: Record<string, unknown>, enrolled?: () => Promise<boolean>) {
      if (!validDevice(device)) return { status: 401, body: { error: 'Unauthorized.' } }
      if (path === 'preferences') {
        if (method === 'GET') return { status: 200, body: { enabled: await enabled(device) } }
        if (method === 'POST') {
          const value = body?.enabled
          if (typeof value !== 'boolean') return { status: 400, body: { error: 'Invalid notification preference.' } }
          return transact(async () => {
            if (enrolled && !await enrolled()) return { status: 401, body: { error: 'Unauthorized.' } }
            if (value) await rm(disabledFile(device), { force: true })
            else await publish(disabledFile(device), 'off\n')
            return { status: 200, body: { enabled: value } }
          })
        }
      }
      if (method === 'POST' && path === 'presence') {
        const view = body?.view as Presence['view']
        if (typeof body?.active !== 'boolean' || view !== undefined &&
          (!view || !['ubuntu', 'mac'].includes(view.computer) || typeof view.session !== 'string' ||
            !/^[A-Za-z0-9_-]{1,200}$/u.test(view.session))) return { status: 400, body: { error: 'Invalid presence.' } }
        if (enrolled && !await enrolled()) return { status: 401, body: { error: 'Unauthorized.' } }
        if (body.active) phones.set(device, { expires: Date.now() + 60_000, view })
        else phones.delete(device)
        if (body.active && view) await transact(async () => {
          const journal = await readJournal()
          const before = JSON.stringify(journal)
          markOpened(journal, view)
          if (before !== JSON.stringify(journal)) await save(journal)
        })
        return { status: 200, body: {} }
      }
      if (method === 'POST' && path === 'token') {
        const token = body?.token
        if (typeof token !== 'string' || !/^[A-Za-z0-9_:-]{1,4096}$/u.test(token)) return { status: 400, body: { error: 'Invalid push token.' } }
        return transact(async () => {
          if (enrolled && !await enrolled()) return { status: 401, body: { error: 'Unauthorized.' } }
          await publish(tokenFile(device), token)
          return { status: 200, body: {} }
        })
      }
      const match = /^events\/([a-f0-9-]{36})$/u.exec(path)
      if (method === 'GET' && match) return transact(async () => {
        const journal = await readJournal()
        const event = journal.events.find(item => item.id === match[1] && item.expires > Date.now() && item.sent.includes(device))
        if (!event) return { status: 404, body: { error: 'Event unavailable.' } }
        if (!event.delivered.includes(device)) {
          event.delivered.push(device)
          await save(journal)
        }
        const { id, title, state, computer, session, reveal } = event
        return { status: 200, body: { id, title, state, reply: event.reply ?? event.question ?? '', computer, session, reveal } }
      })
      return { status: 404, body: { error: 'Route not found.' } }
    },
  }
}
