# SymphonAI on DeepSeek Harness

Specs 01a–01bF3: a Leader that reads and delegates through one `agent` tool, with independent implementers that cannot start agents. Harness remains an external dependency. All DSH packages target exactly `0.2.2-rc.5`. Spec 02a adds a live Agents panel to the right sidebar; 02bF4 routes every piece of work through a spec and a terminal report; 02bF6 adds follow-up spec ids, a composer status strip and a quiet Leader display; 03a runs up to three one-off checks through the implementer’s shell and derives the report outcome from real results.

## Build and install Web

Use Node **24.9.0 or newer**, pnpm **10.28.2**, and a clean checkout. Install pnpm through your normal package manager if necessary. From this repository:

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run pack:bundle
export SYMPHONAI_BUNDLE="$PWD/dist/symphonai-bundle-0.1.0.tgz"
pnpm exec dsh plugin --profile web add "$SYMPHONAI_BUNDLE"
pnpm exec dsh --profile web
```

`pack:bundle` compiles the plugin and copies its output into the bundle before packing. The archive is a local-path installation with no workspace links. Keep that archive available if pnpm later reinstalls the profile. The Web profile owns its own dependencies and lockfile; repository dependencies are build tools. Profile installation automatically selects the bundle in `dsh.profile.bundles`.

Open the printed Web URL. Configure your model through Harness's normal UI, then create a **new** conversation. `Leader` should be selected; `Implementer`, `Explorer`, and `Reviewer` should also appear in the preset list. On a previously customized profile, a saved user default (`selectedDefault`) or later profile patches can override the bundle default; select Leader as the default in the preset UI. Existing conversations keep their previous composition.

The Leader retains reading, search, shell, and agent controls. Its filesystem plugin has `write`, `edit`, and `applyPatch` disabled; it does not mount `str_replace_editor`. Its only agent-starting tool is `agent`, backed by the stock spawn provider and selecting the `implementer`, `explorer`, or `reviewer` preset by role. None of these presets mounts fork or workflow tools. Implementers keep their file tools and normal shell permissions. They report through `submit_report` and do not expose `list_agents`, `send_message`, or `interrupt_agent`.

The Leader persona directs it to delegate file changes immediately, describe tasks in words rather than write finished code, reuse agents for follow-up work, and check their results. Implementers work within the assigned spec and call `submit_report` to deliver their report and end the turn; they report blockers through `submit_report` and cannot message the Leader mid-task. Neither preset exposes `plugin_manager` or plugin-market tools. The person manages plugins through the Plugins page.

Each Leader conversation uses the live Implementer limit in **Settings → SymphonAI** (1–3, default 3). Existing conversations remain when the limit is lowered, while admissions respect the new active limit. The Leader plugin makes the only routing decision. `follows` pins follow-ups to their original owner; otherwise `agent` with `agent_id` sends a new spec to that idle agent; work for a busy target is queued and an unknown target lists the team. With `follows: new` and no agent id, the longest-idle agent is reused, or a new one starts if capacity remains. When all slots are busy or starting, the tool queues work within the bounded queue; the Leader does not resend queued work. Claims bridge delivery until an agent becomes running, and distinct pending new identities count only once alongside the catalog. Delivery failures release claims. Idle ordering uses live status transitions and, after restart, the latest turn-end time from public read-only session history. A failed catalog/history read refuses routing rather than risking an extra agent.

Every Leader, Explorer or Reviewer bash or pwsh execution receives a transient **read-only** policy, including when the session's permissions picker says Full access. Wider `sandbox_permissions` requests are refused because Leaders delegate changes and Explorers and Reviewers change nothing. The plugin checks the confinement provider's result before a command spawns and refuses anything other than full enforcement; an unavailable backend also fails closed. On Windows the published ACL runner reports partial enforcement, so Leader, Explorer and Reviewer shell commands are refused. Linux needs a backend reporting full enforcement; macOS uses Seatbelt.

The plugin identifies the calling shell policy's session through the live agent registry and checks `composedPreset` for that agent. It never changes a saved permission choice or appends a sandbox-mode event. An implementer therefore inherits the person's normal saved policy, rather than the Leader's forced per-call read-only policy. If the person explicitly selected read-only for the parent session, stock inheritance still gives the child that saved restriction; this bundle does not grant extra permissions to children.

For isolated Web review, set a temporary home **before** the install and launch commands:

```sh
export DSH_HOME="$(mktemp -d /tmp/symphonai-review.XXXXXX)"
```

## Agents panel

The Agents panel groups work into **Needs you**, **Running**, **Queued**, and **Done**, followed by the team and settings. Open a card for its spec, report, related work and Git changes. Changes load on demand. Diffs for work outside a loop reflect the files as they are now.

Answer plan and loop questions from the panel or the chat popup. The first answer settles both. A finished loop can be merged or left on its branch from the panel. Leaving it moves the card to Done and keeps the branch available to merge later.

The header's **Agents** action opens a right-sidebar tab and shows the counts for work that needs you and agents that are running. The sidebar guide page offers the same tab. The Team section shows live Running or Idle status and opens each agent's conversation. When viewing an agent, the panel uses its parent Leader's catalog. Harness owns the sidebar layout and live projections.

The panel inherits the app's theme colors, wraps labels in narrow panes, and supports keyboard focus. Desktop theme, narrow-window, messaging, and restart behavior still need reviewer verification. Existing stock transcript and breadcrumb copy can still say “subagent”; the new panel and action say “agent.” The [02a report](specs/report/02/02a-report.md) lists the remaining wording and its owners.

`plugins/board` has its own TypeScript project alongside the unchanged Leader project. `pnpm run typecheck` checks both. `pnpm run pack:bundle` compiles both and uses esbuild to emit the board's browser factory, matching the published `window.__ModuleLoader__.load` protocol. React and the published Harness platform modules stay external and resolve from the app's module table. The build rejects dependency inlining and unsupported runtime imports.

The archive exports its board host marker at `@symphonai/bundle` and declares `dsh.client` plus `./client` on that package. A package-root Loader row makes it discoverable: the published scanner ignores package subpaths, including the existing Leader policy row. The browser artifact and its declarations are copied into the archive; no workspace link is installed. The stock `ui-subagent` plugin stays enabled for conversation navigation and breadcrumbs.

Disabling the bundle removes the panel and its header override; Harness's original header cell resumes. Restart after reinstalling an updated archive, and use the Plugins page to disable it.

## Role settings

**Settings → Providers** provides a model picker and a limit for Implementer, Explorer, and Reviewer. Models come from the configured provider catalogs. “Same as Leader” is the default. Role changes save to the board plugin's own `symphonai-board` config form through the active profile's Cordis patch. The volatile `roles` field stores each role's `model` (empty string or `{provider, model}`) and integer `limit` (1–3). Defaults are 3 Implementers and 1 Explorer and 1 Reviewer. All three roles use their own model and live limit.

Changes apply live. Admission reads the current role limit and includes pending batched reservations. Lowering a limit retains existing conversations and restricts new work to that many busy or starting agents. New children receive the configured route through `request.agentOptions` after the public LLM resolver validates it; changing routes uses that model's reasoning defaults. A removed or unlisted model falls back to the Leader's current route, and settings identifies the missing choice. The model directory refreshes while settings is open. Existing agents keep their model when reused. The panel and status strip show the model name saved when each new agent starts; old records without model metadata keep their original display.

## Explorer questions

Use `agent` with `role: explorer`, `question`, optional `context`, and `follows: new` (or the earlier question's id). Implementer is the default role and still requires its complete spec fields at execution. Explorer calls do not use those fields or run checks. Questions receive independent sequential ids `Q1`, `Q2`, and so on; even a follow-up gets the next Q id while recording which question it follows. `follows: Q2` pins it to Q2's Explorer, subject to that role's busy rules. New questions otherwise reuse the longest-idle Explorer. Explorers never occupy an Implementer slot, including in batched calls. Cross-role follow-ups and cross-role explicit targets are refused.

The Explorer preset exposes file reads, glob/grep search, the platform shell, and `submit_answer`. It has no file mutation, agent-starting or messaging tools. The plugin enforces the same transient read-only shell policy as for the Leader, even under a saved Full access choice, and refuses escalation or incomplete confinement. The exact Explorer persona asks for evidence and path:line references. The Leader persona asks it to consult an Explorer before writing a spec when understanding the code requires more than a quick look.

`submit_answer` accepts required `answer` and optional `references` (each a single `path:line`). It saves to the parent's existing private work-history file before delivering through the subagent service, then ends the turn. Failed delivery preserves the answer and returns a visible delivery failure while concluding. Invalid input or failed saving permits correction. A once-per-turn stopping reminder asks for a missing answer; tools are refused after a terminal answer until a new turn. The Agents panel displays questions, answers, references and notes; panel and status strip distinguish `Explorer 1` from `Implementer 1` and include their saved model names. Old histories without a role remain Implementer histories.

## Reviews

Use `agent` with `role: reviewer`, `spec_ids` (ids of specs with saved reports), optional `context`, and `follows: new` to request a review. Reviewers use their own model and limit, and are named `Reviewer 1` independently of other roles. Each review receives the next `R` id. They receive per-spec id/goal/outcome/file summaries and read complete specs/reports with read_spec/read_report, plus files, git diff and git status. Whole diffs are not pasted into the initial message. Their preset has the same file/shell restrictions as Explorer; it exposes `submit_review` instead of `submit_answer`.

Automatic review groups work by the latest genuine person message (`user/message` with source `user`), recorded as a batch id on each entry. Agent messages and plugin review notifications do not start a new batch. Sessions with no person message use a stable initial batch id. Readiness is reconsidered after work-history changes, child status changes and delegation completion. The host coordinator waits for every child to stop running, every agent's latest saved entry to have a report/answer/review or a terminal/error state, and agent-tool dispatches to finish. Concurrent completion events are coalesced and serialized per Leader; the normal agent tool's reservation and role-limit rules still apply to automatic starts. Saved review entries and their covered spec ids prevent another trigger for the same round, including after reload.

A round qualifies when at least two previously unreviewed spec reports list a non-documentation changed file. Documentation is recognised **only** by case-insensitive final extensions `.md`, `.txt`, `.rst`. An extensionless README, a file inside a `docs` directory, or any other extension counts as code. Single-spec and documentation-only rounds do not start a review automatically. After must-fix findings, completing a follow-up to a reviewed spec triggers the next review even for one fix; it includes the earlier reviewed specs alongside the fixes.

`submit_review` accepts `findings`, each `{spec_id, severity: must_fix | suggestion, finding, evidence}`. Prefer concise evidence; multiline evidence is accepted and use `path:line` for a specific location, otherwise any one-line observation is accepted, and each id must belong to the review. An empty list means no findings. Findings are saved and delivered must-fix first, then the turn ends. The panel displays the review's round, findings, evidence and any cap notice; the strip marks unresolved must-fix findings as failed. Invalid input permits correction. Failed delivery preserves the saved review and concludes with a visible delivery error.

The Leader persona directs must-fix findings into follow-up specs routed by `follows` to the original Implementer, and suggestions into its final summary. At most **two reviews start per batch**, including explicit requests and failed start attempts recorded in history. The second review's remaining must-fix findings carry a cap notice telling the Leader to stop and hand them to the person. The plugin refuses a third request for that batch and never starts a third automatic review. A new person message creates a fresh batch/cap. Automatic review notifications have their own plugin source and participate in the same quiet background-turn display rules as agent messages; the final summary remains visible.

## Plans and approval

The person uses Harness's existing `/plan` and `/plan off` switch. With plan mode on, the Leader reads the code itself or asks an Explorer, gathers the person's decisions, and calls `propose_plan`. Implementer calls are refused until the person approves. With plan mode off, the Leader sends specs directly through `agent`; `propose_plan` is refused. Explorer and Reviewer calls remain available in either mode. The Leader's `exit_plan_mode` points to `propose_plan`.

`propose_plan` takes `summary` (a short title), required `outcome` and `verification` (one or two sentences each), optional `assumptions` and `shared`, and `drafts`. Each draft has full Implementer spec fields (`description`, `goal`, `edit`, numbered `acceptance_criteria`, checks or a `no_checks` reason, plus optional context/contract/do_not_touch/cwd/agent_id) and optional `after` draft numbers. Unknown/self dependencies and cycles are refused; duplicate dependency numbers normalize. The saved plan receives the next `P` id and appears as a card in the Agents panel. Saving starts no Implementers and allocates no S ids.

The same call opens a generic question popup above the message box, with no plan-review intent, sidebar or View full plan link. Its concise Markdown shows the title, outcome, step descriptions and dependencies, end-to-end verification, optional assumptions and where work runs. Full draft goals and specs stay in the panel. **Start the work** without custom text approves, turns plan mode off and starts the existing loop. **Keep planning** or any custom text saves a revision; the text returns directly to the Leader to revise and propose again. With no text (including a skip or close), the Leader asks one short sentence about what to change and waits. Plan mode stays on. A stop leaves the plan unapproved without recording a revision. Without a Git commit, approval tells the Leader to send drafts in dependency order. `/plan off` remains available. Harness queues mode changes during an open turn; admission honors the pending selection. Before proposing, the Leader explores facts and gathers consequential choices in one question popup, recommending an option first; skipped choices become assumptions.

Only the exact Start the work selection without custom text from that popup approves the saved plan. Ordinary chat, custom answers and other questions cannot approve it. Legacy planning records, old decisions and retired-role queue records remain readable; obsolete role settings are ignored. Plan approvals are also available on the pending plan card.

Send an approved draft with `agent({draft: 'P1.2', follows: 'new'})`, leaving spec fields unset. The approved content cannot be overridden. An optional target must respect the draft's agent_id when supplied. Dispatch uses normal Implementer admission/reservations and atomically assigns the next S id, records the draft's `sent_as` link, and saves the spec before delivery. A draft can be sent once; continue a sent spec using follows, including after delivery failure. Independent ready drafts can be sent in a batch.

A dependency must have been sent and have a successful completed report, without an error or non-completed stop reason. A failed predecessor remains blocked until a follow-up in its S family succeeds. If that predecessor is still the owner's current running work, dispatch waits for it to finish; unrelated later work does not invalidate its completion. Unsent, failed or unfinished dependencies refuse dispatch. The panel displays plan goals/drafts/dependencies, approval or revision/cancellation state, revision notes and sent S ids; new plans appear under the Leader. Plans/unsent drafts are not executable work for automatic-review qualification.

## Lean agent messages

Work going down is sent in full; results returning to the Leader use ids and lean summaries. Full saved text remains available in the private work store. All five roles have `read_spec` and `read_report` for S/Q/R/P ids, including a plan draft such as P1.2. Leader and Reviewer can read all work in their Leader's store. Implementer and Explorer can read only ids belonging to their conversation; a sent draft is readable by its receiving Implementer, while the whole plan and other drafts remain restricted. Store-entry UUID reads remain supported for briefs saved before 04fF; new planning requests include their full goal/context and do not need UUID briefs. These tools read only the store, never paths supplied by the caller.

Standalone specs carry the person's latest batch-starting text (first 500 characters), quoted exactly under Request, then the S id and full goal, scope, context, contract, numbered criteria and checks. The Leader cannot supply that quote. Text blocks are concatenated in original order without trimming; non-text attachments are not converted into invented wording. Follow-ups retain the 04a parent/id header, include the request only for a newer person batch, and carry only their supplied fields. Omitted edit/do_not_touch/context default to the parent; inherited context/restrictions are resolved by reference rather than copied into each saved follow-up. Each follow-up must provide its own goal, criteria and checks-or-reason. The panel shows its own fields and a parent link; full effective text is available through read_spec.

Explorer questions include their full text/context and follow-up header. Sent drafts carry the complete spec plus their once-per-agent shared section. Downward work messages do not require a preliminary read_spec call. Reading a sent draft's S spec includes its shared section at most once.

Plans accept `shared` for layout/interfaces needed by every draft. It is stored once; guidance asks the Leader to avoid repeating it in draft context/contract, but repeated text is accepted. Each receiving agent gets it once under Shared (P1); later drafts for that agent say “Shared section P1 as before.” Receipt is recorded after successful delivery. Drafts and full plans remain available through read_spec. The popup receives concise Markdown with title, outcome, steps, verification, assumptions and where work runs. Full execution details remain in the panel and read_spec; saved plans without assumptions, outcome or verification still load.

Reports delivered to the Leader contain id/outcome, one-line summary, changed files and failed criteria/checks only, with at most the last 500 characters of a failed check's output. Answers carry their id/first line and read_report reference. Reviews carry id/round, must-fix findings in full and a count/reference for suggestions. Reviewer requests contain per-spec id, goal first line, outcome and files, never pasted full specs/reports. Running-agent notes are stored on the entry and delivered in full, retaining the stock send_message result shape. Full reports, answer references, findings and notes remain fetchable.

Text fields and string lists accept up to the 20,000-character safety cap, including goals, context, contracts, summaries, answers, criteria, checks, evidence, shared text and assumptions. Over-cap errors collect all offending fields/lists with one-based item numbers and actual lengths. Full text is saved; report summaries, answer previews and descriptions sent upward are shortened at word boundaries. Multiline evidence, natural-language references, checks together with explanatory no_checks notes, repeated shared text and duplicate review ids/dependencies are accepted (duplicate ids/dependencies are normalized). The personas guide concise writing and meaningful checks rather than refusing writing style. The plugin does not claim to prove arbitrary shell checks' semantic quality.

The panel labels each successful delivery's estimate “≈ tokens” (characters divided by four, rounded up), and shows a conversation total from measured delivery characters. Older/unmeasured or undelivered entries are labelled rather than counted as measured zero. These estimates cover outgoing work messages and successful read_spec/read_report results, not actual model token usage or provider billing. Read results are recorded as kind read on the source entry and counted in the total; a measurement write failure never fails the read. Read tools create no custom conversation-log events. The work store persists lengths and shared receipts, not duplicate message bodies.

## Specs and reports

For a new Implementer spec, the Leader's `agent` tool requires `description`, `follows`, `goal`, `edit` (allowed files/folders), and a non-empty string list `acceptance_criteria`. Follow-ups can omit description/edit/do_not_touch/context; their parent supplies those defaults, while goal/criteria/checks describe this follow-up only. Optional fields are `do_not_touch`, `context`, `contract`, `checks` (prefer one to three one-off commands) and/or `no_checks` (a reason for work that cannot be run), `cwd` and `agent_id`. Scope is rendered as “Edit only” and optional “Do not touch”. Criteria and checks are numbered from 1. The tool no longer accepts scope/validation as its spec fields. Empty optional sections are omitted, with no closing reminder line. An empty edit field is refused because the spec needs recorded scope; scope wording is guided rather than checked against a placeholder blacklist. Every new spec requires checks or a nonempty no_checks reason; both may be supplied. Standalone messages quote the request before their spec id; follow-ups begin with their parent/id header. Implementers have no send_message tool; submit_report still uses the subagent service to deliver reports. A spec is saved before delivery; failure refuses delivery. cwd applies to new agents. New agents use the model chosen in **Settings → SymphonAI**.

Implementers submit `summary`, `changed_files`, and `criteria`: exactly one `{number, met, evidence}` result per criterion. Prefer concise evidence; multiline evidence is accepted and `risks_and_notes` is optional. Missing, duplicate or out-of-range criterion numbers are refused with the expected numbers. The report tool no longer accepts agent check claims. After criteria validation, the system runs the spec's checks sequentially through the real shell service with the implementer's current directory, managed environment and standing sandbox policy, without escalation. Each check gets at most 120 seconds and the set six minutes. Failure or timeout does not skip later checks; cancellation stops the remaining work. Commands are not written into a suite or into the project by the plugin.

The plugin derives **failed** if any criterion is not met or any system check fails, times out or cannot complete, otherwise **completed**. A pass requires exit 0 without timeout/abort. Each record keeps its command, exit/timeout, and the final 4,000 characters of combined output. Both the Leader's report and the implementer's tool result include the results. Check state is saved before execution and updated after each command: repeated reports or restarts reuse records, never rerun them. An interrupted/unrecorded result remains failed; use a new follow-up spec for another attempt. Follow-ups inherit no earlier checks. Old reported check claims remain records; they do not trigger automatic execution. More than three checks are accepted within the same six-minute total budget; commands that cannot finish within it are recorded as failed.

The panel shows system checks with their command/result and output in collapsed details marked “Run by the system”; specs and no-check reports show the saved `no_checks` reason, falling back to “No checks” for older entries without a reason. Old check claims are labelled “Agent-claimed”. The full report remains available through read_report and in the panel; the delivered summary carries failures only. Reports still save before delivery to the Leader and end the turn with concludeTurn. Failed delivery leaves the report saved and returns a delivery failure while concluding; failed validation/save permits correction. The existing once-per-turn report nudge remains. Older version-1 specs/reports keep their text fields and saved outcome (missing old outcomes default to completed); no migration or quarantine is triggered. For an ongoing old text spec, a new numbered report treats its criterion text as one item. Old free-form validation text is retained for display, not treated as an executable command.

All work goes through `agent`. New work sets `follows: new` and gets `S1`, `S2` and so on, even when it reuses an agent. Follow-up work uses `follows: S2` and goes back to the agent that did S2; ids become `S2F1`, `S2F2`, including when following a follow-up. Work for a busy owner is queued and is never reassigned to another idle agent. Missing `follows` is refused. Invalid values list `new` and the saved spec ids; `follows` and `agent_id` must agree if both are supplied. Assignment is part of the atomic saved-entry transaction. Failed delivery attempts retain their ids; older entries without ids remain readable and show none. The tool result names the spec id and implementer; the panel shows it beside the description. Standalone prompts name the new spec; follow-ups begin with their parent/id header and carry only supplied changes. The persona explains that `submit_report` ends the turn; the spec itself has no closing reminder. Leader `send_message` is only a quick reply to a running agent; it becomes a note under the latest spec and does not need a separate report. Sending to an idle agent is refused with instructions to use `agent` and `agent_id`. Implementers have neither send_message nor ask_user_question; the Leader retains those tools. Earlier saved `follow_up` entries still load and display.

Open a work card for its spec, report and related work. **Open conversation** is available from the Team section and work details. The panel polls the authenticated read-only `/symphonai/work` route every two seconds. Waiting status comes only from Harness's live agent status. Initial activations supply final text through `startActivation().result`; without a structured report this appears as **Unformatted report**. Specs sent to existing agents, including after restart, have no result promise: `submit_report` is their only report source; when idle without one, the panel says **No report was submitted.**

New agents are named **Implementer 1**, **Implementer 2** and **Implementer 3** in start order. Numbers are saved separately from the current job and stay fixed on reuse and restart. The panel shows the name beside the latest spec description. For older conversations it numbers by the saved agent order; old Harness catalog labels and existing breadcrumb/list-agent/conversation title labels are not rewritten.

In Leader conversations with agents, a single status strip sits immediately above the composer card, centred and sized with Harness's queue-dock/composer width, clearance and inset variables in the public `conversation.input.dock` slot. Each item shows an icon and the implementer's name: a shared loading icon while running, `✓` for completed, `✗` for failed/delivery error/abnormal stop, or `!` for no report. It stays separate from the card, keeps one line and scrolls horizontally on overflow. It uses the latest spec and live running status. Status is in the accessible label; clicking opens that agent. The former per-spec chat rows are removed, and stock agent tool rows are hidden only in Leader. The panel keeps its history and reports.

Quiet mode hides entire agent-message/completion-started Leader turns, including tools, work-details groups and tails. Person-input turns and question turns remain visible. With no running agents, the last agent-started turn before the next person input (or the latest one in the loaded history) remains visible as the final summary. This is recomputed from the transcript and live state after restart. While agents are running, all non-question agent-started turns are hidden. **Show activity** reveals intermediate turns and notices; **Hide activity** restores quiet mode. This choice is per conversation, in memory only, and defaults off. Agent tool rows stay hidden in either mode.

Question cards, answered-question bubbles and text with question punctuation or request/decision wording are protected. Plain-text detection is deliberately conservative and lexical; unusual phrasing/languages still need reviewer checks. Composer question controls are outside the turn-hiding CSS. In our implementers, Leader messages keep the existing normal user-message display with only the exact runtime prefix removed from a cloned display value. Roles use the preset projection and direct lineage; Standard stays stock. No message or log record is removed, and the model receives every message. The Leader persona requires quiet background handling, a plain-language final summary of what was built, checks and the next step, with ids only as bracketed panel pointers, and no new code even as examples or sketches. Disabling the bundle restores stock display.

Files live at `$DSH_HOME/symphonai/work/<leader-session-id>.json`, using Harness's home resolver. Writes are serialized per conversation, flushed privately and atomically renamed. Damaged files are preserved with a `.damaged-<id>.json` suffix; if preservation fails, operations fail instead of overwriting. A warning remains visible until a new entry is saved. New and legacy text fields use the 20,000-character safety ceiling. Storage also limits each agent to 256 entries, each entry to 256 notes, each conversation to 256 agents and 16 MiB; changed-file lists allow 256 paths of up to 4,096 characters. Criterion and check lists allow at most 256 items. Each list is bounded to 20,000 total characters. Report evidence allows 20,000 characters per result, including multiple lines. Initial fallback text is truncated at 20,000 characters. Old task files remain untouched.

Implementers use their immutable parent session metadata. Forks start a new history; deleting a conversation leaves its file on disk. Disabling the bundle removes its tools, route and panel, preserving files for re-enabling. There are no custom conversation-log records. See the [03a report](specs/report/03/03a-report.md) for validation and remaining app checks.

## Install Desktop

Install a Desktop release whose Harness runtime is **0.2.2-rc.5**. Launch it once to initialize its profile, then fully quit it. Desktop must be managed with **its bundled CLI**, rather than the repository's npm-installed CLI.

On macOS, set this variable to the actual installed application path; its name is not significant:

```sh
export DSH_DESKTOP_APP="/absolute/path/to/your-installed-application.app"
export DSH_DESKTOP_CLI="$DSH_DESKTOP_APP/Contents/Resources/runtime/cli/bin/dsh"
"$DSH_DESKTOP_CLI" plugin --profile desktop add "$SYMPHONAI_BUNDLE"
"$DSH_DESKTOP_CLI" plugin --profile desktop list
open "$DSH_DESKTOP_APP"
```

On Linux, use the installed `resources/runtime/cli/bin/dsh`; on Windows, use `resources/runtime/cli/bin/dsh.cmd`, then reopen the installed application normally. Use the same `plugin --profile desktop add <absolute archive path>` arguments. Do not launch `dsh --profile desktop`: the Electron application owns booting that profile.

Desktop runs the complete Web application, with the same presets and guard. It owns `$DSH_HOME/profiles/desktop` separately from Web's `$DSH_HOME/profiles/web`; neither installation links to the checkout or shares the other's executable package tree. pnpm may reuse its content-addressed store. Desktop supplies its own Electron Node runtime and pnpm. CLI and Desktop should use the same intended `DSH_HOME` when managing their respective profiles.

## Reviewer acceptance

The reviewer runs the app checks with a real model. Implementation validation uses TypeScript and one focused demonstration, with no test suite or real-model calls.

1. Create a new Leader conversation. Verify `agent`, reading/search/shell/control tools, and the absence of `subagent_fork`, `workflow`, `subagent`, and the four file-changing tools.
2. Request a small code change. Verify that `agent` starts an implementer and its write appears in the changes panel.
3. Ask the Leader to run `echo x > file`; verify denial and that the file is absent. Repeat with the session set to Full access. A wider `sandbox_permissions` retry must be refused with the explanation that the Leader delegates changes.
4. Verify that `ls` and `git status` work on a host with full confinement. A partial or unavailable backend must refuse the Leader command instead of falling back to unconfined execution.
5. Verify implementer file-tool and shell writes under normal writable permissions. Its tool list must contain listing/messaging controls and no agent-starting tool.
6. Disable the bundle, restart, and create a Standard conversation. Verify stock tools, shell writes, and the person's original saved permission choice.

The [01b report](specs/report/01/01b-report.md) records the shell demonstration and its limits; the [01bF report](specs/report/01/01bF-report.md) records persona, configuration, lockfile, and packaging checks. It does not claim that the real-model or app UI checks have been run. Stock shell denial text may still suggest an escalation retry; the bundle guard refuses that retry for a Leader, Explorer, or Reviewer.

## Disable or remove

In each application's **Plugins** page, disable `@symphonai/bundle` and restart. Start a new stock conversation; if a saved default still names Leader, choose Standard as the default. To remove the Web installation while it is stopped:

```sh
pnpm exec dsh plugin --profile web remove @symphonai/bundle
pnpm exec dsh --profile web
```

Fully quit Desktop before removing its installation:

```sh
"$DSH_DESKTOP_CLI" plugin --profile desktop remove @symphonai/bundle
open "$DSH_DESKTOP_APP"
```

Disabling/removing the bundle removes its presets, default override, and guard. Use new conversations for the stock-behavior check: live agents may retain retired preset revisions until disposed. No Harness source or shipped bundle is modified. Leader shell writes are confined under spec 01b; saved permission choices remain unchanged when the bundle is removed.

## Waiting work (05a)

Valid work queues when role capacity is full, its follow-up owner is busy, or approved draft dependencies are unfinished. It receives its S/Q/R id immediately (pending planning keeps its request UUID), and the tool reports a single queued line. The plugin drains through the ordinary agent router and reservations; the Leader must not repeat queued calls. At most 16 items wait. `unqueue` removes a waiting item by id. Failed dependencies block their drafts and are named in the failed report; after a repair, the draft can be sent again. Queue state/reason/order appears in the panel and waiting count in the strip. Queued work prevents premature automatic review. Queue persistence is implemented; restart delivery is added in 05d.

Approved plans in a committed git repository run as loops on `symphonai/<summary>` branches. The approval explains that uncommitted changes are excluded. Each spec runs in an isolated worktree; host git squashes completed work into the loop branch. The person's checkout stays in place. Ignored dependency folders are linked; ignored `.worktreeinclude` matches are copied opaquely. Conflicts pause delivery and retain worktrees. Without a committed repository, approval uses the earlier manual draft workflow.

When a loop and its reviews finish, combined checks run. If all pass (including no checks), it finishes automatically: worktrees and spec branches are removed, the loop branch stays, and the person's checkout is unchanged. Restart recovery also finishes passing loops waiting for a decision. Failed checks still ask **Keep** or **Discard**, and conflicts still ask whether to resolve, keep what is done, or discard. Cancelled loops always ask. `loop_decision` reopens an unanswered question.

When the person asks to merge, the Leader calls `merge_work` with a kept loop's branch from this conversation. The tool runs in the person's repository under its Git lock and refuses while stopped. It checks for detached HEAD, existing integration, merge-tree conflicts, and overlap with staged, unstaged or untracked changes (ignoring `.symphonai/`). Safe merges fast-forward or create a merge commit; failed merges are aborted when in progress. After saving the target branch, commit and time, it removes the merged loop branch with `git branch -d` and records `branch_deleted: true`. If Git refuses deletion, the merge still counts and the result explains why the branch stayed. Calling again also cleans up branches merged earlier or by hand; a saved merged branch that is already gone returns without further Git work. Kept branches that have not been merged stay. The panel shows **Finished on <branch>**, **Merged into <branch>**, or **Merged into <branch> · branch removed**. Old merge records without `branch_deleted` still load. Branch slugs and collision suffixes keep whole words within 40 characters.

Opening a saved conversation recovers its loops and queued work. Interrupted specs continue with their owner in the same worktree; missing worktrees pause the loop. `cancel_loop` removes waiting work, interrupts running agents, and asks Keep/Discard; the saved result is `cancelled` with the person's choice. The panel marks resumed/continuing work and lists unknown worktree folders, which are left alone. Reused agents' file policy follows only their host-assigned worktree; the Leader and read-only roles retain their restrictions.

Stopping the Leader now stops the conversation's agents, holds queued work and pauses running loops without deleting their work. The panel shows **stopped by you**, the time, held items and paused loops; the strip shows **Stopped**. The next person message gives the Leader the stop summary. `resume_work` delivers held results together, continues interrupted specs through the existing recovery path, and resumes checks and queue delivery. New specs remain held until then. `stop_all` applies the same stop from a message. Open approval and loop-decision questions remain answerable; approving a plan while stopped saves approval and waits to start it until resume. `cancel_loop` and `unqueue` remain available while stopped.

## Memory

The Leader can remember preferences and project facts across conversations. Home stores the memories, and Mac-owned conversations can read the last copy while Home is offline. Ask the Leader to remember or forget something. Open **Agents → Memory** to see what it remembered. Hover a title to read it, or use the row menu to remove it. The last copy is read-only while Home is offline.

## Roadmap

The **Roadmap** tab shows a project's agreed phases, their progress, and what to check in the app. The Leader keeps the roadmap under DSH_HOME using the roadmap tool.

Ask the Leader to start a phase. It enters plan mode in the current conversation and proposes the specs for that phase. After the loop finishes, the Leader names the next phase and waits for you to start it.

### Usage and estimated cost

The Agents board reads token counts from durable Harness session logs. The
authenticated `GET /symphonai/usage?session=<leader-id>` route groups them by
work item, loop, role and model. Steps without recorded usage are counted as
unknown. Estimates use USD per million tokens for input, output, cache reads
and cache writes. Pricing uses the profile override, official pricing rules,
the daily OpenRouter snapshot, and the dated built-in table in that order.
The Prices button on Settings → Providers opens a read-only model catalog.

Price overrides belong to the `symphonai-board` row in the active profile's
`cordis.patch.yml`. Use Harness's **Open configuration file** action to locate
it. Rates are USD per million tokens. Include only the fields to override.
Existing overrides saved by older versions use the same format.

```yaml
- id: symphonai-board
  config:
    prices:
      overrides:
        - provider: openai
          model: gpt-5.6-luna
          prices:
            inputTokens: 0.2
            outputTokens: 1.2
