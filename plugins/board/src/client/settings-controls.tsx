import { createContext, useContext, useState, type ReactNode } from 'react'
import { Button, Menu, MenuItemButton, Tooltip, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'

const CloseSettingsMenu = createContext(() => {})

export function SettingsActions({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <Menu open={open} portal autoFocus align="end" className="settings-actions" onClose={() => setOpen(false)}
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
    anchor={<Button size="sm" variant="outline" className="settings-select" disabled={disabled}
      aria-label={label} aria-haspopup="menu" aria-expanded={open && !disabled} onClick={() => setOpen(value => !value)}>
      <span>{selected && 'label' in selected ? selected.label : value}</span><span aria-hidden="true">⌄</span>
    </Button>}/>
  return reason ? <Tooltip label={reason}><span className="settings-select-wrap" title={reason} tabIndex={0}>{control}</span></Tooltip> :
    <span className="settings-select-wrap">{control}</span>
}

export function SettingsWarning({ message }: { message?: string }) {
  return message ? <> <Tooltip label={message}><span className="settings-warning" title={message} aria-label={message} role="status" tabIndex={0}>⚠</span></Tooltip></> : null
}

export const settingsTableStyles = `
.symphonai-settings{min-inline-size:0;max-inline-size:100%;container-type:inline-size;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13)}
.symphonai-settings .settings-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.symphonai-settings .settings-heading :is(h2,h3){margin:0;font:var(--dsw-font-base-16);font-weight:500}
.symphonai-settings .settings-actions,.settings-select-wrap{min-width:0}
.settings-select-wrap{display:block}
.settings-select{max-width:100%;min-width:0}
.settings-select>span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.settings-select>span:last-child{flex:none}
.settings-warning{color:var(--dsw-alias-state-warn-label);margin-inline-start:3px}
.symphonai-settings .settings-muted{color:var(--dsw-alias-label-secondary)}
.symphonai-settings .settings-table-frame{border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill);overflow:auto}
.symphonai-settings .settings-table,.symphonai-settings-modal .settings-table{width:100%;border-collapse:collapse;text-align:start}
.symphonai-settings .settings-table :is(th,td),.symphonai-settings-modal .settings-table :is(th,td){padding:8px 10px;border-block-end:0.5px solid var(--dsw-alias-border-l3);vertical-align:middle;text-align:start}
.symphonai-settings .settings-table th,.symphonai-settings-modal .settings-table th{font-weight:500}
.symphonai-settings .settings-table tbody tr:last-child :is(th,td),.symphonai-settings-modal .settings-table tbody tr:last-child td{border-block-end:0}
.symphonai-settings .settings-table thead{color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13)}
.symphonai-settings .settings-role-column{width:24%}
.symphonai-settings .settings-limit-column{width:15%}
.symphonai-settings .settings-date-column{width:23%}
.symphonai-settings .settings-action-column,.settings-action-cell{width:40px}
.symphonai-settings .settings-table tr:not(:hover):not(:focus-within) .settings-actions:not(:has([aria-expanded=true])){opacity:0}
.symphonai-settings .settings-cell{display:flex;align-items:center;gap:4px;min-inline-size:0}
.symphonai-settings .settings-awake{display:flex;align-items:center;gap:8px}
.symphonai-settings .settings-awake code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.symphonai-settings .settings-awake-action{flex:none;white-space:nowrap}
.symphonai-settings .settings-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary);margin-inline-end:8px}
.symphonai-settings .settings-dot[data-state=connected]{background:var(--dsw-alias-state-success-primary)}
.symphonai-settings .settings-dot[data-state=reconnecting]{background:var(--dsw-alias-state-warn-label)}
.settings-provider-actions,.settings-form-actions{display:flex;gap:8px;justify-content:flex-end}
.settings-provider-picker{display:grid;gap:8px;min-width:min(300px,70vw)}
.settings-provider-picker ul{list-style:none;margin:0;padding:0;max-height:40vh;overflow:auto}
.settings-provider-picker li button{display:flex;width:100%;justify-content:flex-start}
.symphonai-settings-modal .settings-form{display:grid;gap:12px}
.symphonai-settings-modal .settings-form label{display:grid;gap:6px;color:var(--dsw-alias-label-primary)}
.symphonai-settings-modal .settings-form-actions{margin-block-start:8px}
.symphonai-settings-modal .settings-form-status{display:flex;align-items:center;gap:8px}
.symphonai-price-popup{width:min(800px,calc(100vw - 32px))}
.symphonai-price-popup .settings-table-frame{max-height:60vh;overflow:auto}
.symphonai-price-popup .settings-table th button{padding-inline:0;min-inline-size:0;text-align:start;white-space:normal}
.symphonai-price-popup .settings-table td{overflow-wrap:anywhere}
.provider-name-row{display:flex;gap:4px;align-items:baseline}
.phones-qr{width:min(210px,100%);height:auto;image-rendering:pixelated}
@media (hover:none){.symphonai-settings .settings-table .settings-actions{opacity:1!important}}
`
