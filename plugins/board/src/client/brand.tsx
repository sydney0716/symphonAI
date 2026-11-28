import type { ReactNode } from 'react'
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

export function registerBrand(ctx: Context): void {
  ctx.effect(() => {
    const style = document.createElement('style')
    // The pinned account launcher puts Settings before its other signed-out rows.
    style.textContent = '[class*="_signedOutMenu"] [class$="_itemWrap"] ~ [class$="_itemWrap"]{display:none}'
    document.head.append(style)
    return () => style.remove()
  })
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark' }, SymphonAIMark))
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name' }, () => <strong>SymphonAI</strong>))
  ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({ name: 'conversation.hero.brand.mark' }, HeroMark))
  ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({ name: 'conversation.hero.frame', id: 'symphonai' }, HeroFrame))
}
