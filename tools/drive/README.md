# SymphonAI flow driver

Use Node 24.9 or later and the repository's pinned pnpm to build the bundle. Setup and launch default to Desktop's bundled CLI and verify its version against the bundle pin. Set `SYMPHONAI_DRIVE_CLI` to the absolute path of another matching CLI if needed.

```sh
pnpm run pack:bundle
tools/drive/setup.sh
tools/drive/drive.mjs serve --cwd /path/to/project
```

Setup installs the archive into `symphonai-test`, created from the Web template. To use an isolated Harness home, pass the same `--dsh-home <dir>` to setup and serve. The host resolves the profile's configured default model and uses Harness's own credential handling. If the test profile needs a different model, select it in that profile's Web settings before sending a prompt.

Leave serve running while issuing commands from a second terminal:

```sh
tools/drive/drive.mjs say 'hello'
tools/drive/drive.mjs status
tools/drive/drive.mjs answer <question-id> 'Continue'
tools/drive/drive.mjs answer <question-id> --custom 'Try a smaller scope'
tools/drive/drive.mjs answer <question-id> --skip
tools/drive/drive.mjs wait --timeout 1200
tools/drive/drive.mjs say /plan
tools/drive/drive.mjs stop
```

Use one answer form per question. Say and answer wait for a pending question, idle work, or a 20-minute timeout. A multi-question request resumes after all its questions have been answered. The commands print recent compact events and the current state. Full events remain in the session log. Open the launch URL printed by serve and select the printed session for a browser look. Keep the token-bearing URL private.

One driver uses the default private state directory per OS user. For independent runs, set `SYMPHONAI_DRIVE_STATE` to a different, absent directory in both terminals. If a killed launcher leaves stale state, confirm its host is stopped before removing that directory. For a scripted adapter in a temporary home, pass its overlay with `--fixture-patch <path>`.

The phase 29 run driver passes its profile overlay with `--config-patch` and uses `--driver-plugin` for the private socket adapter. The private adapter reports readiness without a browser URL.

For the phase 29 study, use `setup.sh --eval` to add the separately packed evaluation plugin to the test profile. Pass `--usage-ledger <file>` to `drive.mjs serve` to enable recording for that host. See the [evaluation README](../../eval/README.md) for the full setup.

`tools/drive/project.sh <new-directory>` initializes a disposable Git repository with one bootstrap commit and a local edit. The directory must be new. Running this helper creates a commit, so use it only where Git commits are authorized.
