# SymphonAI on DeepSeek Harness

Specs 01a–01bF3: a Leader that reads and delegates through one `agent` tool, with independent implementers that cannot start agents. Harness remains an external dependency. All DSH packages target exactly `0.2.2-rc.1`. Spec 02a adds a live Agents panel to the right sidebar; 02bF4 routes every piece of work through a spec and a terminal report; 02bF6 adds follow-up spec ids, a composer status strip and a quiet Leader display; 03a runs up to three one-off checks through the implementer’s shell and derives the report outcome from real results.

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

Open the printed Web URL. Configure your model through Harness's normal UI, then create a **new** conversation. `Leader` should be selected; `Implementer`, `Explorer`, `Reviewer`, and `Planner` should also appear in the preset list. On a previously customized profile, a saved user default (`selectedDefault`) or later profile patches can override the bundle default; select Leader as the default in the preset UI. Existing conversations keep their previous composition.

The Leader retains reading, search, shell, and agent controls. Its filesystem plugin has `write`, `edit`, and `applyPatch` disabled; it does not mount `str_replace_editor`. Its only agent-starting tool is `agent`, backed by the stock spawn provider and selecting the `implementer`, `explorer`, `reviewer`, or `planner` preset by role. None of these presets mounts fork or workflow tools. Implementers keep their file tools and normal shell permissions. They report through `submit_report` and do not expose `list_agents`, `send_message`, or `interrupt_agent`.

The Leader persona directs it to delegate file changes immediately, describe tasks in words rather than write finished code, reuse agents for follow-up work, and check their results. Implementers work within the assigned spec and call `submit_report` to deliver their report and end the turn; they report blockers through `submit_report` and cannot message the Leader mid-task. Neither preset exposes `plugin_manager` or plugin-market tools. The person manages plugins through the Plugins page.

Each Leader conversation uses the live Implementer limit in the Agents panel settings (1–3, default 3). Existing conversations remain when the limit is lowered, while admissions respect the new active limit. The Leader plugin makes the only routing decision. `follows` pins follow-ups to their original owner; otherwise `agent` with `agent_id` sends a new spec to that idle agent; a busy target is refused and an unknown target lists the team. With `follows: new` and no agent id, the longest-idle agent is reused, or a new one starts if capacity remains. When all slots are busy or starting, the Leader waits and calls `agent` later. There is no queue or second-attempt exception. Claims bridge delivery until an agent becomes running, and distinct pending new identities count only once alongside the catalog. Delivery failures release claims. Idle ordering uses live status transitions and, after restart, the latest turn-end time from public read-only session history. A failed catalog/history read refuses routing rather than risking an extra agent.

Every Leader, Explorer, Reviewer or Planner bash or pwsh execution receives a transient **read-only** policy, including when the session's permissions picker says Full access. Wider `sandbox_permissions` requests are refused because Leaders delegate changes and Explorers, Reviewers and Planners change nothing. The plugin checks the confinement provider's result before a command spawns and refuses anything other than full enforcement; an unavailable backend also fails closed. On Windows the published ACL runner reports partial enforcement, so Leader, Explorer, Reviewer and Planner shell commands are refused. Linux needs a backend reporting full enforcement; macOS uses Seatbelt.

The plugin identifies the calling shell policy's session through the live agent registry and checks `composedPreset` for that agent. It never changes a saved permission choice or appends a sandbox-mode event. An implementer therefore inherits the person's normal saved policy, rather than the Leader's forced per-call read-only policy. If the person explicitly selected read-only for the parent session, stock inheritance still gives the child that saved restriction; this bundle does not grant extra permissions to children.

For isolated Web review, set a temporary home **before** the install and launch commands:

```sh
export DSH_HOME="$(mktemp -d /tmp/symphonai-review.XXXXXX)"
```

## Agents panel

The header's **Agents** action opens a right-sidebar tab and shows the running-agent count when nonzero. The same tab is available on the sidebar guide page. It lists the Leader and its continuable agents, with labels and live Running/Idle status; an empty team says “No agents yet.” Clicking an agent expands its work history; Open conversation opens its existing conversation, including its normal composer. The stock breadcrumb still returns to the Leader. When viewing an agent, the panel uses its parent Leader's catalog and marks the selected agent. Session-specific sidebar layouts and live projections remain owned by Harness.

