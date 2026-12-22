const styles = `
.symphonai-skeleton {
  display: inline-block;
  max-inline-size: 100%;
  block-size: 12px;
  vertical-align: middle;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-skeleton);
  visibility: hidden;
  animation: symphonai-skeleton-pulse 2s cubic-bezier(0.36, 0, 0.64, 1) var(--symphonai-skeleton-delay, 200ms) infinite;
}

@keyframes symphonai-skeleton-pulse {
  0%, 80%, 100% { visibility: visible; opacity: 1; }
  40% { visibility: visible; opacity: 0.6; }
}

@keyframes symphonai-skeleton-reveal {
  to { visibility: visible; }
}

@media (prefers-reduced-motion: reduce) {
  .symphonai-skeleton {
    animation: symphonai-skeleton-reveal 0s var(--symphonai-skeleton-delay, 200ms) forwards;
  }
}

.symphonai-loading-status {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.symphonai-skeleton-control {
  display: flex;
  align-items: center;
  min-block-size: 28px;
}

.symphonai-memory .symphonai-settings-table tbody[aria-hidden] tr,
.symphonai-settings [aria-labelledby="symphonai-providers"] tbody[aria-hidden] tr {
  block-size: 44px;
}

.symphonai-directory-list {
  block-size: min(140px, 40vh);
  overflow: auto;
}

.symphonai-directory-list ul {
  margin-block: 0;
}

.symphonai-directory-list button {
  min-block-size: 28px;
}

[data-symphonai-directory-delayed] {
  --symphonai-skeleton-delay: 0ms;
}

.symphonai-pending-messages {
  display: grid;
  gap: 12px;
  inline-size: min(100%, 480px);
}

.symphonai-pending-messages > :first-child {
  justify-self: end;
}

.symphonai-computer-tree,
.symphonai-agents-panel,
.symphonai-status-strip,
.symphonai-settings-table {
  -webkit-user-select: none;
  user-select: none;
}

.symphonai-agents-panel .symphonai-work-entry[id] :is(p:not([role=status]),li:not(:has(> a:only-child)),pre,code),
.symphonai-settings-table .symphonai-memory-text,
:is(.symphonai-computer-tree,.symphonai-agents-panel,.symphonai-status-strip,.symphonai-settings-table) :is(input,textarea,[contenteditable=true]) {
  -webkit-user-select: text;
  user-select: text;
}

.symphonai-agents-panel {
  box-sizing: border-box;
  padding: 16px;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-14);
  overflow: auto;
  min-width: 0;
  height: 100%;
}

.symphonai-settings section {
  margin-block: 24px;
}

.symphonai-settings small {
  font: var(--dsw-font-xxs-12);
}

.symphonai-settings input[type=number] {
  width: 7em;
}

.symphonai-settings fieldset {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 8px 0;
  min-width: 0;
}

.symphonai-settings label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.symphonai-settings select {
  max-width: 100%;
  min-width: 0;
  font: var(--dsw-font-xs-13);
  color: inherit;
  background: var(--dsw-alias-bg-layer-1);
}

.symphonai-agents-panel h2 {
  font: var(--dsw-font-s-strong-14);
  margin: 0 0 16px;
}

.symphonai-agents-panel > h2:first-child {
  font: var(--dsw-font-l-20);
}

.symphonai-agents-panel ul {
  list-style: none;
  padding: 0;
  margin: 8px 0;
}

.symphonai-agents-panel li {
  margin: 4px 0;
}

.symphonai-team {
  display: grid;
  gap: 8px;
  margin-block-end: 24px;
}

.symphonai-team-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  padding-inline: 8px;
  min-height: 32px;
  font: var(--dsw-font-xs-13);
  background: var(--dsw-alias-card-fill);
  border-radius: var(--dsw-radius-md);
}

.symphonai-team-line {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  min-width: 0;
}

.symphonai-team-card:has(.symphonai-team-member,.symphonai-team-work):hover {
  background: var(--dsw-alias-card-fill-hover);
}

.symphonai-team-member,
.symphonai-team-work {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  border: 0;
  padding: 4px 0;
  border-radius: var(--dsw-radius-md);
  background: none;
  color: inherit;
  font: var(--dsw-font-xs-13);
  text-align: start;
  white-space: nowrap;
}

.symphonai-team-work {
  flex: 1 1 0;
}

.symphonai-team-slot-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.symphonai-slot-model-wrap {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 55%;
}

.symphonai-slot-model {
  max-width: 100%;
  min-width: 0;
}

.symphonai-slot-model > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.symphonai-slot-model > span:last-child {
  flex: none;
}

button.symphonai-team-member,
button.symphonai-team-work {
  cursor: pointer;
}

.symphonai-team-member {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}

.symphonai-team-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.symphonai-team-icon {
  display: inline-flex;
  flex: none;
}

.symphonai-roadmap-work {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  margin-block: 8px;
}

.symphonai-roadmap-row {
  display: flex;
  align-items: center;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  min-height: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-card-fill);
  color: inherit;
  font: var(--dsw-font-xs-13);
  text-align: left;
  cursor: pointer;
}

.symphonai-roadmap-row:hover {
  background: var(--dsw-alias-card-fill-hover);
}

.symphonai-roadmap-heading {
  border: 0;
  padding: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.symphonai-roadmap-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.symphonai-roadmap .symphonai-work-entry {
  overflow-wrap: normal;
}

.symphonai-decisions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.symphonai-split-line {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: baseline;
  gap: 8px;
}

.symphonai-split-line > :nth-child(2),
.symphonai-work-columns > :last-child {
  text-align: end;
}

.symphonai-work-columns {
  display: grid;
  grid-template-columns: minmax(4ch, auto) minmax(0, 1fr) minmax(0, max-content);
  align-items: baseline;
  gap: 8px;
}

.symphonai-usage-total {
  overflow-wrap: normal;
}

.symphonai-phaseRun-cost {
  margin-block-start: 8px;
}

.symphonai-cost-scroll {
  max-width: 100%;
  overflow-x: auto;
}

.symphonai-cost-scroll table {
  border-collapse: collapse;
  font: var(--dsw-font-xs-13);
}

.symphonai-cost-scroll th,
.symphonai-cost-scroll td {
  padding: 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  text-align: end;
  white-space: nowrap;
}

.symphonai-cost-scroll tr > :first-child,
.symphonai-cost-scroll tbody td:nth-child(2),
.symphonai-cost-scroll thead th:nth-child(2) {
  text-align: start;
}

.symphonai-work-entry {
  padding: 8px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  overflow-wrap: anywhere;
}

.symphonai-work-entry h3 {
  font: var(--dsw-font-s-strong-14);
  margin: 12px 0 8px;
}

.symphonai-work-entry h4 {
  font: var(--dsw-font-s-strong-14);
  margin: 8px 0 4px;
}

.symphonai-work-entry p {
  white-space: pre-wrap;
  font: var(--dsw-font-s-14);
  margin: 4px 0;
}

.symphonai-work-entry ol {
  list-style: decimal;
  padding-left: 24px;
}

.symphonai-work-entry ul {
  list-style: disc;
  padding-left: 16px;
}

[data-chain-overlay-fallback="conversation.composer"][style*="display: none"]:has(.symphonai-status-strip) {
  display: contents !important;
}

/* The composer takeover hides its fallback. Keep just the strip above the interaction. */
[data-chain-overlay-fallback="conversation.composer"][style*="display: none"]:has(.symphonai-status-strip) :not(.symphonai-status-strip, .symphonai-status-strip *, :has(.symphonai-status-strip)) {
  display: none !important;
}

.symphonai-status-strip {
  box-sizing: border-box;
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  width: calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));
  max-width: calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset));
  margin: 0 auto;
  padding: 8px 12px;
  white-space: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}

.symphonai-status-strip button,
.symphonai-status-member {
  min-height: 28px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 0;
  background: none;
  color: inherit;
  font: var(--dsw-font-xxs-12);
  padding: 4px;
}

.symphonai-status-strip button {
  cursor: pointer;
}

.symphonai-show-activity {
  margin-left: auto;
}

.symphonai-status-spinner {
  display: inline-flex;
  animation: symphonai-status-spin 1s linear infinite;
}

@keyframes symphonai-status-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .symphonai-status-spinner {
    animation: none;
  }
}

.symphonai-status-strip button:focus-visible,.symphonai-roadmap-row:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: var(--dsw-focus-ring-width);
}

.symphonai-memory {
  margin-block: 16px;
}

.symphonai-memory h2 {
  margin: 0;
}

.symphonai-memory .symphonai-memory-disclosure {
  font: var(--dsw-font-s-strong-14);
  padding-inline: 0;
}

.symphonai-memory-disclosure[aria-expanded=false] svg {
  transform: rotate(-90deg);
}

.symphonai-memory-content:not([hidden]) {
  display: grid;
  gap: 8px;
  margin-block-start: 8px;
}

.symphonai-memory-content p {
  margin: 0;
}

.symphonai-memory .symphonai-settings-table :is(th,td) {
  padding: 8px;
}

.symphonai-memory .symphonai-settings-table :is(th,td):nth-child(3) {
  width: 1%;
  text-align: end;
}

.symphonai-memory .symphonai-settings-action-cell {
  width: 28px;
}

.symphonai-memory .symphonai-memory-title {
  width: 100%;
  min-height: 28px;
  height: auto;
  justify-content: flex-start;
  padding: 4px;
  text-align: start;
  white-space: normal;
  overflow-wrap: anywhere;
}

.symphonai-memory .symphonai-memory-text {
  font: var(--dsw-font-s-14);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.symphonai-memory-confirm {
  display: grid;
  gap: 8px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
}

.symphonai-settings {
  min-inline-size: 0;
  max-inline-size: 100%;
  container-type: inline-size;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-xs-13);
}

.symphonai-settings .symphonai-settings-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.symphonai-settings .symphonai-settings-heading h2 {
  margin: 0;
  font: var(--dsw-font-l-20);
}

.symphonai-settings .symphonai-settings-heading h3 {
  margin: 0;
  font: var(--dsw-font-s-strong-14);
}

.symphonai-settings .symphonai-settings-actions,.symphonai-settings-select-wrap {
  min-width: 0;
}

.symphonai-settings-select-wrap {
  display: block;
}

.symphonai-settings-select {
  max-width: 100%;
  min-width: 0;
}

.symphonai-settings-select>span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.symphonai-settings-select>span:last-child {
  flex: none;
}

.symphonai-settings-warning {
  color: var(--dsw-alias-state-warn-label);
  margin-inline-start: 4px;
}

.symphonai-settings .symphonai-settings-muted {
  color: var(--dsw-alias-label-secondary);
}

[data-shortcut-modal="settings"] > :has(.symphonai-usage-overview) {
  scrollbar-gutter: stable;
}

.symphonai-usage-overview {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}

.symphonai-usage-figures {
  display: flex;
  flex-wrap: wrap;
  gap: 24px;
  margin: 0;
  padding: 16px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
}

.symphonai-usage-figures dd {
  margin: 4px 0 0;
  font: var(--dsw-font-l-20);
}

.symphonai-usage-chart {
  display: flex;
  gap: 1px;
  block-size: 144px;
  border-block-end: 1px solid var(--dsw-alias-border-l2);
}

.symphonai-usage-chart > span {
  display: flex;
  flex: 1;
  min-width: 0;
}

.symphonai-usage-bar {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column-reverse;
}

.symphonai-usage-bar:is(:hover,:focus-visible) {
  background: var(--dsw-alias-interactive-bg-hover);
}

div:has(> .symphonai-usage-popup) {
  z-index: 1100;
}

.symphonai-usage-popup {
  border-collapse: collapse;
  font: var(--dsw-font-xs-13);
}

.symphonai-usage-popup caption {
  padding: 4px 8px;
  text-align: start;
  font: var(--dsw-font-xs-strong-13);
}

.symphonai-usage-popup :is(th,td) {
  padding: 4px 8px;
}

.symphonai-usage-popup th {
  text-align: start;
  overflow-wrap: anywhere;
  font: inherit;
}

.symphonai-usage-popup td {
  text-align: end;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.symphonai-usage-dates,.symphonai-usage-legend {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font: var(--dsw-font-xs-13);
  min-block-size: 1lh;
}

.symphonai-usage-legend {
  justify-content: flex-start;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.symphonai-usage-legend li {
  display: flex;
  align-items: center;
  gap: 8px;
}

.symphonai-usage-legend li > span {
  inline-size: 12px;
  block-size: 12px;
  border-radius: var(--dsw-radius-sm);
}

.symphonai-usage-color-0 { --usage-color: var(--dsw-alias-chart-messages); }
.symphonai-usage-color-1 { --usage-color: var(--dsw-alias-chart-system); }
.symphonai-usage-color-2 { --usage-color: var(--dsw-alias-chart-tools); }

.symphonai-usage-bar > span,.symphonai-usage-legend li > span {
  background: var(--usage-color);
}

:is(.symphonai-usage-bar,.symphonai-usage-legend) .symphonai-usage-pattern {
  background: repeating-linear-gradient(135deg, var(--usage-color) 0 4px, var(--dsw-alias-bg-layer-1) 4px 8px);
}

.symphonai-usage-table {
  table-layout: fixed;
}

.symphonai-usage-table thead th:nth-child(2) {
  box-sizing: border-box;
  inline-size: 96px;
}

.symphonai-usage-table thead th:nth-child(3) {
  box-sizing: border-box;
  inline-size: 128px;
}

.symphonai-usage-table tr {
  block-size: 34px;
}

.symphonai-settings .symphonai-usage-table :is(th,td) {
  padding: 0 8px;
}

.symphonai-settings .symphonai-usage-table :is(th,td):first-child {
  padding-inline-start: 16px;
}

.symphonai-settings .symphonai-usage-table :is(th,td):last-child {
  padding-inline-end: 16px;
}

.symphonai-settings .symphonai-usage-table :is(th,td):nth-child(n+2) {
  text-align: end;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.symphonai-settings .symphonai-usage-table .symphonai-usage-provider-cell:first-child {
  padding: 0;
}

.symphonai-usage-table .symphonai-usage-provider {
  display: flex;
  justify-content: flex-start;
  inline-size: 100%;
  block-size: 34px;
  padding-block: 0;
  padding-inline: 16px 8px;
  text-align: start;
  font: var(--dsw-font-xs-strong-13);
}

.symphonai-usage-provider:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}

.symphonai-usage-provider > svg {
  flex: none;
}

.symphonai-usage-provider span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.symphonai-usage-model-row {
  background: color-mix(in srgb, var(--dsw-alias-bg-document-preview) 40%, var(--dsw-alias-settings-card-fill));
}

.symphonai-settings .symphonai-usage-table .symphonai-usage-model:first-child {
  /* Add 16px after the provider inset, chevron and gap. */
  padding-inline-start: 48px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: var(--dsw-font-xs-13);
}

.symphonai-settings .symphonai-usage-table tbody:not(:last-child) tr:last-child :is(th,td) {
  border-block-end: 0.5px solid var(--dsw-alias-border-l3);
}

.symphonai-settings .symphonai-usage-table .symphonai-usage-model-row:has(+ .symphonai-usage-model-row) :is(th,td) {
  border-block-end: 0;
}

.symphonai-settings .symphonai-settings-table-frame {
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
  overflow: auto;
}

.symphonai-settings .symphonai-settings-table,.symphonai-settings-modal .symphonai-settings-table {
  width: 100%;
  border-collapse: collapse;
  text-align: start;
}

.symphonai-settings .symphonai-settings-table :is(th,td),.symphonai-settings-modal .symphonai-settings-table :is(th,td) {
  padding: 8px;
  border-block-end: 0.5px solid var(--dsw-alias-border-l3);
  vertical-align: middle;
  text-align: start;
}

.symphonai-settings .symphonai-settings-table th,.symphonai-settings-modal .symphonai-settings-table th {
  font: var(--dsw-font-xs-strong-13);
}

.symphonai-settings .symphonai-settings-table tbody tr:last-child :is(th,td),.symphonai-settings-modal .symphonai-settings-table tbody tr:last-child td {
  border-block-end: 0;
}

.symphonai-settings .symphonai-settings-table thead {
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-xs-strong-13);
}

.symphonai-settings .symphonai-settings-role-column {
  width: 24%;
}

.symphonai-settings .symphonai-settings-limit-column {
  width: 15%;
}

.symphonai-settings .symphonai-settings-date-column {
  width: 23%;
}

.symphonai-settings .symphonai-settings-action-column,.symphonai-settings-action-cell {
  width: 40px;
}

.symphonai-settings .symphonai-settings-table tr:not(:hover):not(:focus-within) .symphonai-settings-actions:not(:has([aria-expanded=true])) {
  opacity: 0;
}

.symphonai-settings .symphonai-settings-cell {
  display: flex;
  align-items: center;
  gap: 4px;
  min-inline-size: 0;
}

.symphonai-settings .symphonai-settings-awake {
  display: flex;
  align-items: center;
  gap: 8px;
}

.symphonai-settings .symphonai-settings-awake code {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.symphonai-settings .symphonai-settings-awake-action {
  flex: none;
  white-space: nowrap;
}

.symphonai-settings .symphonai-settings-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-state-idle-primary);
  margin-inline-end: 8px;
}

.symphonai-settings .symphonai-settings-dot[data-state=connected] {
  background: var(--dsw-alias-state-success-primary);
}

.symphonai-settings .symphonai-settings-dot[data-state=reconnecting] {
  background: var(--dsw-alias-state-warn-primary);
}

.symphonai-settings-provider-actions,.symphonai-settings-form-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

.symphonai-settings-provider-picker {
  display: grid;
  gap: 8px;
  min-width: min(300px,70vw);
}

.symphonai-settings-provider-picker ul {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 40vh;
  overflow: auto;
}

.symphonai-settings-provider-picker li button {
  display: flex;
  width: 100%;
  justify-content: flex-start;
}

.symphonai-settings-modal .symphonai-settings-form {
  display: grid;
  gap: 12px;
}

.symphonai-settings-modal .symphonai-settings-form label {
  display: grid;
  gap: 8px;
  color: var(--dsw-alias-label-primary);
}

.symphonai-settings-modal .symphonai-settings-form-actions {
  margin-block-start: 8px;
}

.symphonai-price-popup {
  width: min(800px,calc(100vw - 32px));
}

.symphonai-price-popup .symphonai-settings-table-frame {
  max-height: 60vh;
  overflow: auto;
}

.symphonai-price-popup .symphonai-settings-table th button {
  padding-inline: 0;
  min-inline-size: 0;
  text-align: start;
  white-space: normal;
}

.symphonai-price-popup .symphonai-settings-table td {
  overflow-wrap: anywhere;
}

.symphonai-provider-name-row {
  display: flex;
  gap: 4px;
  align-items: baseline;
}

.symphonai-phones-qr {
  width: min(210px,100%);
  height: auto;
  image-rendering: pixelated;
}

@media (hover:none) {
  .symphonai-settings .symphonai-settings-table .symphonai-settings-actions {
    opacity: 1!important;
  }
}

.symphonai-computer-tree {
  --symphonai-tree-icon-width: 16px;
  min-height: 0;
  overflow: auto;
  flex: 1 1 auto;
  font: inherit;
}

.symphonai-computer-tree ul {
  list-style: none;
  margin: 0;
  padding: 0;
}

.symphonai-computer-tree button {
  font: var(--dsw-font-xs-13);
  min-height: 28px;
  color: inherit;
  background: none;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
  padding: 4px 8px;
  text-align: left;
}

.symphonai-computer-tree button:hover {
  background-color: var(--dsw-alias-interactive-bg-hover);
}

.symphonai-computer-tree button:disabled {
  cursor: default;
  color: var(--dsw-alias-label-tertiary);
}

.symphonai-computer-tree summary button {
  font: var(--dsw-font-xs-strong-13);
}

.symphonai-computer-tree summary,
.symphonai-computer-tree .symphonai-conversation-row {
  display: flex;
  align-items: center;
  gap: var(--dsh-sidebar-label-gap);
  box-sizing: border-box;
  width: 100%;
  height: 32px;
  min-height: 32px;
  border-inline: var(--dsh-sidebar-paint-inset) solid transparent;
  border-radius: var(--dsw-radius-md);
  background-clip: padding-box;
  padding: 0 8px;
  padding-inline-start: calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset));
  cursor: pointer;
}

.symphonai-computer-tree summary {
  list-style: none;
}

.symphonai-computer-tree summary::-webkit-details-marker {
  display: none;
}

.symphonai-computer-tree .symphonai-computer-tree-icon,
.symphonai-computer-tree .symphonai-conversation-row::before {
  flex: 0 0 var(--symphonai-tree-icon-width);
}

.symphonai-computer-tree .symphonai-computer-tree-icon {
  display: inline-flex;
  height: 20px;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-tertiary);
}

.symphonai-computer-tree details[open] > summary > .symphonai-computer-tree-icon > svg:last-child,
.symphonai-computer-tree details:not([open]) > summary > .symphonai-computer-tree-icon > svg:first-child {
  display: none;
}

.symphonai-computer-tree .symphonai-conversation-row::before {
  content: '';
}

.symphonai-computer-tree .symphonai-computer-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-state-idle-primary);
}

.symphonai-computer-tree [data-state=connected] .symphonai-computer-dot {
  background: var(--dsw-alias-state-success-primary);
}

.symphonai-computer-tree [data-state=reconnecting] .symphonai-computer-dot {
  background: var(--dsw-alias-state-warn-primary);
}

.symphonai-computer-tree .symphonai-computer-offline ul {
  color: var(--dsw-alias-label-secondary);
}

.symphonai-computer-tree .symphonai-conversation-row .symphonai-computer-tree-title {
  flex: 1;
}

.symphonai-computer-tree .symphonai-computer-tree-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.symphonai-computer-tree .symphonai-conversation-row small {
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-xxs-12);
}

.symphonai-computer-tree .symphonai-conversation-row[aria-current] {
  background-color: var(--dsw-alias-interactive-bg-active);
  font: var(--dsw-font-xs-strong-13);
}

.symphonai-pending-conversation {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-strong-14);
  overflow-wrap: anywhere;
}

:has(>.symphonai-device-picker) {
  reading-flow: flex-visual;
}

.symphonai-device-picker {
  order: -1;
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.symphonai-device-picker button.symphonai-device-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  min-height: 28px;
  padding: 0 8px;
  color: var(--dsw-alias-label-primary);
  background: none;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  font: var(--dsw-font-xs-strong-13);
  cursor: pointer;
}

.symphonai-device-picker .symphonai-device-chip:is(:hover,[aria-expanded=true]) {
  background: var(--dsw-alias-interactive-bg-hover);
}

.symphonai-device-chip svg {
  flex: none;
  color: var(--dsw-alias-label-secondary);
}

.symphonai-device-chip span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.symphonai-preview {
  font: var(--dsw-font-s-14);
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  height: 100%;
  min-height: 0;
  padding: 12px;
  gap: 8px;
  overflow: auto;
  color: inherit;
}

.symphonai-preview-toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  padding-bottom: 8px;
}

.symphonai-preview-toolbar .symphonai-preview-icon {
  flex: none;
  width: 28px;
  padding: 0;
}

.symphonai-preview-toolbar .symphonai-preview-picker {
  min-width: 0;
}

.symphonai-preview-picker button {
  max-width: 100%;
  padding-inline: 8px;
}

.symphonai-preview-picker button > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.symphonai-preview-picker button > svg {
  flex: none;
}

.symphonai-preview-pick {
  margin-inline-start: auto;
}

.symphonai-preview-frame {
  position: relative;
  flex: 1 0 14em;
  min-height: 14em;
  background: var(--dsw-alias-bg-base);
}

.symphonai-preview-frame > p {
  position: absolute;
  inset: 0;
  display: grid;
  place-content: center;
  margin: 0;
  padding: 12px;
  text-align: center;
}

.symphonai-preview-frame[data-ready=false] > webview {
  visibility: hidden;
}

.symphonai-preview-frame webview {
  display: flex;
  width: 100%;
  height: 100%;
}

.symphonai-preview-frame:has(> .symphonai-app-preview) {
  overflow: hidden;
}

.symphonai-preview-frame .symphonai-app-preview {
  position: absolute;
  transform-origin: top left;
}

.symphonai-preview-editor {
  display: grid;
  gap: 8px;
  margin: 0;
}

.symphonai-preview-editor textarea {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-height: 5em;
  margin-top: 4px;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-s-14);
  resize: vertical;
}

.symphonai-preview-editor textarea:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color);
}

.symphonai-preview-editor img {
  max-width: 100%;
  max-height: 10em;
  object-fit: contain;
  object-position: left;
}

.symphonai-preview-notes, .symphonai-preview-editor {
  border-top: 1px solid var(--dsw-alias-border-l2);
  padding-top: 8px;
}

.symphonai-preview-notes h3 {
  margin: 0;
  font: var(--dsw-font-s-strong-14);
}

.symphonai-preview-notes ul {
  list-style: none;
  margin: 8px 0;
  padding: 0;
}

.symphonai-preview-notes li {
  margin-block: 8px;
  overflow-wrap: anywhere;
}

.symphonai-preview-note-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.symphonai-preview-notes li p {
  margin: 4px 0;
  white-space: pre-wrap;
}

.symphonai-preview button.symphonai-preview-pick[aria-pressed=true] {
  background: var(--dsw-alias-interactive-bg-active);
  --dsh-button-outline-color: var(--dsw-alias-border-selected);
}

.symphonai-hero-frame [class$="_fishHitbox"] {
  width: auto;
  height: auto;
  cursor: default;
}

.symphonai-hero-frame [class$="_titleGroup"] {
  display: none;
}

.symphonai-hero-mark {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

/* The pinned Harness slots still own the menu rows and settings navigation. */
[data-shortcut-modal="settings"] nav button:has(>span:last-child:empty) {
  display: none;
}

.symphonai-settings-icon {
  display: inline-grid;
  place-items: center;
  flex: none;
  color: var(--dsw-alias-brand-primary);
  font: var(--dsw-font-l-20);
}

.symphonai-settings-icon[data-small] {
  font: var(--dsw-font-s-14);
}

.symphonai-preview-chip {
  display: inline-block;
  max-width: 100%;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  padding-inline: 4px;
  font: var(--dsw-font-xxs-12);
  vertical-align: baseline;
  overflow-wrap: anywhere;
}

[data-preview-note-details] {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: var(--dsw-font-markdown-code-block);
}
`

