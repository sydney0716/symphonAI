import type { ReactNode } from 'react'
import { Button, IconSettingsOutlineMedium, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

// The desktop bundle provides these slots, but its sidebar is not a board dependency.
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.brand.mark': { kind: 'single'; scope: 'root'; owner: { size: number } }
    'sidebar.brand.name': { kind: 'single'; scope: 'root'; owner: { children?: never } }
  }
}

export function SymphonAIMark({ size }: { size: number }) {
  return <span aria-hidden="true" className="symphonai-settings-icon"
    data-small={size < 20 || undefined} style={{ width: size, height: size }}>♫</span>
}

function HeroMark({ size }: PropsRuntime<'conversation.hero.brand.mark'>) {
  return <span className="symphonai-hero-mark">
    <SymphonAIMark size={size}/>
    <span>What should we build?</span>
  </span>
}

function HeroFrame({ children, hero }: PropsRuntime<'conversation.hero.frame'> & { children: ReactNode }) {
  return <div className={hero ? 'symphonai-hero-frame' : undefined} style={{ display: 'contents' }}>
    {children}
  </div>
}

function SettingsButton({ wide, openSettings, settingsShortcut }: PropsRuntime<'settings.launcher'>) {
  const button = <Button type="button" size="sm" icon={<IconSettingsOutlineMedium size={16}/>}
    aria-label="Settings" aria-keyshortcuts={settingsShortcut?.aria} onClick={() => openSettings()}>
    {wide && 'Settings'}
  </Button>
  return wide ? button : <Tooltip label="Settings">{button}</Tooltip>
}

export function registerBrand(ctx: Context): void {
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark' }, SymphonAIMark))
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name' }, () => <strong>SymphonAI</strong>))
  ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({ name: 'conversation.hero.brand.mark' }, HeroMark))
  ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({ name: 'conversation.hero.frame', id: 'symphonai' }, HeroFrame))
  ctx.slots.inject('settings.launcher', () => ctx.slots.register({ name: 'settings.launcher', priority: -10 }, SettingsButton))
}
