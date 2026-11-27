import { useState, type ComponentType } from 'react'
import { Button, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '@deepseek-ai/cordis'
import { computerBridge } from './computers.js'
import { InlineWarning } from './inline-warning.js'

const homeSettingsHint = 'Managed by Home'
export const remoteSettings = () => window.symphonaiShell?.computer?.remote === true

function OpenMacConfiguration() {
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  return <span>
    <Button variant="outline" size="sm" disabled={opening} onClick={() => {
      const bridge = computerBridge()
      if (!bridge) return
      setOpening(true)
      setFailed(false)
      void bridge.openConfiguration().catch(() => setFailed(true)).finally(() => setOpening(false))
    }}>Open configuration file</Button>
    <InlineWarning message={failed ? 'Could not open the Mac configuration file.' : undefined}/>
  </span>
}

export function registerRemoteSettings(ctx: Context) {
  const bridge = computerBridge()
  if (!bridge) return
  if (remoteSettings()) ctx.slots.inject('settings.action', () => ctx.slots.register({
    name: 'settings.action', id: 'open-document', order: 0, priority: -10,
  }, OpenMacConfiguration))
  ctx.effect(() => {
    // The stock navigation enumerates all entries, including shadowed ones.
    const style = document.createElement('style')
    style.textContent = '[data-shortcut-modal="settings"] nav button:has(>span:last-child:empty){display:none}'
    document.head.append(style)
    return () => style.remove()
  })
  ctx.effect(() => {
    let dispose: (() => void) | undefined
    let revision = 0
    const refresh = () => {
      const attempt = ++revision
      void bridge.snapshot().then(snapshot => {
        if (attempt !== revision) return
        const managed = snapshot.defaultId !== window.symphonaiShell?.computer?.id
        if (managed && !dispose) {
          dispose = ctx.slots.inject('settings.section', () => {
            const original = ctx.slots.entriesOfSlot('settings.section').find(entry => entry.options.id === 'models')
            if (!original) return () => {}
            const Stock = original.component as ComponentType<Record<string, unknown>>
            return ctx.slots.register({
              name: 'settings.section', id: 'models', order: original.options.order ?? 10, label: '',
              priority: -10, inject: () => original.inject?.() ?? {},
            }, (props: Record<string, unknown>) => <Tooltip label={homeSettingsHint} side="bottom">
              <div title={homeSettingsHint} tabIndex={0}>
                <fieldset disabled style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                  <Stock {...props} renderSlot={() => null}/>
                </fieldset>
              </div>
            </Tooltip>)
          })
        } else if (!managed && dispose) { dispose(); dispose = undefined }
      }).catch(() => {})
    }
    const unsubscribe = bridge.subscribe(refresh)
    refresh()
    return () => { revision++; unsubscribe(); dispose?.() }
  })
}