The panel inherits the app's theme colors, wraps labels in narrow panes, and supports keyboard focus. Desktop theme, narrow-window, messaging, and restart behavior still need reviewer verification. Existing stock transcript and breadcrumb copy can still say “subagent”; the new panel and action say “agent.” The [02a report](specs/report/02/02a-report.md) lists the remaining wording and its owners.

`plugins/board` has its own TypeScript project alongside the unchanged Leader project. `pnpm run typecheck` checks both. `pnpm run pack:bundle` compiles both and uses esbuild to emit the board's browser factory, matching the published `window.__ModuleLoader__.load` protocol. React and the published Harness platform modules stay external and resolve from the app's module table. The build rejects dependency inlining and unsupported runtime imports.

The archive exports its board host marker at `@symphonai/bundle` and declares `dsh.client` plus `./client` on that package. A package-root Loader row makes it discoverable: the published scanner ignores package subpaths, including the existing Leader policy row. The browser artifact and its declarations are copied into the archive; no workspace link is installed. The stock `ui-subagent` plugin stays enabled for conversation navigation and breadcrumbs.

Disabling the bundle removes the panel and its header override; Harness's original header cell resumes. Restart after reinstalling an updated archive, and use the Plugins page to disable it.

## Role settings

At the bottom of the Agents panel, Settings provides a model picker and a limit for Implementer, Explorer, Reviewer, and Planner. Models come from the person's configured provider catalogs (Settings → Models); “Same as Leader” is the default. Save settings writes the board plugin's own `symphonai-board` config form through the active profile's Cordis patch. The volatile `roles` field stores each role's `model` (empty string or `{provider, model}`) and integer `limit` (1–3). Defaults are 3 Implementers and 1 of each other role. All four roles use their own model and live limit.

Changes apply live. Admission reads the current role limit and includes pending batched reservations. Lowering a limit retains existing conversations and restricts new work to that many busy or starting agents. New children receive the configured route through `request.agentOptions` after the public LLM resolver validates it; changing routes uses that model's reasoning defaults. A removed or unlisted model falls back to the Leader's current route, and settings identifies the missing choice. The model directory refreshes while settings is open. Existing agents keep their model when reused. The panel and status strip show the model name saved when each new agent starts; old records without model metadata keep their original display.

## Explorer questions

