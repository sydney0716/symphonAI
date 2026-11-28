import type { Context } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

interface PresetRoster {
  options: readonly { id: string; name?: string }[]
}

export function registerLeaderLabel(ctx: Context) {
  const slot = 'conversation.session.header.actions'
  const id = 'agent-preset'
  ctx.slots.inject(slot, () => {
    let dispose: (() => void) | undefined
    let current: unknown
    const refresh = () => {
      const original = ctx.slots.entries(slot).find(entry => entry.options.id === id && entry.options.priority === undefined)
      if (current === original) return
      current = original
      dispose?.()
      dispose = undefined
      if (!original) return

      // Replay the stock component with its erased ledger metadata. The board
      // does not import the optional preset UI package's locale contract.
      const register: (options: object, component: unknown) => () => void = ctx.slots.register as never
      dispose = register.call(ctx.slots, {
        name: slot, id, order: original.options.order, priority: -10,
        locale: original.locale,
        inject: () => {
          const face = original.inject?.() ?? {}
          const hooks = face.hooks as { agentPresets?: ObservableSnapshot<PresetRoster> } | undefined
          const roster = hooks?.agentPresets
          if (!roster) return face
          let source: PresetRoster | undefined
          let display: PresetRoster
          return {
            ...face,
            hooks: {
              ...hooks,
              agentPresets: {
                subscribe: roster.subscribe,
                getSnapshot: () => {
                  const next = roster.getSnapshot()
                  if (source !== next) {
                    source = next
                    display = { ...next, options: next.options.map(row => row.id === 'leader' ? { ...row, name: 'Leader' } : row) }
                  }
                  return display
                },
              },
            },
          }
        },
      }, original.component)
    }
    const unsubscribe = ctx.slots.subscribe(slot, refresh)
    refresh()
    return () => { unsubscribe(); dispose?.() }
  })
}
