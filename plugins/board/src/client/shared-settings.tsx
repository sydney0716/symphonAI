import { useState, type ComponentType } from 'react'
import { Button, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '@deepseek-ai/cordis'
import { computerBridge } from './computers.js'
import { InlineWarning } from './inline-warning.js'

export const macSettingsHint = 'Change this on This Mac.'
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
  if (!remoteSettings()) return
  ctx.slots.inject('settings.action', () => ctx.slots.register({
    name: 'settings.action', id: 'open-document', order: 0, priority: -10,
  }, OpenMacConfiguration))
  ctx.effect(() => {
    // The stock navigation enumerates all entries, including shadowed ones.
    const style = document.createElement('style')
    style.textContent = '[data-shortcut-modal="settings"] nav button:has(>span:last-child:empty){display:none}'
    document.head.append(style)
    return () => style.remove()
  })
  ctx.slots.inject('settings.section', () => {
    const original = ctx.slots.entriesOfSlot('settings.section').find(entry => entry.options.id === 'models')
    if (!original) return () => {}
    const Stock = original.component as ComponentType<Record<string, unknown>>
    return ctx.slots.register({
      name: 'settings.section', id: 'models', order: original.options.order ?? 10, label: '',
      priority: -10,
      inject: () => original.inject?.() ?? {},
    }, (props: Record<string, unknown>) => <Tooltip label={macSettingsHint} side="bottom">
      <div title={macSettingsHint} tabIndex={0}>
        <fieldset disabled style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
          <Stock {...props} renderSlot={() => null}/>
        </fieldset>
      </div>
    </Tooltip>)
  })
}
