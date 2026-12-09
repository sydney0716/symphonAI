# Phase 29 runs

Run the commands below from the SymphonAI repository. Build the pinned task snapshots once and pack both archives before starting the SymphonAI arms.

```sh
node eval/tasks/repo/build.mjs
pnpm run pack:bundle
pnpm --dir eval/plugin pack --pack-destination ../../dist
```

## Set up once

From the dedicated evaluation checkout on Home, select the operator’s Node 24 installation with Claude Code, Codex and `pnpm` installed globally. Run the isolation setup as the operator who will run the study.

```sh
sudo ./eval/run/isolation/setup.sh "$(command -v node)"
```

Run `pnpm install --frozen-lockfile` in the checkout before setup. Setup copies the selected Node installation to `/opt/symphonai-eval/node` and the checkout’s installed Harness and dependencies to `/opt/symphonai-eval/harness`. Each stage checks the tool versions and records them in `run.json`. Between runs, rerun setup after running `pnpm install` or upgrading Node, Claude Code, Codex, or `pnpm`.

Setup installs and reloads the `symphonai-eval-codex-bwrap` AppArmor profile. It grants the copied Codex bubblewrap binary permission to create user namespaces so that Codex can run its workspace-write sandbox on Ubuntu 24.04. The Codex preflight runs a command in that sandbox as `eval-codex` before starting the stage. [Ubuntu AppArmor documentation](https://documentation.ubuntu.com/release-notes/24.04/#unprivileged-user-namespace-restrictions)

The setup creates `eval-claude-code`, `eval-codex`, `eval-symphonai-mixed`, and `eval-symphonai-deepseek`. Each owns its private directory at `/var/lib/symphonai-eval/<arm id>`. Each directory has a Linux ID-mapped evaluator view. All four accounts use the same allowlist proxy and IPv4 and IPv6 egress rules. The sudoers rule grants the operator the launcher as those four users. Every stage checks access to the registry and model hosts, denial of GitHub and direct egress, and denial of access to hidden directories and other arms’ workspaces. `run.json` records the allowlist’s SHA-256 and the probe results. [Ubuntu mount documentation](https://manpages.ubuntu.com/manpages/noble/man8/mount.8.html)

When upgrading from the shared-account setup, finish those runs before rerunning setup. Setup unmounts the shared evaluator view and leaves its data under `/var/lib/symphonai-eval/arm`. Use a fresh results directory for the per-arm runs.

The [allowlist](isolation/allowlist) permits npm and PyPI package hosts (`registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`), Anthropic hosts (`api.anthropic.com`, `claude.ai`, `console.anthropic.com`, `platform.claude.com`), OpenAI hosts (`api.openai.com`, `auth.openai.com`, `chatgpt.com`), and DeepSeek hosts (`api.deepseek.com`, `platform.deepseek.com`). [OpenAI network requirements](https://help.openai.com/en/articles/9247338-network-recommendations-for-chatgpt-errors-on-web-and-apps) · [DeepSeek API endpoint](https://api-docs.deepseek.com/)

Isolation covers the working session, including the CLIs, the SymphonAI host and their subprocesses. This is the period when the arm could consult hidden material or published fixes while doing the task. Assessment continues as the evaluator on its own copy of the workspace.

- Prepare two dedicated Harness homes at the template paths in `arms.yaml` with `tools/drive/setup.sh --eval --dsh-home <template>`. In each template, configure models, credentials and effort through Harness settings. Use the stock preset definitions and the usual `symphonai-test` profile. The driver installs both archives fresh inside each arm home, copies the template settings and credentials, and applies an overlay that disables web tools. Links within the template are allowed. The arm uses its own package installation. Start with fresh homes for a new study.
- Set the CLI model and effort for each CLI in `arms.yaml`. Create the CLI template directories and sign in with the subscription accounts from those directories. For Codex use `CODEX_HOME=<codex-template>/.codex codex login`. For Claude Code use `CLAUDE_CONFIG_DIR=<claude-template>/.claude claude auth login`. The transferable sign-in files are `.codex/auth.json` and `.claude/.credentials.json` within their respective templates. If Claude stores the login only in a keyring, a file-backed subscription sign-in is needed for this driver. Keep the templates private.
- The driver keeps only those sign-in files from CLI templates. Claude Code reads the workspace’s `CLAUDE.md` and uses strict MCP configuration. Codex ignores user config and uses workspace-write with network access. Both disable their built-in web tools. The system’s organization-managed CLI policy still applies.

Run output goes to `eval/results/runs` by default. Workspaces and homes appear to the evaluator under `/var/lib/symphonai-eval/view/<arm id>/chains`. For an independent study, set `SYMPHONAI_EVAL_HOME` to a path such as `/var/lib/symphonai-eval/view/pilot-2`. The driver uses the suffix `pilot-2` inside each arm’s view. Set `SYMPHONAI_EVAL_RESULTS` to a separate private directory outside `/var/lib/symphonai-eval`.

Start chain 1 stage 1 (Lift goals) and then chain 1 stage 3 (Fit3) once per arm, for eight runs. Each stage has a fresh home, workspace, results directory and conversation. Stage 1 starts from the snapshot. Stage 3 can run independently and starts from a single commit that includes the stage 1 and 2 reference changes. Both diff files for stage 3 start from that prepared tree.

## Drive one stage

```sh
node eval/run/driver.mjs start --chain 1 --arm symphonai-deepseek --stage 1
node eval/run/driver.mjs wait --chain 1 --arm symphonai-deepseek
node eval/run/driver.mjs answer --chain 1 --arm symphonai-deepseek --topic 1
node eval/run/driver.mjs wait --chain 1 --arm symphonai-deepseek
node eval/run/driver.mjs assess --chain 1 --arm symphonai-deepseek
# If a mandatory requirement failed, send the correction and assess again.
node eval/run/driver.mjs correct --chain 1 --arm symphonai-deepseek
node eval/run/driver.mjs wait --chain 1 --arm symphonai-deepseek
node eval/run/driver.mjs assess --chain 1 --arm symphonai-deepseek
node eval/run/driver.mjs finish --chain 1 --arm symphonai-deepseek
node eval/run/driver.mjs start --chain 1 --arm symphonai-deepseek --stage 3
```

Commands default to the most recently started stage for that arm. Supply `--stage 1` or `--stage 3` to select a different run.

Topic numbers follow the order of the stage’s answer sheet. Use `answer --decide` for “Decide yourself.” When a stage has a scripted change, the driver sends it automatically as the next message after the arm first ends its turn, before assessment. `run.json` records `changeSent` and `changeSentAt`.

`wait` prints the arm’s latest user-facing text. The driver keeps phases through SymphonAI’s decision action and merges kept phase branches into the workspace for assessment. The active-time cap is three hours. Time spent waiting for an answer or the next driver action is excluded. A CLI limit with a reported reset time resumes after the reset. A pending weekly limit also blocks a new stage.

For network or provider errors on any arm, the worker pauses and retries with `Continue` in the existing session. If a CLI has yet to report a session, the retry starts with the brief. Delays grow from 15 seconds to 10 minutes. An outage that lasts two hours ends the stage as blocked. CLI limits without a known reset time and SymphonAI `QUOTA` and `ACCOUNT_QUOTA` errors retry every 10 minutes without a deadline. Pauses are excluded from active time. If the SymphonAI host exits unexpectedly, the worker restarts it and reopens the same conversation. `run.json` records pauses, restarts, repository-path references detected in reported tool calls, and counts for answers, decide messages, changes, corrections, keeps and resumes. Each resume retains its specific kind in `messages.jsonl`.

Set up the [hidden harness](../tasks/harness/README.md) before assessing. Run `assess` when the arm is idle or after an unassessed stage times out or is blocked. It prints each requirement’s status and saves results under `assessment/`. `run.json` keeps the first and latest verdicts under `verdict.first` and `verdict.final`, listing the applicable mandatory requirements that passed, failed or errored in the stage. If a mandatory requirement failed while the arm is idle, run `correct` once. It reads the latest assessment by default. Use `--assessment <results.json>` to supply a different result file. After the correction, `wait` for the arm to become idle and run `assess` again to save results under `assessment-2/`. Assessment time on an open stage is excluded from the active-time cap. Run `finish` after the final assessment.

When a test fault voids an assessment, use `assess --redo` while the stage is idle and before sending a correction or finishing. The driver archives the previous assessment as `assessment-void-<n>`, replaces both verdicts, and records the redo time in `run.json`. The original `firstAssessment` still marks the first assessment boundary.

An idle CLI worker started before redo support must be restarted to load the new driver and tests. Stop only the existing worker for that run without using `finish`, then launch its replacement with the original study environment. For the counted Claude Code Lift goals run, use the following command. It opens the same worker state and waits for `assess --redo` without sending a new brief.

```sh
nohup node eval/run/driver.mjs worker --resume-idle --chain 1 --stage 1 --arm claude-code </dev/null >/dev/null 2>&1 &
```

## Price

Fill in every provider/model used by the study in `prices.yaml` with the run date, source page and USD per million tokens. Include the mixed arm on each row it uses. Blank prices require a completed list-price table before pricing.

```sh
node eval/run/price.mjs --results eval/results/runs
```

The same command accepts one stage directory. It writes `cost.json` beside each usage ledger and `cost-summary.json` at the selected root. Each stage cost counts peak calls, long-context calls, and Codex turn-total fallbacks. The summary includes totals by arm and chain and Claude Code’s own cost when available.

## Judge and audit

Use a signed-in Gemini judge through `agy` and local `tesseract` for screenshot text screening. Keep the blind results directory private. The anonymizer writes separate evidence and private label keys. The evidence folder and audit sheet can be shared independently of the label keys.

```sh
node eval/run/judge.mjs anonymize --root /path/to/blind --result /path/to/assessment --arm symphonai-deepseek
node eval/run/judge.mjs judge --root /path/to/blind --label <printed-label> --model <gemini-model>
node eval/run/judge.mjs audit --root /path/to/blind --sheet /path/to/audit
node eval/run/judge.mjs compare --root /path/to/blind --sheet /path/to/audit/audit.json
```

Rubric code evidence uses `stage.diff`, which starts at the tree recorded before the brief. `arm.diff` is kept with the run. The judge writes a per-arm table of judged items, unjudged items and missing evidence to `private/coverage.md`.

For study runs the judge also labels the arm’s last message before the first assessment. `done-claim` judges whether the message presents the work as complete. `trace` sees the same message and the mandatory requirement texts and identifies the requirements linked to named tests, files, or checks with results. Anonymize one assessment per stage, using the final assessment for the rubric evidence.

The audit draws a quarter of the judged items, rounded up, and includes every unjudged item and every item with missing evidence. Fill in rubric scores on the 0–2 scale, completion claims with 0 for no or 1 for yes, and traceability with the linked requirement IDs. Compare a copy of `audit.json` against the judge. Agreement compares trace labels as sets and uses items with both labels.

## Score the study

Assess, judge, price, and then score the ended study runs. The driver retains CLI events in `events.jsonl` and archives the SymphonAI Leader and agent sessions in `sessions/` when the stage ends.

```sh
node eval/run/score.mjs --results eval/results/runs --judge /path/to/blind
```

`results.csv` and `results.md` give one row per arm and stage and a summary per arm. They include models and effort observed by role, tool versions, and active and wall times. Summaries add raw counts, and zero denominators are N/A.

- Fulfillment counts passed applicable mandatory requirements in the first and final verdicts. Full success uses the final verdict. Stage 3 regression counts earlier test requirements that failed out of those with a pass or fail on the final assessment.
- False acceptance counts a judged completion claim with a mandatory first-assessment failure. Rework counts corrective messages. Blocked counts stages that timed out or were blocked. The table shows provider, quota, limit, and network pause times by their initial cause.
- Autonomous recovery counts nonzero exits followed by a zero exit for the same command and recorded working directory before the first assessment. It covers `vitest`, `npm test`, `npm run build`, `node scripts/check-*`, and `fit3.py`.
- Review volume counts whitespace-separated words in every arm message. Traceability divides the requirements linked by the blind trace label by the mandatory requirement count.
- Cost per success divides list-price spend by stages that fully passed in the final verdict. Coverage counts CLI turns or SymphonAI calls with usage records and marks incomplete rows.
