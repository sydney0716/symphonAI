# SymphonAI UI design guide

How every SymphonAI screen looks and reads: the Mac and Web UI (board plugin), the Android app and the notch island. A spec that changes a screen follows this guide. A spec that needs an exception names it.

For now SymphonAI uses Harness's look (decided 2026-11-29). Colours and fonts come from Harness's theme tokens (`@deepseek-ai/dsh-client-ui-theme`, rc.5), so our screens match Harness's own. A SymphonAI palette will come later. It will change token values in one place, not the rules below, so always write code against the roles in this guide, never raw values.

## Character

A quiet developer workbench for someone directing agents and reviewing their work for hours.
- **The work fills the screen:** conversations, specs, reports, diffs and agent states.
- **Character comes from alignment, useful density and readable content:** flat neutral surfaces, a small type scale, system fonts, one accent.
- **Familiar desktop patterns:** lists, tables, tabs, menus and trees.

## Theme

- **Light, dark and system** come from Harness's own Appearance setting (Settings → General). We add no theme switch of our own.
- **Every colour is a token.** Never write a hex, `rgb()` or named colour in component code. The only exceptions are the generated token files (`apps/mobile/src/theme.generated.ts`, and the notch's generated colours).
- **Text is fully opaque.**
- **Every screen is checked in both modes.**

### Colour roles

| Role | Token | Use |
|---|---|---|
| Canvas | `--dsw-alias-bg-base` | Page background |
| Layer 1 | `--dsw-alias-bg-layer-1` | Panels, inputs |
| Layer 2 | `--dsw-alias-bg-layer-2` | Menus, popovers, dialogs |
| Layer 3 | `--dsw-alias-bg-layer-3` | Something raised above layer 2, such as a menu inside a dialog |
| Code | Harness's `CodeBlock`, `DiffBlock` or `TerminalBlock` | Never a hand-made code box |
| Text | `--dsw-alias-label-primary` | Main content |
| Text, secondary | `--dsw-alias-label-secondary` | Column values that matter less, placeholders |
| Text, tertiary | `--dsw-alias-label-tertiary` | Disabled text |
| Text on colour | `--dsw-alias-label-on-color` | Text on a filled accent or status |
| Border, region | `--dsw-alias-border-l2` | Separators between regions |
| Border, control | `--dsw-alias-border-l3` | Input outlines, table rules |
| Selected border | `--dsw-alias-border-selected` | Focused or selected outline |
| Hover | `--dsw-alias-interactive-bg-hover` | Hovered rows and buttons |
| Pressed | `--dsw-alias-interactive-bg-active` | Pressed or selected row |
| Danger hover | `--dsw-alias-interactive-bg-hover-danger` | Hovered destructive item |
| Link | `--dsw-alias-link` | Links in prose, underlined |
| Primary action | `--dsw-alias-button-primary-fill` and `-hover` | The one primary button |
| Card | `--dsw-alias-card-fill` and `-hover` | Work cards in the Agents panel |
| Settings card | `--dsw-alias-settings-card-fill` and `-stroke` | Settings sections |
| Success | `--dsw-alias-state-success-primary` | Passed, merged, connected |
| Warning | `--dsw-alias-state-warn-primary` (text: `-label`) | Question, plan mode, offline |
| Error | `--dsw-alias-state-error-primary` | Problem, failed checks, refused, destructive |
| Idle | `--dsw-alias-state-idle-primary` | Idle agents, queued work |
| Done | `--dsw-alias-state-done-primary` | Finished work |
| Diff | `--dsw-alias-code-diff-added`, `--dsw-alias-code-diff-deleted` | Added and removed line backgrounds |
| Brand | `--dsw-alias-brand-primary` | The SymphonAI mark only |

In light mode the canvas and all three layers are white, so regions are told apart by borders. In dark mode each layer is a step lighter. Pick the layer by elevation, never by how it happens to look in one mode.

**Colour rules:**
- **Semantic colour** goes on a small icon, a dot (`StateDot`) or a status word, never on a whole block.
- **One primary button per decision area,** such as Start the work, Merge, or Save. The rest are plain.
- **Selection** shows weight, a check or an outline as well as a fill.
- **Diff lines** keep `+`/`-` and line numbers on their tinted rows.

## Type

Fonts are Harness's: the system UI font for text (`--dsw-font-family`) and SF Mono and its fallbacks for code (`--dsh-font-family-code`). The person can change both in Settings, so never name a font in our CSS. Montserrat (`--dsw-font-family-brand`) is used only for the wordmark.

Use the composite font tokens (`font: var(--dsw-font-s-14)`), never a pixel size.

| Use | Token |
|---|---|
| Page heading | `--dsw-font-l-20` |
| Section heading | `--dsw-font-s-strong-14` |
| Body, forms, conversation | `--dsw-font-s-14` |
| Rows, tables, buttons, menus | `--dsw-font-xs-13` |
| Small labels such as chips, badges and counts | `--dsw-font-xxs-12` |
| Code and diffs | `--dsw-font-markdown-code-block` |

Weights are only those inside the tokens: regular, and strong for headings and emphasis. Don't go below 12px, except for Harness's own `xxxs-11` in dense badges.

## Spacing and shape

Harness has no spacing tokens, so we use a 4px scale: 4, 8, 12, 16, 24, 32px. Nothing else.

**Inside a Harness area, match Harness.** Something we place inside one of Harness's areas, such as rows in the sidebar, uses that area's own variables (for the sidebar: `--dsh-sidebar-row-padding`, `--dsh-sidebar-label-gap`, `--dsh-sidebar-paint-inset`) and its row height. It should line up with Harness's own items around it.

| Property | Value |
|---|---|
| Row and control height | At least 28px; grows when content wraps |
| Gap inside a row | 8px |
| Gap between sections | 24px |
| Panel padding | 12px, or 16px on wide panes |
| Radius: controls, chips | `--dsw-radius-sm` |
| Radius: cards, popovers | `--dsw-radius-md` |
| Radius: dialogs, settings cards | `--dsw-radius-lg`, or `--dsw-radius-xl` where Harness's own settings use it |
| Shadow | Menus and popovers `--dsw-shadow-lv1`, dialogs `--dsw-shadow-lv2`. Never on cards or panes |
| Focus | Harness's focus ring on `:focus-visible`, never removed |
| Motion | 100–150ms colour or opacity only, off under `prefers-reduced-motion` |

## Components

Use Harness's UI kit (`@deepseek-ai/dsh-client-ui-primitives`) before writing our own: `Button`, `Menu`/`MenuItemButton`, `Modal`, `Tooltip`, `HoverCard`, `Input`, `Switch`, `Checkbox`, `SegmentedControl`, `Tag`, `Pill`, `StateDot`, `DiffBlock`, `CodeBlock`, `PathLabel`, `Toast` and `SettingsForm`. Write our own component only when the kit has nothing close, and build it from the tokens above.

| Surface | Treatment |
|---|---|
| Settings | Sections in settings cards; data as tables; row actions in a hover **…** menu; **+** beside a section title to add; saves on change, with no Save button |
| Agents panel | Team, Memory, and one line for the conversation’s tokens and cost |
| Roadmap and phase detail | Use muted text for Planned, normal text for Running, and green for Done. Give the state in each item's tooltip and accessible name. A phase heading opens its phase detail with spec links, branch decisions and expandable cost by role and model. A spec row opens the spec exactly as its agent received it, with ✓ or ✗ at the ends of reported criteria, followed by the summary. |
| Decisions | Plan, keep and merge questions: one primary button and plain alternatives, the same in the panel, the chat popup and the phone |
| Tables | Header row in `xs-13` strong; numbers right-aligned; long values truncated with the full value in a tooltip |
| Icons | Harness's icon set, 16px, beside a text label for any action a person must recognise. An icon-only control has an accessible name and a tooltip |
| Empty states | One sentence naming the next action |

## Rules every screen follows

- **No secondary text:** never a small muted line under a name or value. Put details in their own column or a tooltip.
- **Naming:** the main agent is the Leader in all UI text. "Orchestration" is only its name in the agent picker. Agents are called agents, never subagents or teammates.
- **State words:** Running, Question, Problem, Queued, Finished, Stopped, Offline. Use one word, plus a semantic dot.
- **Labels say what the action does,** such as Start the work, Merge into main, Remove. Never use OK or Submit.
- **Errors** name what failed and what to do, and keep the person's input, for example "Could not reach Home. Check the SSH connection, then choose Reconnect."
- **Plain words:** no internal terms (must_fix, batch, follows) and no raw git or shell output.
- **Every action is reachable by keyboard.** Menus and dialogs return focus to their opener.

## Native surfaces

- **Android:** `pnpm --filter @symphonai/mobile theme` generates `theme.generated.ts` from Harness's theme. Components use only those names, in light and dark.
- **Notch:** always dark, to blend with the notch. Its colours are generated from Harness's dark palette in the same way: text, secondary text, warning, error, success and done. Its background is pure black, the one hard-coded colour, because it must match the hardware notch.

## Review

Look at each changed screen populated, empty, waiting, failed and offline, in light and dark, at a narrow width, and with long paths and Korean text. The reviewer should be able to answer: what is running, what needs my decision, what changed, and how do I stop it.
