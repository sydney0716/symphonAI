# SymphonAI

SymphonAI is a multi-agent coding harness. One conversation gets a **Leader** and a team of agents. The Leader reads the project, plans work, delegates changes, and reports the result. Implementers make changes and submit reports, and Reviewers inspect completed work. Each role can use a different model and provider.

It is built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (MIT), pinned to `0.2.2-rc.5`. Harness provides the conversations, tools, model connections, and Web UI. SymphonAI changes its behaviour only through Harness plugins and a profile patch, without modifying Harness itself. It ships as a Mac app, an Ubuntu server, and a native Android client.

## How it works

- `bundle/cordis.patch.yml` defines the product: the `leader`, `implementer`, and `reviewer` presets, their prompts, and their tools.
- `plugins/leader` enforces what presets cannot: only the Leader starts agents, and per-role team limits.
- `plugins/board` owns the work tools (`agent`, `wait_work`, `submit_report`), git worktrees per spec, the Roadmap, memory, prices, and the Agents panel in the browser UI.
- `apps/shell` is the Electron Mac app and the Ubuntu server, `apps/mobile` the React Native Android app, and `apps/notch` the Swift notch helper.
- `eval/` is the benchmark: staged app-building tasks, a driver for each arm, automated checks, blind judging, and scoring.

## Benchmark

One task chain of four stages: customise a fork of an open-source gym app (web, server, and a smartwatch-style band app), with a scripted change of direction mid-chain. Each arm ran each stage once and was scored by hidden automated checks. SymphonAI ran an Opus Leader with GPT Implementers and Reviewers at medium effort. Costs are API list prices.

| | SymphonAI | Claude Code | Codex |
|---|---|---|---|
| Checks passed | 78/81 | 75/81 | 81/81 |
| Stages fully passed | 3/4 | 2/4 | 4/4 |
| Total tokens | 18.3M | 43.3M | 12.4M |
| Cost | $7.74 | $20.77 | $2.86 |
| Active time | 60 min | 56 min | 56 min |

Against Claude Code, SymphonAI used 58% fewer tokens and cost 63% less while passing more checks. Codex used fewer tokens, was cheaper, and passed every check. This is a single chain with one run per arm, so treat it as an indication, not a trend. See [eval/README.md](eval/README.md) to run it.

Choose **Orchestration** in the agent picker to start with the Leader.

## Build and install

Use Node 24.9 or newer and pnpm 10.28.2. Install the checkout's dependencies with `pnpm install --frozen-lockfile`.

- **Install on macOS.** Run `pnpm run app:install` and open SymphonAI from Applications. The locally signed app includes Node, pnpm, and the pinned Harness runtime. Quit the app before rerunning the installer to update it. Use `--dest <dir>` to choose an installation directory.
- **Develop on macOS.** Run `pnpm run app` to launch from the checkout. It builds or refreshes the Ubuntu server packages when needed. Use `pnpm run app:install --servers-only` to build only those packages.

The Mac app stores its data in `~/.symphonai-app` and checks for its `.symphonai-home` marker. Set `DSH_HOME` to use another data directory.

To try the bundle in a throwaway Harness Web profile, run the following in the checkout. Open the URL Harness prints, configure a model in **Settings → Providers**, and start a new conversation.

```sh
pnpm run pack:bundle
(
  export DSH_HOME="$(mktemp -d)"
  export PATH="$PWD/apps/shell/node_modules/.bin:$PATH"
  pnpm exec dsh --profile web --dump-config >/dev/null
  pnpm exec dsh plugin --profile web add "$PWD/dist/symphonai-bundle-0.1.0.tgz"
  pnpm exec dsh --profile web
)
```

## Using SymphonAI

### Agents

Open **Agents** from the conversation header. The Team list shows each agent’s state and opens agent conversations. Open a work row to see its spec, saved report, check output, and available Git changes. Use **Settings → SymphonAI** to set each role's model and limit. A follow-up to an existing spec goes to its original agent.

### Plans and phases

Type `/plan` and describe the outcome. Review the proposed plan in chat, then approve it, ask for a revision, or cancel. Approval turns the plan into a Roadmap phase or uses the phase you started. In a Git project with a commit, the phase starts on its own branch from the committed state. In a one-spec phase, the Implementer does the spec and its follow-ups directly in the phase branch's worktree. In a phase with several specs, each spec has its own worktree and the system merges completed changes into the phase branch. In a project without a commit, the Leader sends the approved drafts in that project folder.

After its final checks pass, the phase finishes on its branch. Ask the Leader to merge it or leave it there, or open the phase detail and choose **Merge** or **Leave on branch**. Ask the Leader to cancel a phase with `cancel_phase` to stop it and retain its work. Failed checks, conflicts, and cancellations can require a decision in chat. Stopping the Leader also stops its agents and holds queued work. Ask the Leader to resume when ready.

### Roadmap

