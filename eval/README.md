# Evaluation

The evaluation plugin records model usage for the benchmark, including calls made outside the agent loop. It is installed separately in the driver’s test profile.

From the repository root, use an isolated Harness home and a project directory for the run.

```sh
pnpm run pack:bundle
pnpm --dir eval/plugin pack --pack-destination ../../dist
mkdir -p eval/results
tools/drive/setup.sh --eval --dsh-home /path/to/test-home
tools/drive/drive.mjs serve --cwd /path/to/project --dsh-home /path/to/test-home \
  --usage-ledger eval/results/run.jsonl
```

Send prompts and commands with [the flow driver](../tools/drive/README.md). The ledger appends one JSON line per call, including failure and cancellation. Use a new filename for a separate run. Usage fields follow Harness’s token accounting, with uncached input in `inputTokens` and cache reads and writes counted separately. Unreported token kinds are omitted.

Run output belongs in `eval/results/`, which Git ignores.

Build the starting repositories for both task chains with `node eval/tasks/repo/build.mjs`. The [snapshot guide](tasks/repo/README.md) lists the pinned inputs and build limitations.

Generate the [seed scenarios](tasks/seed/README.md) with `node eval/tasks/seed/generate.mjs`. Run the [hidden evaluation harness](tasks/harness/README.md) against an arm's repository after each stage.

## Run the study on an Ubuntu server

Use a separate checkout, run directory, and arm homes on Ubuntu 24.04 x86_64. Install Node 24.9 or later, pnpm 10.28.2, Git, Python 3, and the pinned Linux Harness CLI from `bundle/package.json`. Install `clang`, `lld`, `gcc-arm-none-eabi`, and `binutils-arm-none-eabi` for the Fit3 checks. Install the harness dependencies and Playwright’s Chromium with `npm ci --prefix eval/tasks/harness` and `(cd eval/tasks/harness && npx playwright install --with-deps chromium)`. Install `claude` and `codex` for the CLI arms, and `agy` and `tesseract` for blind judging.

Keep these exports in a dedicated environment file on the server, such as `~/.config/symphonai-eval/server.env`. Use absolute paths to the binaries installed there.

```sh
export SYMPHONAI_DRIVE_CLI=/path/to/pinned/dsh
export SYMPHONAI_EVAL_HOME="$HOME/symphonai-eval/arms"
export SYMPHONAI_EVAL_RESULTS="$HOME/symphonai-eval/results"
export FIT3_WASM_CLANG=/usr/bin/clang
export ARM_GNU_BIN=/usr/bin
```

Prepare templates and build archives as described in the [run guide](run/README.md). From the Mac use plain SSH with the same environment for each command.

```sh
ssh -T server '. ~/.config/symphonai-eval/server.env && cd ~/src/symphonai-harness && node eval/run/driver.mjs start --chain 1 --arm symphonai-deepseek --stage 1'
ssh -T server '. ~/.config/symphonai-eval/server.env && cd ~/src/symphonai-harness && node eval/run/driver.mjs wait --chain 1 --arm symphonai-deepseek'
```

Reissue `wait` after reconnecting. The detached worker continues on the server, and messages, metadata and usage remain in `$SYMPHONAI_EVAL_RESULTS/chain-1/symphonai-deepseek/stage-1/`. Use the same pattern for `answer`, `assess`, `correct`, and `finish`. The driver sends the Fit3 stage’s scripted change automatically.
