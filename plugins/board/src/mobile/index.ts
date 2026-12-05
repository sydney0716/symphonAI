import { X509Certificate } from 'node:crypto'
import { access, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { startMobile, type HomePush } from './api.js'
import { mobileData, type Preview } from './adapter.js'
import { handleDecisions } from './decisions.js'
import type { PriceOverride } from '../usage.js'

export function registerMobile(ctx: Context, overrides: () => readonly PriceOverride[]) {
  if (!process.env.SYMPHONAI_MOBILE) return
  const raw = JSON.parse(process.env.SYMPHONAI_MOBILE) as {
    computer: 'mac' | 'ubuntu'; port: number; version: string; secret?: string; secretFile?: string; deviceRoot?: string; phoneFile?: string
  }
  if (!['mac', 'ubuntu'].includes(raw.computer)) throw new Error('Invalid mobile computer.')
  ctx.inject(['symphonaiBoard', 'sessionController', 'workspaceRegistry'], scope => {
    const lifetime = new AbortController()
    scope.effect(() => {
      let close: (() => void) | undefined
      async function start() {
        const secret = raw.secretFile ? (await readFile(raw.secretFile, 'utf8')).trim() : raw.secret
        if (!secret) throw new Error('Mobile secret is missing.')
        if (lifetime.signal.aborted) return
        async function certificates() {
          if (!raw.deviceRoot || !raw.phoneFile) return []
          try { await access(raw.phoneFile) } catch { return [] }
          const root = raw.deviceRoot
          const names = await readdir(join(root, 'trusted')).catch(() => [])
          const now = Date.now()
          return (await Promise.all(names.filter(name => /^[0-9a-f-]{36}\.pem$/.test(name)).map(async name => {
            try {
              const cert = new X509Certificate(await readFile(join(root, 'trusted', name)))
              if (cert.validFromDate.getTime() > now || cert.validToDate.getTime() <= now) return
              const record = JSON.parse(await readFile(join(root, 'devices', name.replace(/\.pem$/, '.json')), 'utf8')) as { name: string }
              if (typeof record.name === 'string') return { fingerprint: cert.fingerprint256.replaceAll(':', '').toLowerCase(), name: record.name }
            } catch { /* A concurrently removed or unreadable device is not enrolled. */ }
          }))).flatMap(row => row ? [row] : [])
        }
        const enrolled = async () => (await certificates()).length > 0
        const device = async (fingerprint: string) => (await certificates()).find(row => row.fingerprint === fingerprint)?.name
        const decisions = handleDecisions(scope, () => raw.computer === 'ubuntu' ? enrolled() : Promise.resolve(listener.phoneAvailable()))
        close = decisions.close
        const previews = async () => raw.computer === 'ubuntu'
          ? (scope.get('symphonaiMobilePreviews') as (() => Preview[]) | undefined)?.() ?? [] : []
        const push = () => (scope.get('symphonaiHomePush') as (() => HomePush | undefined) | undefined)?.()
        const data = mobileData(scope, previews, decisions, raw.computer, overrides)
        const listener = startMobile({ computer: raw.computer, port: raw.port, version: raw.version, secret, enrolled, device, push,
          pushEvents: data.pushEvents,
          registryFile: raw.computer === 'ubuntu' ? dshHomePath('symphonai', 'mac-session-registry.json') : undefined },
          data)
        let checking = false
        const timer = raw.computer === 'ubuntu' ? setInterval(() => {
          if (checking) return
          checking = true
          void (async () => {
            const sender = push()
            if (!sender || !await sender.keySet() || lifetime.signal.aborted) return
            const devices = await certificates()
            if (!devices.length) return
            const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
            const [events, mac] = await Promise.all([data.pushEvents(signal), listener.macPushSnapshot(signal)])
            if (!lifetime.signal.aborted) await sender.publishEvents(events, devices.map(device => device.fingerprint), mac)
          })().catch(() => scope.logger('symphonai-mobile').warn('Could not update phone push events.')).finally(() => { checking = false })
        }, 3000).unref() : undefined
        close = () => { clearInterval(timer); listener.close(); decisions.close() }
        await listener.ready
      }
      void start().catch(() => {
        close?.()
        close = undefined
        if (!lifetime.signal.aborted) scope.logger('symphonai-mobile').warn('Could not start the mobile listener.')
      })
      return () => { lifetime.abort(); close?.() }
    })
  })
}
