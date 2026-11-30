import { createContext, useContext, useState, type ReactNode } from 'react'
import { Button, Menu, MenuItemButton, Tooltip, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'

const CloseSettingsMenu = createContext(() => {})

export function SettingsActions({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <Menu open={open} portal autoFocus align="end" className="symphonai-settings-actions" onClose={() => setOpen(false)}
    anchor={<Button size="sm" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(value => !value)}>…</Button>}>
    <CloseSettingsMenu.Provider value={() => setOpen(false)}>{children}</CloseSettingsMenu.Provider>
  </Menu>
}

export function SettingsMenuItem({ children, onClick, disabled, reason }: {
  children: ReactNode; onClick(): void; disabled?: boolean; reason?: string
}) {
  const close = useContext(CloseSettingsMenu)
  return <MenuItemButton onSelect={() => { close(); onClick() }} disabled={disabled} disabledReason={reason}>{children}</MenuItemButton>
}

export function SettingsSelect({ label, value, items, onSelect, disabled, reason }: {
  label: string; value: string; items: readonly MenuEntry[]; onSelect(id: string): void; disabled?: boolean; reason?: string
}) {
  const [open, setOpen] = useState(false)
  const selected = items.find(item => item.id === value)
  const control = <Menu open={open && !disabled} portal autoFocus selectedId={value} items={items} onClose={() => setOpen(false)}
    onSelect={id => { setOpen(false); onSelect(id) }}
    anchor={<Button size="sm" variant="outline" className="symphonai-settings-select" disabled={disabled}
      aria-label={label} aria-haspopup="menu" aria-expanded={open && !disabled} onClick={() => setOpen(value => !value)}>
      <span>{selected && 'label' in selected ? selected.label : value}</span><span aria-hidden="true">⌄</span>
    </Button>}/>
  return reason ? <Tooltip label={reason}><span className="symphonai-settings-select-wrap" title={reason} tabIndex={0}>{control}</span></Tooltip> :
    <span className="symphonai-settings-select-wrap">{control}</span>
}

export function SettingsWarning({ message }: { message?: string }) {
  return message ? <> <Tooltip label={message}><span className="symphonai-settings-warning" title={message} aria-label={message} role="status" tabIndex={0}>⚠</span></Tooltip></> : null
}