Open **Roadmap** to see each phase’s description and specs. Muted text marks planned work, normal text marks running work, and green marks finished work. Open a phase heading to see its phase detail, including specs and cost. Ask the Leader to start a phase. It proposes work for approval and waits for you before starting the next phase.

### Memory

Ask the Leader to remember or forget a preference or project fact. Open **Agents → Memory** to see saved entries. The **Scope** column shows **User** for memories that apply across projects and **Project** for memories that apply only to this project. Click a title (tap it on the phone) to read the memory. To remove it, use its row menu on desktop or tap **Remove** on the phone. Home stores the memory. The Mac can read its last copy while Home is offline.

### Usage and prices

The Agents panel shows the conversation’s token and estimated cost totals on one line. Expand a phase’s cost to see usage by role and model. Open **Statistics** for per-turn usage and timing. Use **Settings → Providers** to manage inference and billing keys, see available provider balances and spending, and open the **Prices** catalog.

To override a rate, edit the `symphonai-board` row in the active profile's `cordis.patch.yml`. **Open configuration file** on the Mac opens its local profile. When Ubuntu is Home, set shared overrides in the profile on Ubuntu. Rates are in USD per million tokens. You can supply any of `inputTokens`, `outputTokens`, `cacheReadTokens`, and `cacheWriteTokens`.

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

### Preview

Open **Preview** in the conversation sidebar. Right-click an HTML file and choose **Open in Preview** to serve its folder and reload on edits. For a development server, save a list of launches in the project's `.symphonai/launch.json`.

```json
[
  {
    "name": "Mobile web preview",
    "command": "pnpm run mobile:web --port 5173",
    "port": 5173,
    "cwd": ".",
    "path": "/"
  }
]
```

Launch names must be unique. `cwd` is optional and resolves inside the project, with the project root as the default. `path` is optional and defaults to `/`. The command needs to listen on the declared port. A new command needs approval before the app starts it. Use **Ports** on an Ubuntu conversation to revisit an open preview or stop a managed launch.

Use **Pick** to select an element and write a note. Select **Include screenshot** on any note whose image you want to send. **Send** submits the notes together to the Leader, and **Copy for Claude** copies them as Markdown.

## Devices

### Ubuntu server

The Mac app installs the server over SSH on Ubuntu 22.04 or newer, on arm64 or x64. Ubuntu needs access to the npm registry during installation. In **Settings → SymphonAI**, use **Devices → +** and enter an OpenSSH alias or `user@host`. The same section lets you rename a device or **Make default**. The default device is Home for shared model settings, keys, and memory. Configure keys under **Settings → Providers**. When Ubuntu is Home, the Mac pulls the settings and inference keys it needs.

The installer uses your SSH configuration and installs under `~/.symphonai-app/server/`. When linger is needed to keep the server running after logout, the installer writes the `sudo loginctl enable-linger <user>` command to the computer's remote log. Work on Ubuntu can continue after closing the Mac app.

### SSH help

When Home can't connect, check `~/Library/Logs/SymphonAI/remote-<computer>.log` on the Mac for the cause. After you fix the SSH key or agent in Terminal, SymphonAI reconnects the next time its window becomes active.

For a passphrase-protected key, use `ssh-add --apple-use-keychain <key-path>` in Terminal on the Mac to load it into the SSH agent. To reuse the passphrase after a restart, add these options under the matching `Host` in `~/.ssh/config`.

```sshconfig
  UseKeychain yes
  AddKeysToAgent yes
```

If Ubuntu has yet to authorize the Mac key, use `ssh-copy-id -i <public-key-path> <host>` in Terminal on the Mac.

### Where projects live

Each workspace and conversation lives on the device where you open it. Use that device's sidebar row when adding a workspace or starting a conversation. Keep web and Android projects on Ubuntu when you want builds to continue independently of the Mac. Keep projects that need Xcode on the Mac, or use a Git clone on both devices. Preview opens Ubuntu's managed previews over SSH.

### Keeping Ubuntu awake

Ubuntu holds a sleep inhibitor while a Leader, agent, or phase is working. The header shows **Awake** while it is held. The inhibitor is released two minutes after work stops. If **Settings → SymphonAI** shows **Keep-awake needs permission** for the connected Ubuntu device, run the command it displays on Ubuntu. To install the rule manually, replace `SERVER_USER` with the account running SymphonAI.

On Ubuntu 24.04 with PolicyKit 121 or newer, use this rule.

```sh
sudo tee /etc/polkit-1/rules.d/50-symphonai-keep-awake.rules >/dev/null <<'SYMPHONAI_KEEP_AWAKE'
polkit.addRule(function(action, subject) {
    if (action.id === "org.freedesktop.login1.inhibit-block-sleep" && subject.user === "SERVER_USER") {
        return polkit.Result.YES;
    }
});
SYMPHONAI_KEEP_AWAKE
```

