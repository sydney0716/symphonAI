import type { ReactNode } from 'react'

export function SettingsActions({ label, children }: { label: string; children: ReactNode }) {
  return <details className="settings-actions" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
  }} onKeyDown={event => {
    if (event.key !== 'Escape' || !event.currentTarget.open) return
    event.stopPropagation()
    event.currentTarget.open = false
    event.currentTarget.querySelector('summary')?.focus()
  }} onClick={event => {
    if ((event.target as HTMLElement).closest('button')) event.currentTarget.open = false
  }}>
    <summary title={label} aria-label={label}>…</summary>
    <div>{children}</div>
  </details>
}

export const settingsTableStyles = `
.symphonai-settings .settings-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}
.symphonai-settings .settings-heading :is(h2,h3){margin:0}
.symphonai-settings .settings-muted{opacity:.65}
.symphonai-settings .settings-table{width:100%;border-collapse:collapse;margin-top:8px;text-align:left}
.symphonai-settings .settings-table :is(th,td){padding:8px;border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent);vertical-align:middle}
.symphonai-settings .settings-table th{font-weight:600}
.symphonai-settings .settings-cell{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center}
.symphonai-settings .settings-cell select{max-width:min(100%,320px)}
.symphonai-settings .settings-table td:last-child{width:1%;white-space:nowrap}
.symphonai-settings .settings-actions{position:relative;display:inline-block}
.symphonai-settings .settings-actions summary{list-style:none;cursor:pointer;border-radius:4px;padding:2px 7px}
.symphonai-settings .settings-table tr:not(:hover):not(:focus-within) .settings-actions:not([open]) summary{opacity:0}
.symphonai-settings .settings-actions>div{position:absolute;right:0;top:100%;min-width:max-content;z-index:5;background:var(--dsw-alias-bg-base,Canvas);color:inherit;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:7px;padding:4px}
.symphonai-settings .settings-actions button{display:block;width:100%;text-align:left;padding:6px 10px;border:0;color:inherit;background:transparent;cursor:pointer}
.symphonai-settings .settings-actions button:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
.symphonai-settings .settings-prices-table{table-layout:fixed;font-size:.9em}
.symphonai-settings .settings-prices-table :is(th,td){overflow-wrap:anywhere;white-space:normal;width:auto;padding-inline:4px}
.symphonai-settings .settings-prices-table th:first-child{width:24%}
.symphonai-settings .settings-prices-table th:last-child{width:17%}
.symphonai-settings .settings-prices-table td:last-child{white-space:normal;width:auto}
.symphonai-settings .settings-prices-table input[type=number]{width:100%;min-width:0;box-sizing:border-box}
.symphonai-settings .settings-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#87919f;margin-right:8px}
.symphonai-settings .settings-dot[data-state=connected]{background:#2f9c64}
.symphonai-settings .settings-dot[data-state=reconnecting]{background:#b67a13}
`
