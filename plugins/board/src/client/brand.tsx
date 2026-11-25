import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'

// The desktop bundle provides these slots, but its sidebar is not a board dependency.
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.brand.mark': { kind: 'single'; scope: 'root'; owner: { size: number } }
    'sidebar.brand.name': { kind: 'single'; scope: 'root'; owner: { children?: never } }
  }
}

export function SymphonAIMark({ size }: { size: number }) {
  return <span aria-hidden="true" className="symphonai-settings-icon"
    style={{ display: 'inline-grid', placeItems: 'center', width: size, height: size, fontSize: size, lineHeight: 1 }}>♫</span>
}

function HeroMark({ size }: PropsRuntime<'conversation.hero.brand.mark'>) {
  return <span className="symphonai-hero-mark">
    <SymphonAIMark size={size}/>
    <span>What should we build?</span>
  </span>
}

function HeroFrame({ children, hero }: PropsRuntime<'conversation.hero.frame'> & { children: ReactNode }) {
  return <div className={hero ? 'symphonai-hero-frame' : undefined} style={{ display: 'contents' }}>
    {hero && <style>{`
      .symphonai-hero-frame [class$="_fishHitbox"]{width:auto;height:auto;cursor:default}
      .symphonai-hero-frame [class$="_titleGroup"]{display:none}
      .symphonai-hero-mark{display:inline-flex;align-items:center;gap:8px}
    `}</style>}
    {children}
  </div>
}

function SettingsMenu({ wide, openSettings, settingsShortcut }: PropsRuntime<'settings.launcher'>) {
  return <details className="symphonai-more" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
  }} onKeyDown={event => {
    if (event.key !== 'Escape' || !event.currentTarget.open) return
    event.stopPropagation()
    event.currentTarget.open = false
    event.currentTarget.querySelector('summary')?.focus()
  }}>
    <summary aria-label="More" title="More">{wide ? '•••  More' : '•••'}</summary>
    <button type="button" aria-keyshortcuts={settingsShortcut?.aria} onClick={event => {
      const menu = event.currentTarget.closest('details')
      if (menu) menu.open = false
      openSettings()
    }}>Settings</button>
  </details>
}

export function registerBrand(ctx: Context): void {
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark' }, SymphonAIMark))
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name' }, () => <strong>SymphonAI</strong>))
  ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({ name: 'conversation.hero.brand.mark' }, HeroMark))
  ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({ name: 'conversation.hero.frame', id: 'symphonai' }, HeroFrame))
  ctx.slots.inject('settings.launcher', () => ctx.slots.register({ name: 'settings.launcher', priority: -10 }, SettingsMenu))
}