On Ubuntu 22.04 with PolicyKit 0.105, use this rule.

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

To undo the grant, remove the rule file you created.

### Phone access

Make Ubuntu Home and connect to it in the Mac app. In the Mac Terminal, run `pnpm run phone-access` and follow the prompts to set up an address and route.

- **DuckDNS** uses a DuckDNS name and token. **Cloudflare** uses a dedicated hostname in your zone and an API token with Zone Read and DNS Edit for that zone. SymphonAI manages the DNS-only A records for the hostname and its wildcard.
- **Direct** uses a router forward to the same TCP port on Ubuntu. The default port is 8443.
- **Relay server** uses an SSH reverse tunnel to a server with a fixed public IPv4 address. Add the public key printed in Terminal to the relay user's `~/.ssh/authorized_keys`, set `GatewayPorts clientspecified` in its SSH server configuration, reload SSH, and open the chosen TCP port on the relay and its cloud firewall. Press Return when prompted so Home can check forwarding before saving the setup. Ubuntu handles TLS and verifies phone certificates.

Run `pnpm run phone-access --check` to test the public address or `pnpm run phone-access --off` to stop public access and keep the phone list. To change the address or route, run `pnpm run phone-access` again. Changing the hostname requires pairing again.

When phone access is on, open **Settings → SymphonAI → Phones**, choose **+**, enter a phone name, and select **Show QR code**. Scan it in the Android app and confirm the address on the phone. The code expires after five minutes, five wrong attempts, or a successful pairing. Use **Cancel** to close it early. Use **Remove** to revoke a phone.

The phone can also reach **This Mac** through Ubuntu while the Mac app is connected. Managed previews use numeric subdomains such as `5173.home.duckdns.org`. If your dev server checks the request host, allow the exact preview hostname in its configuration.

For Android push notifications, create a project in the [Firebase console](https://console.firebase.google.com/) and add an Android app with package name `app.symphonai.android`. Download `google-services.json` to `~/.symphonai-app/android-firebase/` before building the APK. In the same Firebase project, download a service-account key and run `pnpm run push-key <file>` from the Mac Terminal. Delete the downloaded key file after the command succeeds. To remove the key from Home, run `pnpm run push-key --remove`. Install the rebuilt APK, pair the phone, and allow notifications when prompted.

## Android app

Run `pnpm run android:setup` on an Apple Silicon or Intel Mac, or on x86-64 Ubuntu. It installs Temurin 17 and the Android tools under `~/.symphonai-app/android-tools/`, including platform-tools, platform 37.0, build-tools 37.0.0, NDK 28.2.13676358, and CMake 3.22.1.

Run `pnpm run android:build` to generate the native project and build `dist/SymphonAI-<version>.apk`. The build also accepts a compatible JDK and SDK through `JAVA_HOME` and `ANDROID_HOME`. The APK supports Android 10 or newer. Open it on the phone to install it, or use `adb install -r` with the built APK.

Run `pnpm run android:clean` to remove generated Android folders before a fresh build.

The first release build creates `release.p12` and `password` in `~/.symphonai-app/android-signing/`. Back up both together and restore both before building updates on a different machine. Updating with the same signing identity preserves pairing.

Choose **Scan pairing code**, scan the code from the Mac, and confirm the address to pair with Home. Open the drawer for **New Session**, the same session tree as on the Mac, and **Settings**. Use the conversation’s panel button to open **Agents**, **Roadmap**, or **Preview**. In **Settings**, you can change **Notifications**, choose **Remove pairing**, or check **Version**. For a browser preview with sample data, run `pnpm run mobile:web` in the checkout.

## Notch island

The notch island shows while SymphonAI is in the background and hides when a SymphonAI window is focused. On the left, ♫ is followed by Q for questions, P for problems, and D for finished phases when those states are present. On the right, a spinner appears while conversations run, with a count when two or more are running.

Hover to see questions, problems, finished phases, running conversations, and up to five conversations touched in the last two hours. Click a row to open its conversation. Native full screen hides the island. The island moves to an external display when one is connected. On a display without a notch, it appears at the top center. In **Settings → SymphonAI**, use **Notch island** to turn it on or off and **Sounds** to enable alerts.

## Harness upgrades

**Settings → SymphonAI** shows the running Harness version. Run `pnpm run harness:check` in the checkout to compare the pinned runtime with npm's `latest` and `next` releases. After updating the pin and bundle together, rerun `pnpm run app:install` to install the new build.

## License

SymphonAI is released under the [MIT License](LICENSE). DeepSeek Harness is a separate MIT-licensed dependency. The benchmark's reference patches under `eval/tasks/chain-*/stage-*/reference/` modify [openGym](https://github.com/DuarteSantos8/openGym) and are licensed under AGPL-3.0, as described in [eval/tasks/NOTICE.md](eval/tasks/NOTICE.md).