```

The supported rate fields are `inputTokens`, `outputTokens`, `cacheReadTokens`,
and `cacheWriteTokens`.

The Agents panel shows recorded tokens and estimated cost on work cards and in
loop details. The bundle also mounts Harness's experimental **Statistics**
conversation tab for per-turn and per-step usage and timing. The Desktop
0.2.2-rc.5 runtime already ships this package. Recheck the package-root row
and client load when upgrading Harness.

### Anthropic billing

Under **Settings → SymphonAI → Billing**, save an Anthropic Admin API
key and optionally an API key ID (`apikey_…`). Give Harness a dedicated
Anthropic API key to scope billing to its requests. With no ID, Billing shows
the whole organization. The admin key stays in Harness's credential store.
Use **Remove** in Settings to delete it.

The Agents **Billing** section compares up to 31 completed UTC days of
Anthropic token usage and costs with estimates from local Anthropic-route
session logs. It marks differences above 10% for days covered by both
analytics reports. Dollar estimates use the rates in **Settings → SymphonAI → Prices**. The latest
successful report is saved under `$DSH_HOME/symphonai/billing/anthropic.json`.
Opening the panel checks at most hourly. **Refresh** requests the latest
analytics on demand.

## SymphonAI app on macOS

Run `pnpm install` and then `pnpm run app:install` with Node 24.9 or newer
and pnpm 10.28.2. The install command builds and signs `SymphonAI.app`
for this Mac and places it in `/Applications`. Open **SymphonAI** from Finder,
Launchpad, or the Dock. The installed app carries its own Node, pnpm, and
Harness. Preview launches use the login shell’s PATH to find project tools.

To update a local installation, quit SymphonAI, run `git pull`, and rerun
`pnpm run app:install`. The installer moves the previous app to the Trash.
The local signature requires no Apple Developer account. Use
`pnpm run app:install --dest <dir>` for an alternate install directory, or
`pnpm run app` to start the development shell from the checkout.

The shell creates the `symphonai` profile from Harness's Web template and
reinstalls the development bundle on startup using the repository's pinned
Harness CLI. Both the installed app and the development shell keep profiles,
conversations, credentials, and work data in `~/.symphonai-app`. The app creates
the `.symphonai-home` marker there and refuses to start in an existing default folder
without it. An explicit `DSH_HOME` selects a different location and bypasses
the marker and migration checks. On first start, SymphonAI copies
conversations and their attachments, the workspace list, SymphonAI work and
usage data, launch approvals, and eligible Desktop model settings from `~/.dsh`
when that directory exists. An earlier migration fills in missing attachments
and the workspace list once. Enter your
API keys again in Settings. Credentials and profile `.env` files stay in
the original Harness data. If a copied conversation uses an unsupported log
format, the copy stays on disk. External links open in your system browser. The host log is at
`~/Library/Logs/SymphonAI/host.log`, with launch tokens masked.

**Settings → SymphonAI** shows the Harness version in use. This checkout moved
to `0.2.2-rc.5` in 12j. Conversations written by rc.3 open in rc.5. An rc.3
build cannot open rc.5 logs that contain the new DeepSeek web search event.
Run
`pnpm run harness:check` in the checkout to compare the repo's pin with npm's
`latest` and `next` releases. If a newer version is available, ask Claude for a
move spec. Make the update in the repo and rerun `pnpm run app:install` once the
change lands. Release downloads will come later.

| Harness Desktop feature | In SymphonAI |
|---|---|
| Native project and folder picker | Harness Web's workspace picker |
| Native Browser tab | Harness Web's iframe Browser tab and system-browser links |
| Signed installation and automatic updates | Local signing and updates through `pnpm run app:install` |
| Desktop runtime and package manager | Pinned Harness CLI, pnpm, and a bundled Node runtime |

### Ubuntu server

The Mac installer packages server archives for Ubuntu 22.04 or newer on
arm64 and x64. In a development checkout, `pnpm run app` builds missing or
outdated Ubuntu archives before opening, including when only a plugin changes. You can also build just the archives
with `pnpm run app:install --servers-only`. The SSH installer uses your OpenSSH
configuration and key. It installs the server under `~/.symphonai-app/server/`
and installs Linux dependencies on Ubuntu, where npm registry access is needed.
Harness listens on Ubuntu's loopback address. The `symphonai.service` user unit
logs to the journal and keeps the current and one previous server version.
The install key includes a content hash, so an uncommitted package change is
installed on the next connection and an identical rebuild reuses the server.

If Ubuntu refuses to enable linger, run the `sudo loginctl enable-linger`
command shown during setup. The first server installation copies saved API
key references from this Mac over SSH. SymphonAI uses the Mac’s
`~/.symphonai-app/.credentials.yaml` first and fills missing names from
`~/.dsh/.credentials.yaml`. Ubuntu keeps any existing names on first install.
Browser sessions and account grants stay in the credential store where they
were created.

To update keys later, connect to Ubuntu and use **Settings → SymphonAI →
Copy API keys from this Mac**. Review the names and confirm any replacements.
The app updates Ubuntu’s credential file without restarting Harness.

In the Mac app, open **Settings → SymphonAI → Computers** to add an SSH alias
or enter `user@host`. Use the same section to rename or remove computers and
choose the default view at startup. The sidebar groups workspaces and
conversations under each computer. Choose any conversation to open it on
the computer where it runs. **New conversation** and **Add workspace** act on
the computer whose row you use.

The Mac host stays running while the app is open. Remote connections use
separate loopback-only SSH forwards, and each reconnects independently. The
sidebar keeps the last list for an offline computer during reconnection.
Remote work continues when the Mac sleeps or the app quits.

If the connection reports a passphrase-protected key, run the displayed
`ssh-add --apple-use-keychain` command on the Mac, then choose **Reconnect**.
Add these lines under the matching `Host` entry in `~/.ssh/config` to reuse the
passphrase after a restart.

```sshconfig
  UseKeychain yes
  AddKeysToAgent yes
