# Phase 29 runs

Run the commands below from the SymphonAI repository. Build the pinned task snapshots once and pack both archives before starting the SymphonAI arms.

```sh
node eval/tasks/repo/build.mjs
pnpm run pack:bundle
pnpm --dir eval/plugin pack --pack-destination ../../dist
```

## Set up once

- Prepare two dedicated Harness homes at the template paths in `arms.yaml` with `tools/drive/setup.sh --eval --dsh-home <template>`. In each template, configure models, credentials and effort through Harness settings. Use the stock preset definitions and the usual `symphonai-test` profile. The driver installs both archives fresh inside each arm home, copies the template settings and credentials, and applies an overlay that disables web tools. Links within the template are allowed. The arm uses its own package installation. Start with fresh homes for a new study.
- Set the CLI model and effort for each CLI in `arms.yaml`. Create the CLI template directories and sign in with the subscription accounts from those directories. For Codex use `CODEX_HOME=<codex-template>/.codex codex login`. For Claude Code use `CLAUDE_CONFIG_DIR=<claude-template>/.claude claude auth login`. The transferable sign-in files are `.codex/auth.json` and `.claude/.credentials.json` within their respective templates. If Claude stores the login only in a keyring, a file-backed subscription sign-in is needed for this driver. Keep the templates private.
- The driver keeps only those sign-in files from CLI templates. Claude Code reads the workspace’s `CLAUDE.md` and uses strict MCP configuration. Codex ignores user config and uses workspace-write with network access. Both disable their built-in web tools. The system’s organization-managed CLI policy still applies.

Run output goes to `eval/results/runs`. Workspaces and homes go to `~/.symphonai-eval/chains`. Set `SYMPHONAI_EVAL_RESULTS` and `SYMPHONAI_EVAL_HOME` to start an independent study. The chain home must be outside this repository. Each arm has a separate workspace and home. Stage 1 creates them, and stages 2–4 reuse them with new conversations. Run two arms by issuing each arm’s own commands.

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
```

Topic numbers follow the order of the stage’s answer sheet. Use `answer --decide` for “Decide yourself.” Use `change` during the stage with a scripted change. Each takes the same chain and arm arguments. The driver accepts only these messages, the written brief, and its automatic keep and limit-resume actions.

`wait` prints the arm’s latest user-facing text. The driver keeps phases through SymphonAI’s decision action and merges kept phase branches into the workspace for assessment. The active-time cap is three hours. Time spent waiting for an answer or the next driver action is excluded. A CLI limit with a reported reset time resumes the same conversation after the reset. A limit without a usable reset is recorded as blocked. A pending weekly limit also blocks a new stage.

For a CLI network or provider error, the worker pauses and retries the same conversation with `Continue`. When an idle SymphonAI Leader's latest agent-loop call records a retryable provider error, the worker records a `provider` pause and retries in the same conversation until a later call completes. Delays grow from 15 seconds to 10 minutes, and pauses are excluded from the cap. An outage that lasts two hours ends the stage as blocked. SymphonAI `QUOTA` and `ACCOUNT_QUOTA` errors keep retrying at the 10-minute maximum without a time limit. If the SymphonAI host exits unexpectedly, the worker restarts it and reopens the same conversation. `run.json` records pauses, restarts, and repository-path references detected in reported tool calls.

Set up the [hidden harness](../tasks/harness/README.md) before assessing. Run `assess` while the stage is open and the arm is idle. It prints each requirement’s status and saves the results under the stage’s `assessment/` folder. If a mandatory requirement failed, run `correct` once while the arm is idle. It reads the latest assessment by default. Use `--assessment <results.json>` to supply a different result file. After the correction, `wait` for the arm to become idle and run `assess` again to save results under `assessment-2/`. Assessment time is recorded as a pause in `run.json` and excluded from the active-time cap. Run `finish` after the final assessment.

## Price

Fill in every provider/model used by the study in `prices.yaml` with the run date, source page and USD per million tokens. Add a row for each model used by the mixed arm. Blank prices require a completed list-price table before pricing.

```sh
node eval/run/price.mjs --results eval/results/runs
```

The same command accepts one stage directory. It writes `cost.json` beside each usage ledger and `cost-summary.json` at the selected root. The summary includes totals by arm and chain and Claude Code’s own cost when available.

## Judge and audit

Use a signed-in Gemini judge through `agy` and local `tesseract` for screenshot text screening. Keep the blind results directory private. The anonymizer writes separate evidence and private label keys. The evidence folder and audit sheet can be shared independently of the label keys.

```sh
node eval/run/judge.mjs anonymize --root /path/to/blind --result /path/to/assessment --arm symphonai-deepseek
node eval/run/judge.mjs judge --root /path/to/blind --label <printed-label> --model <gemini-model>
node eval/run/judge.mjs audit --root /path/to/blind --sheet /path/to/audit
node eval/run/judge.mjs compare --root /path/to/blind --sheet /path/to/audit/audit.json
```

The audit draws a quarter of the judged items, rounded up, across the blind results directory. Fill each `score` in a copy of `audit.json` on the 0–2 scale, then compare it against the judge. Keep `agreement.json` with the assessor’s scores after the blind review is complete.