let stylesheet: HTMLStyleElement | undefined

export function mountStyles() {
  const style = document.createElement('style')
  style.dataset.symphonaiBoard = ''
  style.textContent = styles
  document.head.append(style)
  stylesheet = style
  return () => {
    style.remove()
    stylesheet = undefined
  }
}

function cssString(value: string): string {
  return '"' + Array.from(value, char => '\\' + char.codePointAt(0)!.toString(16) + ' ').join('') + '"'
}

export function hideChatActivity(session: string, hidden: readonly number[], agentCalls: readonly string[], latest?: number) {
  const flow = `[data-conversation-content][data-conversation-session=${cssString(session)}] [data-slot="conversation.chat.flow"]`
  const selectors = [
    ...hidden.map(turn => `${flow} [data-chat-turn="${turn}"]`),
    ...agentCalls.map(key => `${flow} [data-chat-node-key=${cssString(key)}]`),
  ]
  if (latest !== undefined && hidden.includes(latest)) selectors.push(`${flow} [data-chat-running]`)
  const sheet = stylesheet?.sheet
  if (!sheet || !selectors.length) return
  const index = sheet.insertRule(`${selectors.join(',')}{display:none!important}`, sheet.cssRules.length)
  const rule = sheet.cssRules[index]
  return () => {
    const current = Array.from(sheet.cssRules).indexOf(rule)
    if (current >= 0) sheet.deleteRule(current)
  }
}
