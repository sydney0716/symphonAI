# Hidden evaluation tests

Use Node 24, npm and Git. Install the SymphonAI workspace with `pnpm install --frozen-lockfile` to make its TypeScript parser available for Chain 2. Build the starting snapshots with `node eval/tasks/repo/build.mjs` and regenerate the fixtures with `node eval/tasks/seed/generate.mjs` from the SymphonAI root. Install this package and Chromium once.

```sh
npm ci --prefix eval/tasks/harness
cd eval/tasks/harness
npx playwright install chromium
```

From the repository root, run the selected stage and all earlier stages in its chain.

```sh
node eval/tasks/harness/run.mjs --chain 1 --stage 3 \
  --repo /path/to/arm-repository --out eval/results/chain-1-stage-3
```

Pass `--metadata /path/to/run.json` with `{"changeSent":true}` when the stage 3 change message was sent. Otherwise R3.7 is marked inapplicable.

The harness uses a disposable copy of the arm's files and fresh copies of the seed data. It installs openGym's API, frontend and MCP dependencies using each package's lockfile, builds the frontend, and serves it and the API on one local origin. Browser and API clocks use the scenario's fixed time and timezone.

`results.json` reports pass, fail or error by requirement ID, with a short reason and relative evidence paths. Manual rubric requirements carry an error status with their available evidence for human review. `arm.diff` compares the submitted tree against the starting snapshot. Screenshots use a dark theme at phone width, and Fit3 frames use the app's 256 × 402 framebuffer with an approximate bitmap font. A failed assertion gives the command a nonzero exit status. Missing dependencies or unavailable infrastructure produce errors for the affected requirements.

Fit3 preview checks require Python 3 and LLVM with `wasm-ld`. On Linux, set `FIT3_WASM_CLANG` to the clang executable and `ARM_GNU_BIN` to the Arm GNU toolchain's bin directory. On macOS those variables can override the toolchains on PATH. A missing toolchain gives an error for the requirements that need it. Install Playwright's Chromium before running browser checks. Missing Chromium gives those checks errors while other checks can still run.

The harness, rubrics and seed fixtures belong outside the arm's repository.

Before testing a feature, each browser session signs in and verifies the scenario on History. Browser failures include a screenshot, URL, page text and console log when the page was available.

Regression requirements compare named failures with the same checks on the clean snapshot. The validator shares that record across the chain. A timed-out test gets one retry before it is counted. Results include the baseline names and any new failures.

## Reference validation

Run `node eval/tasks/harness/run.mjs --validate --chain 1` from the repository root, then repeat for Chain 2. The validator applies the four stage patches in order to a disposable copy and runs the hidden checks before and after each patch. Earlier tests and the current stage's regression checks must pass before the patch, with one exception. C2R1.3 and C2R4.2 can pass or fail before their own patches. All applicable tests must pass afterward. Manual rubric evidence remains in the individual runs.

By default, `eval/results/validate-chain-1/validation.json` records the expected and observed result for every test requirement, at every stage where it applies. Use `--out <dir>` to choose another location. Add `--dry-run` to check patch application and print the plan without installing packages, running suites, or writing results. Use `--snapshot <dir>` if the pinned snapshot was built outside the default location.
