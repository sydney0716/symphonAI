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
.symphonai-settings{min-inline-size:0;max-inline-size:100%;container-type:inline-size;overflow-wrap:anywhere}
.symphonai-settings .settings-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}
.symphonai-settings .settings-heading :is(h2,h3){margin:0}
.symphonai-settings .settings-muted{opacity:.65}
.symphonai-settings .settings-table{width:100%;table-layout:fixed;border-collapse:collapse;margin-top:8px;text-align:left}
.symphonai-settings .settings-table :is(th,td){padding:8px 4px;border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent);vertical-align:top}
.symphonai-settings .settings-table th{font-weight:600}
.symphonai-settings .settings-cell{display:grid;gap:4px;min-inline-size:0}
.symphonai-settings .settings-awake{display:flex;align-items:center;gap:8px}
.symphonai-settings .settings-awake code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.symphonai-settings .settings-awake-action{flex:none;white-space:nowrap}
.symphonai-settings :is(input:not([type=checkbox]),select){max-inline-size:100%;min-inline-size:0;box-sizing:border-box}
.symphonai-settings .settings-model-picker{inline-size:100%;text-overflow:ellipsis}
.symphonai-settings .settings-role-column{width:24%}
.symphonai-settings .settings-limit-column{width:18%}
.symphonai-settings .settings-date-column{width:23%}
.symphonai-settings .settings-action-column{width:32px}
.symphonai-settings .settings-actions{position:relative;display:inline-block}
.symphonai-settings .settings-actions summary{list-style:none;cursor:pointer;border-radius:4px;padding:2px 7px}
.symphonai-settings .settings-table tr:not(:hover):not(:focus-within) .settings-actions:not([open]) summary{opacity:0}
.symphonai-settings .settings-actions>div{position:absolute;right:0;top:100%;width:max-content;max-width:min(240px,80cqi);box-sizing:border-box;z-index:5;background:var(--dsw-alias-bg-base,Canvas);color:inherit;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:7px;padding:4px}
.symphonai-settings .settings-actions button{display:block;width:100%;text-align:left;padding:6px 10px;border:0;color:inherit;background:transparent;cursor:pointer;overflow-wrap:anywhere}
.symphonai-settings .settings-actions button:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
.symphonai-settings .settings-finance-table{font-size:.88em}
.symphonai-settings .settings-finance-table col:first-child{width:17%}
.symphonai-settings .settings-finance-table col:nth-child(2){width:12%}
.symphonai-settings .settings-finance-table col:nth-child(3),.symphonai-settings .settings-finance-table col:nth-child(5){width:14%}
.symphonai-settings .settings-finance-table col:nth-child(4){width:17%}
.symphonai-settings .settings-finance-table col:nth-child(6){width:10%}
.symphonai-settings .settings-finance-table col:nth-child(7){width:11%}
.symphonai-settings .settings-finance-table col:last-child{width:5%}
.symphonai-settings .provider-name-row{display:flex;align-items:baseline;gap:4px}
.symphonai-settings .provider-name-row:has([role=status]) .provider-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.settings-provider-actions{display:flex;gap:8px}
.settings-provider-dialog{padding:16px;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:12px;background:Canvas;color:CanvasText}
.settings-provider-dialog::backdrop{background:#0005}
.settings-provider-picker{width:min(23em,75vw)}
.settings-provider-picker input{width:100%;margin-top:12px}
.settings-provider-picker ul{list-style:none;margin:8px 0 0;padding:0;max-height:min(45vh,22em);overflow:auto}
.settings-provider-picker li button{display:block;width:100%;text-align:left;padding:7px 9px;border:0;border-radius:5px;background:transparent;color:inherit;font:inherit}
.settings-provider-picker li button:enabled:hover{background:color-mix(in srgb,currentColor 8%,transparent);cursor:pointer}
.settings-provider-picker li button:disabled{opacity:.55}
.symphonai-price-popup{padding:0;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:12px;width:min(780px,calc(100vw - 32px));max-height:85vh;background:Canvas;color:CanvasText}
.symphonai-price-popup::backdrop{background:#0005}
.symphonai-price-content{padding:16px;min-width:0}
.symphonai-price-content input{margin-top:12px}
.symphonai-price-content th button{padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.symphonai-price-content th:first-child{width:31%}
.symphonai-price-content th:nth-child(2){width:19%}
.symphonai-settings .settings-line{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.symphonai-settings .settings-finance-table button{white-space:nowrap}
.symphonai-settings .settings-finance-table .settings-actions button{white-space:normal}
@container (max-width: 450px){
  .symphonai-settings .settings-adaptive-table colgroup{display:none}
  .symphonai-settings .settings-adaptive-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  .symphonai-settings .settings-adaptive-table tr{display:grid;position:relative;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;padding:8px 4px;border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent)}
  .symphonai-settings .settings-adaptive-table :is(th,td){border:0;padding:0;width:auto!important;min-width:0}
  .symphonai-settings .settings-adaptive-table th[scope=row]{grid-column:1/-1;padding-inline-end:32px}
  .symphonai-settings .settings-adaptive-table td[data-label]::before{content:attr(data-label) " ·";display:inline;margin-inline-end:.5em}
  .symphonai-settings .settings-adaptive-table [colspan]{grid-column:1/-1}
  .symphonai-settings .settings-adaptive-table .settings-action-cell{position:absolute;inset-inline-end:0;inset-block-start:8px}
}
.symphonai-settings .settings-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#87919f;margin-right:8px}
.symphonai-settings .settings-dot[data-state=connected]{background:#2f9c64}
.symphonai-settings .settings-dot[data-state=reconnecting]{background:#b67a13}
`