Use `agent` with `role: explorer`, `question`, optional `context`, and `follows: new` (or the earlier question's id). Implementer is the default role and still requires its complete spec fields at execution. Explorer calls do not use those fields or run checks. Questions receive independent sequential ids `Q1`, `Q2`, and so on; even a follow-up gets the next Q id while recording which question it follows. `follows: Q2` pins it to Q2's Explorer, subject to that role's busy rules. New questions otherwise reuse the longest-idle Explorer. Explorers never occupy an Implementer slot, including in batched calls. Cross-role follow-ups and cross-role explicit targets are refused.

The Explorer preset exposes file reads, glob/grep search, the platform shell, and `submit_answer`. It has no file mutation, agent-starting or messaging tools. The plugin enforces the same transient read-only shell policy as for the Leader, even under a saved Full access choice, and refuses escalation or incomplete confinement. The exact Explorer persona asks for evidence and path:line references. The Leader persona asks it to consult an Explorer before writing a spec when understanding the code requires more than a quick look.

`submit_answer` accepts required `answer` and optional `references` (each a single `path:line`). It saves to the parent's existing private work-history file before delivering through the subagent service, then ends the turn. Failed delivery preserves the answer and returns a visible delivery failure while concluding. Invalid input or failed saving permits correction. A once-per-turn stopping reminder asks for a missing answer; tools are refused after a terminal answer until a new turn. The Agents panel displays questions, answers, references and notes; panel and status strip distinguish `Explorer 1` from `Implementer 1` and include their saved model names. Old histories without a role remain Implementer histories.

## Reviews

Use `agent` with `role: reviewer`, `spec_ids` (ids of specs with saved reports), optional `context`, and `follows: new` to request a review. Reviewers use their own model and limit, and are named `Reviewer 1` independently of other roles. Each review receives the next `R` id. They receive per-spec id/goal/outcome/file summaries and read complete specs/reports with read_spec/read_report, plus files, git diff and git status. Whole diffs are not pasted into the initial message. Their preset has the same file/shell restrictions as Explorer; it exposes `submit_review` instead of `submit_answer`.

Automatic review groups work by the latest genuine person message (`user/message` with source `user`), recorded as a batch id on each entry. Agent messages and plugin review notifications do not start a new batch. Sessions with no person message use a stable initial batch id. Readiness is reconsidered after work-history changes, child status changes and delegation completion. The host coordinator waits for every child to stop running, every agent's latest saved entry to have a report/answer/review or a terminal/error state, and agent-tool dispatches to finish. Concurrent completion events are coalesced and serialized per Leader; the normal agent tool's reservation and role-limit rules still apply to automatic starts. Saved review entries and their covered spec ids prevent another trigger for the same round, including after reload.

A round qualifies when at least two previously unreviewed spec reports list a non-documentation changed file. Documentation is recognised **only** by case-insensitive final extensions `.md`, `.txt`, `.rst`. An extensionless README, a file inside a `docs` directory, or any other extension counts as code. Single-spec and documentation-only rounds do not start a review automatically. After must-fix findings, completing a follow-up to a reviewed spec triggers the next review even for one fix; it includes the earlier reviewed specs alongside the fixes.

`submit_review` accepts `findings`, each `{spec_id, severity: must_fix | suggestion, finding, evidence}`. Evidence must be one line; use `path:line` for a specific location, otherwise any one-line observation is accepted, and each id must belong to the review. An empty list means no findings. Findings are saved and delivered must-fix first, then the turn ends. The panel displays the review's round, findings, evidence and any cap notice; the strip marks unresolved must-fix findings as failed. Invalid input permits correction. Failed delivery preserves the saved review and concludes with a visible delivery error.

The Leader persona directs must-fix findings into follow-up specs routed by `follows` to the original Implementer, and suggestions into its final summary. At most **two reviews start per batch**, including explicit requests and failed start attempts recorded in history. The second review's remaining must-fix findings carry a cap notice telling the Leader to stop and hand them to the person. The plugin refuses a third request for that batch and never starts a third automatic review. A new person message creates a fresh batch/cap. Automatic review notifications have their own plugin source and participate in the same quiet background-turn display rules as agent messages; the final summary remains visible.

## Plans and approval

For a goal requiring several specs or parallel work, the Leader uses `agent` with `role: planner`, `goal`, optional `context`, and `follows: new` (or a previous P id for revision). A Planner reads code with the same enforced read-only tools as Explorer and returns through Planner-only `submit_plan`. Small one-spec work remains with the Leader. Planners have independent numbering, reuse, model and limit settings.

`submit_plan` takes `summary` and `drafts`. Each draft has the full Implementer spec fields (`description`, `goal`, `edit`, numbered `acceptance_criteria`, checks or a `no_checks` reason, plus optional context/contract/do_not_touch/cwd/agent_id) and optional `after` draft numbers. Invalid scopes/checks, unknown/self dependencies, duplicates and dependency cycles are refused. The saved plan receives the next `P` id; its drafts are displayed as `P1.1`, `P1.2`, etc. Saving a plan starts no Implementers and allocates no S ids. The plan is delivered to the Leader and ends the Planner turn.

The Leader calls `request_approval` with `plan_id`. The plugin calls the public user-questions service itself, using the `plan-review` intent, the bounded outline (goals, files and dependencies), and **Approve**, **Revise**, **Cancel** options. Only an exact Approve selection from that question approves the immutable plan. Tool arguments, ordinary chat text, or a separate question cannot approve it. Missing, aborted or malformed answers grant no approval. Concurrent requests share the pending question; saved decisions are reused and protected against late overwrites.

Revise collects a free-text note through the same service, saves it, and returns instructions to start a new Planner turn with `follows: P1` and the note. Free text entered on the first question is also treated as a revision note, never approval. The old plan stays closed to dispatch; a revised submission receives a new P id and needs its own approval. If revision-note collection is aborted, the old plan remains unapproved with revision requested. Cancel closes the plan. There are no approval buttons in the Agents panel.

Send an approved draft with `agent({draft: 'P1.2', follows: 'new'})`, leaving spec fields unset. The approved content cannot be overridden. An optional target must respect the draft's agent_id when supplied. Dispatch uses normal Implementer admission/reservations and atomically assigns the next S id, records the draft's `sent_as` link, and saves the spec before delivery. A draft can be sent once; continue a sent spec using follows, including after delivery failure. Independent ready drafts can be sent in a batch.

A dependency must have been sent and have a successful completed report, without an error or non-completed stop reason. A failed predecessor remains blocked until a follow-up in its S family succeeds. If that predecessor is still the owner's current running work, dispatch waits for it to finish; unrelated later work does not invalidate its completion. Unsent, failed or unfinished dependencies refuse dispatch. The panel displays plan goals/drafts/dependencies, approval or revision/cancellation state, revision notes and sent S ids; the strip identifies the Planner and its saved model. Plans/unsent drafts are not executable work for automatic-review qualification.

## Lean agent messages

Work going down is sent in full; results returning to the Leader use ids and lean summaries. Full saved text remains available in the private work store. All five roles have `read_spec` and `read_report` for S/Q/R/P ids, including a plan draft such as P1.2. Leader, Reviewer and Planner can read all work in their Leader's store. Implementer and Explorer can read only ids belonging to their conversation; a sent draft is readable by its receiving Implementer, while the whole plan and other drafts remain restricted. Store-entry UUID reads remain supported for briefs saved before 04fF; new planning requests include their full goal/context and do not need UUID briefs. These tools read only the store, never paths supplied by the caller.

Standalone specs carry the person's latest batch-starting text (first 500 characters), quoted exactly under Request, then the S id and full goal, scope, context, contract, numbered criteria and checks. The Leader cannot supply that quote. Text blocks are concatenated in original order without trimming; non-text attachments are not converted into invented wording. Follow-ups retain the 04a parent/id header, include the request only for a newer person batch, and carry only their supplied fields. Omitted edit/do_not_touch/context default to the parent; inherited context/restrictions are resolved by reference rather than copied into each saved follow-up. Each follow-up must provide its own goal, criteria and checks-or-reason. The panel shows its own fields and a parent link; full effective text is available through read_spec.

Explorer questions include their full text/context and follow-up header. Planner requests include the full goal/context; a follow-up begins “Follow-up to P1. Revise the plan in a new submission.” Sent drafts carry the complete spec plus their once-per-agent shared section. Downward work messages do not require a preliminary read_spec call. Reading a sent draft's S spec includes its shared section at most once.

Plans accept `shared` for layout/interfaces needed by every draft. It is stored once; verbatim copies in draft context/contract are refused. Each receiving agent gets it once under Shared (P1); later drafts for that agent say “Shared section P1 as before.” Receipt is recorded after successful delivery. Drafts and full plans remain available through read_spec. The Leader and approval question receive the same outline, at most 1,000 characters: one-line summary, shared first line and draft goal/file/dependency lines, ending “Full drafts are in the Agents panel.” Large fields/large draft lists are abbreviated with an omitted-draft notice to retain the bound; the panel and read tools keep every draft.

Reports delivered to the Leader contain id/outcome, one-line summary, changed files and failed criteria/checks only, with at most the last 500 characters of a failed check's output. Answers carry their id/first line and read_report reference. Reviews carry id/round, must-fix findings in full and a count/reference for suggestions. Reviewer requests contain per-spec id, goal first line, outcome and files, never pasted full specs/reports. Running-agent notes are stored on the entry and delivered in full, retaining the stock send_message result shape. Full reports, answer references, findings and notes remain fetchable.

Live input limits are goal 800 characters; each criterion/check 300; context/contract 2,000 each; shared 3,000; report summary 600; answer 4,000. A refusal names the offending field and limit. Draft fields receive the same limits. Old saved data retains its prior bounds and still reads without migration/quarantine. The personas require checks that fail on incorrect behavior, not syntax-only or permissive exit-code checks; the plugin does not claim to prove arbitrary shell checks' semantic quality.

The panel labels each successful delivery's estimate “≈ tokens” (characters divided by four, rounded up), and shows a conversation total from measured delivery characters. Older/unmeasured or undelivered entries are labelled rather than counted as measured zero. These estimates cover outgoing work messages and successful read_spec/read_report results, not actual model token usage or provider billing. Read results are recorded as kind read on the source entry and counted in the total; a measurement write failure never fails the read. Read tools create no custom conversation-log events. The work store persists lengths and shared receipts, not duplicate message bodies.

## Specs and reports

For a new Implementer spec, the Leader's `agent` tool requires `description`, `follows`, `goal`, `edit` (allowed files/folders), and a non-empty string list `acceptance_criteria`. Follow-ups can omit description/edit/do_not_touch/context; their parent supplies those defaults, while goal/criteria/checks describe this follow-up only. Optional fields are `do_not_touch`, `context`, `contract`, `checks` (one to three one-off commands) or `no_checks` (a one-line reason for work that cannot be run), `cwd` and `agent_id`. Scope is rendered as “Edit only” and optional “Do not touch”. Criteria and checks are numbered from 1. The tool no longer accepts scope/validation as its spec fields. Empty optional sections are omitted, with no closing reminder line. Empty and placeholder edit scopes are refused. Every new spec requires checks or a no_checks reason, exclusively. Standalone messages quote the request before their spec id; follow-ups begin with their parent/id header. Implementers have no send_message tool; submit_report still uses the subagent service to deliver reports. A spec is saved before delivery; failure refuses delivery. cwd applies to new agents. New agents use the model chosen in the Agents panel settings.

Implementers submit `summary`, `changed_files`, and `criteria`: exactly one `{number, met, evidence}` result per criterion. Evidence must be one line; `risks_and_notes` is optional. Missing, duplicate or out-of-range criterion numbers are refused with the expected numbers. The report tool no longer accepts agent check claims. After criteria validation, the system runs the spec's checks sequentially through the real shell service with the implementer's current directory, managed environment and standing sandbox policy, without escalation. Each check gets at most 120 seconds and the set six minutes. Failure or timeout does not skip later checks; cancellation stops the remaining work. Commands are not written into a suite or into the project by the plugin.

The plugin derives **failed** if any criterion is not met or any system check fails, times out or cannot complete, otherwise **completed**. A pass requires exit 0 without timeout/abort. Each record keeps its command, exit/timeout, and the final 4,000 characters of combined output. Both the Leader's report and the implementer's tool result include the results. Check state is saved before execution and updated after each command: repeated reports or restarts reuse records, never rerun them. An interrupted/unrecorded result remains failed; use a new follow-up spec for another attempt. Follow-ups inherit no earlier checks. Old reported check claims remain records; they do not trigger automatic execution. Old pending specs above three checks require a bounded follow-up rather than running a large inherited set.

The panel shows system checks with their command/result and output in collapsed details marked “Run by the system”; specs and no-check reports show the saved `no_checks` reason, falling back to “No checks” for older entries without a reason. Old check claims are labelled “Agent-claimed”. The full report remains available through read_report and in the panel; the delivered summary carries failures only. Reports still save before delivery to the Leader and end the turn with concludeTurn. Failed delivery leaves the report saved and returns a delivery failure while concluding; failed validation/save permits correction. The existing once-per-turn report nudge remains. Older version-1 specs/reports keep their text fields and saved outcome (missing old outcomes default to completed); no migration or quarantine is triggered. For an ongoing old text spec, a new numbered report treats its criterion text as one item. Old free-form validation text is retained for display, not treated as an executable command.

All work goes through `agent`. New work sets `follows: new` and gets `S1`, `S2` and so on, even when it reuses an agent. Follow-up work uses `follows: S2` and goes back to the agent that did S2; ids become `S2F1`, `S2F2`, including when following a follow-up. A busy owner is refused with a wait instruction and is never replaced by another idle agent. Missing `follows` is refused. Invalid values list `new` and the saved spec ids; `follows` and `agent_id` must agree if both are supplied. Assignment is part of the atomic saved-entry transaction. Failed delivery attempts retain their ids; older entries without ids remain readable and show none. The tool result names the spec id and implementer; the panel shows it beside the description. Standalone prompts name the new spec; follow-ups begin with their parent/id header and carry only supplied changes. The persona explains that `submit_report` ends the turn; the spec itself has no closing reminder. Leader `send_message` is only a quick reply to a running agent; it becomes a note under the latest spec and does not need a separate report. Sending to an idle agent is refused with instructions to use `agent` and `agent_id`. Implementers have neither send_message nor ask_user_question; the Leader retains those tools. Earlier saved `follow_up` entries still load and display.

Click an agent row to expand its specs, follow-ups and reports. **Open conversation** remains available inside the expansion. The panel polls the authenticated read-only `/symphonai/work` route every two seconds. Waiting status comes only from Harness's live agent status. Initial activations supply final text through `startActivation().result`; without a structured report this appears as **Unformatted report**. Specs sent to existing agents, including after restart, have no result promise: `submit_report` is their only report source; when idle without one, the panel says **No report was submitted.**

New agents are named **Implementer 1**, **Implementer 2** and **Implementer 3** in start order. Numbers are saved separately from the current job and stay fixed on reuse and restart. The panel shows the name beside the latest spec description. For older conversations it numbers by the saved agent order; old Harness catalog labels and existing breadcrumb/list-agent/conversation title labels are not rewritten.

In Leader conversations with agents, a single status strip sits immediately above the composer card, centred and sized with Harness's queue-dock/composer width, clearance and inset variables in the public `conversation.input.dock` slot. Each item shows an icon and the implementer's name: a shared loading icon while running, `✓` for completed, `✗` for failed/delivery error/abnormal stop, or `!` for no report. It stays separate from the card, keeps one line and scrolls horizontally on overflow. It uses the latest spec and live running status. Status is in the accessible label; clicking opens that agent. The former per-spec chat rows are removed, and stock agent tool rows are hidden only in Leader. The panel keeps its history and reports.

Quiet mode hides entire agent-message/completion-started Leader turns, including tools, work-details groups and tails. Person-input turns and question turns remain visible. With no running agents, the last agent-started turn before the next person input (or the latest one in the loaded history) remains visible as the final summary. This is recomputed from the transcript and live state after restart. While agents are running, all non-question agent-started turns are hidden. **Show activity** reveals intermediate turns and notices; **Hide activity** restores quiet mode. This choice is per conversation, in memory only, and defaults off. Agent tool rows stay hidden in either mode.

Question cards, answered-question bubbles and text with question punctuation or request/decision wording are protected. Plain-text detection is deliberately conservative and lexical; unusual phrasing/languages still need reviewer checks. Composer question controls are outside the turn-hiding CSS. In our implementers, Leader messages keep the existing normal user-message display with only the exact runtime prefix removed from a cloned display value. Roles use the preset projection and direct lineage; Standard stays stock. No message or log record is removed, and the model receives every message. The Leader persona requires quiet background handling, one final summary with ids/outcomes, and no new code even as examples or sketches. Disabling the bundle restores stock display.

Files live at `$DSH_HOME/symphonai/work/<leader-session-id>.json`, using Harness's home resolver. Writes are serialized per conversation, flushed privately and atomically renamed. Damaged files are preserved with a `.damaged-<id>.json` suffix; if preservation fails, operations fail instead of overwriting. A warning remains visible until a new entry is saved. Saved legacy text sections retain a 20,000-character ceiling; new fields use the smaller limits above. Storage also limits each agent to 256 entries, each entry to 256 notes, each conversation to 256 agents and 16 MiB; changed-file lists allow 256 paths of up to 4,096 characters. Criterion lists allow at most 256 items; new check lists allow at most 3. Each list is bounded to 20,000 total characters. Report evidence allows 2,000 characters per one-line result. Initial fallback text is truncated at 20,000 characters. Old task files remain untouched.

Implementers use their immutable parent session metadata. Forks start a new history; deleting a conversation leaves its file on disk. Disabling the bundle removes its tools, route and panel, preserving files for re-enabling. There are no custom conversation-log records. See the [03a report](specs/report/03/03a-report.md) for validation and remaining app checks.

## Install Desktop

Install a Desktop release whose Harness runtime is **0.2.2-rc.1**. Launch it once to initialize its profile, then fully quit it. Desktop must be managed with **its bundled CLI**, rather than the repository's npm-installed CLI.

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

The [01b report](specs/report/01/01b-report.md) records the shell demonstration and its limits; the [01bF report](specs/report/01/01bF-report.md) records persona, configuration, lockfile, and packaging checks. It does not claim that the real-model or app UI checks have been run. Stock shell denial text may still suggest an escalation retry; the bundle guard refuses that retry for a Leader, Explorer, Reviewer or Planner.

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

Disabling/removing the bundle removes its two presets, default override, and guard. Use new conversations for the stock-behavior check: live agents may retain retired preset revisions until disposed. No Harness source or shipped bundle is modified. Leader shell writes are confined under spec 01b; saved permission choices remain unchanged when the bundle is removed.
