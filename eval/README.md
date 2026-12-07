# Phase 29 evaluation

The evaluation plugin records model usage for the phase 29 study, including calls made outside the agent loop. It is installed separately in the driver’s test profile.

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