```

If Ubuntu did not accept a key, run the displayed `ssh-copy-id` command to
authorize your Mac key on that account, then choose **Reconnect**.

#### Where projects live

| Project | Where it lives | Workflow |
|---|---|---|
| Web only | Ubuntu | Build there and view it in Preview or on the phone. |
| Web and Android | Ubuntu | Build the APK with the Linux Android SDK. Test on a phone with adb over Wi-Fi or on the Mac’s emulator. |
| Mostly macOS or iOS | This Mac | Build and sign with Xcode on macOS. |
| Shared code with a macOS build | Ubuntu and a Git clone on This Mac | Develop on Ubuntu. Clone with `git clone <ubuntu-host>:~/path`, then pull and build on the Mac. Push fixes back. |

Use Git to move project files between computers. Ubuntu desktop GUI apps
require remote desktop, such as Ubuntu’s RDP sharing.

### Native Preview

Open **Preview** from the conversation's right-sidebar tabs. The shell
remembers the most recent preview selection per conversation.
Use **Pick** to select an element, write a note, and save it. **Send** submits
the notes together as one message, queued behind a running turn. The chat
shows each note beneath an element chip. Hover over or focus a chip to see
its HTML and computed styles. The note editor shows the captured image.
Check **Include screenshot** on each note whose image you want to send.
You can change that choice in **Edit**. The message includes the selected
images when the conversation's model accepts them.

Preview pages use a separate Electron session. The shell blocks guest requests
to the Harness host and injects no preload into a preview page. In the plain
Web profile, the tab points to the SymphonAI app.

### Opening project previews

In the SymphonAI app, right-click an HTML file and choose **Open in Preview**,
or use the matching button in Document Preview. The shell serves that folder
on loopback and reloads the Preview after a file change. Hidden paths and
files outside the served folder are unavailable.

For a dev server, save a list of launches in `.symphonai/launch.json`. Each
entry has `name`, `command` and `port`, plus optional project-relative
`cwd` and page `path` (defaults to `/`). Start and Stop are available in
Preview. Stop controls the app's own launch process group. A server already
answering on the port can be previewed without starting another process.

In the shell, the Leader can open an HTML file with `preview_show` or save
and open a launch with `preview_start`. A new command requires approval once
per project. The **Start** button also grants approval for that command.
Approval records stay in `$DSH_HOME/symphonai/`. The conversation remembers
its selection, and saved launches start on request.

Choose **SymphonAI (this app)** in Preview to open the current device's signed-in web UI in a separate view. Use **Copy for Claude** to copy all saved picks as Markdown for Claude Code. The copy includes selectors, visible text, HTML and available React component names, with token-like values hidden. The notes stay in Preview for editing or sending to the Leader.

Remote Preview opens managed HTML files and launches over SSH. The Mac gives each
remote Preview port its own loopback SSH forward and closes unused forwards
after five minutes. Requests from a preview to public addresses still go out
from the Mac. The Preview tab shows the remote page address and uses it in
notes. On remote computers, **Ports** lists saved launches and HTML previews
opened in the conversation. Use **Open in Preview** to revisit a port, or
**Stop** to stop a running launch.

### Keeping Ubuntu awake

The Ubuntu server holds a systemd sleep inhibitor while a Leader turn, agent
or loop is active, and releases it two minutes after the work stops. The
header shows **Awake** while the inhibitor is held. The connected server's
Settings can disable the inhibitor.

If Settings shows **Needs a one-time permission**, copy the command it displays
into a terminal on Ubuntu. The rule applies only to the account running
SymphonAI and only to the action that blocks sleep. SymphonAI retries when work
next starts.

To write the rule manually, replace `SERVER_USER` with the Ubuntu account that
runs SymphonAI. On Ubuntu 24.04 with PolicyKit 121 or newer, run:

```sh
sudo tee /etc/polkit-1/rules.d/50-symphonai-keep-awake.rules >/dev/null <<'SYMPHONAI_KEEP_AWAKE'
polkit.addRule(function(action, subject) {
    if (action.id === "org.freedesktop.login1.inhibit-block-sleep" && subject.user === "SERVER_USER") {
        return polkit.Result.YES;
    }
});
SYMPHONAI_KEEP_AWAKE
```

On Ubuntu 22.04 with PolicyKit 0.105, run:

```sh
sudo tee /etc/polkit-1/localauthority/50-local.d/50-symphonai-keep-awake.pkla >/dev/null <<'SYMPHONAI_KEEP_AWAKE'
[SymphonAI keep awake]
Identity=unix-user:SERVER_USER
Action=org.freedesktop.login1.inhibit-block-sleep
ResultAny=yes
ResultInactive=yes
ResultActive=yes
SYMPHONAI_KEEP_AWAKE
```

To undo the grant, remove the file for your Ubuntu version:

- Ubuntu 24.04: `sudo rm /etc/polkit-1/rules.d/50-symphonai-keep-awake.rules`
- Ubuntu 22.04: `sudo rm /etc/polkit-1/localauthority/50-local.d/50-symphonai-keep-awake.pkla`

### Phone access

In the Mac app, connect to Ubuntu and open **Settings → SymphonAI → Phones**.
Choose **+** to set up the address and route, or open the section menu to
change them or run **Check now**.

- **DuckDNS** uses your DuckDNS name and token. **Cloudflare** uses a domain or
  subdomain in your Cloudflare zone. Give its API token Zone Read and DNS Edit
  for that zone. Use a dedicated name because SymphonAI manages the DNS-only
  A record for that name and its wildcard for previews.
- **Direct** uses a router forward to the same TCP port on Ubuntu. The
  default is 8443. The DNS updater refreshes the public address every five
  minutes.
- **Relay server** uses an SSH reverse tunnel to a server with a fixed public
  IPv4 address. Add the displayed public key to the relay user's
  `~/.ssh/authorized_keys`, set `GatewayPorts clientspecified` in
  `sshd_config`, reload SSH, and open the chosen TCP port in the relay and
  cloud firewalls. **Check relay** trusts the first SSH host key, verifies the
  forwarding, and records the host key for subsequent strict checks. The
  DNS record points at the relay. Ubuntu's Caddy still terminates TLS and
  verifies phone certificates. The relay forwards encrypted traffic, and
  all relayed pairing attempts share one per-address limit.

The Mac QR generator and Android app accept DuckDNS and Cloudflare addresses.
Choose **+**, enter a phone name, then tap **Scan pairing code** in the Android
app or scan the QR with your phone’s camera. Confirm the address on the
phone. The code works from anywhere the address is reachable and
expires after five minutes, five wrong attempts, or one successful pairing.
Use **Cancel pairing** to close it early. While a code is open, Caddy accepts a
connection without a client certificate only for the pairing request. Your
desktop connection stays on its private SSH tunnel.
Ubuntu relays requests for **This Mac** while the Mac app is connected. The
phone shows **This Mac** as offline when that connection ends.

**Remove** revokes the phone's certificate. **Turn off phone access** stops
the proxy, DNS updater, and relay tunnel and keeps your CA and phone list.
Changing the hostname requires pairing again. Switching the route and
keeping the hostname and port preserves existing phone connections.

While phone access is enabled, managed Preview ports get their own names, such
as `5173.home.duckdns.org`. Requests preserve the public Host. For a Vite dev
server, add that exact name to [`server.allowedHosts`](https://vite.dev/config/server-options#server-allowedhosts).
For versions of Next.js that support it, add the exact name to
[`allowedDevOrigins`](https://nextjs.org/docs/app/api-reference/config/next-config-js/allowedDevOrigins)
in `next.config.js`. No Next.js version is pinned by this repository.

### Android app

SymphonAI for Android uses React Native and Expo SDK 58. Scan the pairing QR
in SymphonAI to connect to Home. A native Kotlin module generates the signing
key in Android Keystore, uploads the certificate request, and uses the local
key for mobile API and Preview connections. Settings shows the paired server
and app version and lets you re-pair or remove pairing. An in-place update
signed by the same release key keeps the existing pairing.

Run `pnpm run android:setup` on an Apple Silicon or Intel Mac, or on x86-64
Ubuntu. Setup installs Temurin 17 and Android command-line tools under
`~/.symphonai-app/android-tools/`, plus platform-tools, platform 37.0,
build-tools 37.0.0, NDK 28.2.13676358, and CMake 3.22.1.

Run `pnpm run android:build` to regenerate the native project with Expo prebuild
and build `dist/SymphonAI-<version>.apk` with the local Gradle wrapper. The build
also accepts a compatible JDK and SDK through `JAVA_HOME` and `ANDROID_HOME`.
The release supports Android 10 and later. To build the previous native app, run
`sh apps/android/setup-tools.sh` and then `pnpm run android:build:legacy`.

The first release build creates its signing identity under
`~/.symphonai-app/android-signing/`. Back up `release.p12` and its password file
together. To install, copy the APK to Downloads and open it, or use
`adb install -r dist/SymphonAI-0.2.0.apk` over
[USB or wireless ADB](https://developer.android.com/tools/adb#wireless-android11-command-line).

Open the drawer with **☰** or swipe in from the left. Choose a device and
workspace to start a conversation. Pending decisions appear in **Waiting** and
inside each chat. The first answer from the desktop or phone applies. The
drawer’s **Agents** screen shows running agents across devices. A conversation’s
**⋯** menu opens its own agents and their read-only transcripts.

When a conversation’s device publishes previews, its **⋯** menu includes
**Preview**. The page opens in a native WebView that uses the device certificate
for the paired server and its numeric preview subdomains.

Run `pnpm run mobile:web` and open the localhost address printed by Expo to
browse the same screens with sample data. You can also open that address as a
local web preview from SymphonAI.

## Mac notch island

The Mac desktop shows working Leader conversations in the notch or in a small top-center bar on displays without a notch. Hover to see the list. Click a conversation to open it. **Settings → SymphonAI → Notch island** stops or starts the native helper. The island briefly shows completed loops, decisions waiting for you, and work that needs attention. Waiting decisions keep a badge until answered. Alerts wait while an app is full screen. The **Sounds** switch defaults to off and enables a short sound for waiting and attention alerts. The desktop builds the helper with the installed Xcode toolchain for local development and signs it into the app for installation.
