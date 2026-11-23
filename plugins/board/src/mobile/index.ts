import { X509Certificate } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { startMobile, type MobileConfig } from './api.js'
import { mobileData } from './adapter.js'

export const name = 'symphonai-mobile'
export const inject = ['symphonaiBoard', 'sessionController', 'workspaceRegistry']

export type Config = Omit<MobileConfig, 'device' | 'mac'> & { deviceRoot?: string }

export function apply(ctx: Context, config: Config) {
  const { deviceRoot } = config
  async function device(fingerprint: string) {
    if (!deviceRoot) return
    const names = await readdir(join(deviceRoot, 'trusted')).catch(() => [])
    for (const name of names) {
      if (!/^[0-9a-f-]{36}\.pem$/.test(name)) continue
      try {
        const certificate = new X509Certificate(await readFile(join(deviceRoot, 'trusted', name)))
        if (certificate.fingerprint256.replaceAll(':', '').toLowerCase() !== fingerprint ||
            certificate.validFromDate.getTime() > Date.now() || certificate.validToDate.getTime() <= Date.now()) continue
        const record: unknown = JSON.parse(await readFile(join(deviceRoot, 'devices', name.replace(/\.pem$/, '.json')), 'utf8'))
        if (record && typeof record === 'object' && 'name' in record && typeof record.name === 'string') return record.name
      } catch { /* A concurrently removed or unreadable device is not enrolled. */ }
    }
  }
  ctx.effect(() => {
    const listener = startMobile({ ...config, device }, mobileData(ctx))
    void listener.ready.catch(() => ctx.logger('symphonai-mobile').warn('Could not start the mobile listener.'))
    return listener.close
  })
}
