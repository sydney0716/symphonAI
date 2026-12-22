# User guide

## Installing and updating

Run `pnpm run app:install` and open SymphonAI from Applications. The locally signed app includes Node, pnpm, and the pinned Harness runtime. Quit the app before rerunning the installer to update it. Use `--dest <dir>` to choose an installation directory, and `pnpm run app:install --servers-only` to build only the Ubuntu server packages.

The Mac app stores its data in `~/.symphonai-app` and checks for its `.symphonai-home` marker. Set `DSH_HOME` to use another data directory.

**Settings → SymphonAI** shows the running Harness version. Run `pnpm run harness:check` in the checkout to compare the pinned runtime with npm's `latest` and `next` releases. After updating the pin and bundle together, rerun `pnpm run app:install` to install the new build.

## Agents

Open **Agents** from the conversation header. The Team list shows each agent’s state and opens agent conversations. Open a work row to see its spec, saved report, check output, and available Git changes. Choose each Implementer slot's model in **Agents → Team**, and set the Implementer limit in **Settings → SymphonAI**. The Leader can continue an agent on a follow-up or start a fresh one with the parent spec and report. When new work is assigned automatically at the role limit, a fresh agent takes the longest-idle agent’s place. Earlier work remains available under the replaced agent.

## Plans and phases

Type `/plan` and describe the outcome. Check the proposed plan in chat, then approve it, ask for a revision, or cancel. Approval turns the plan into a Roadmap phase or uses the phase you started. In a Git project with a commit, the phase starts on its own branch from the committed state. In a one-spec phase, the Implementer does the spec and its follow-ups directly in the phase branch's worktree. In a phase with several specs, each spec has its own worktree and the system merges completed changes into the phase branch. In a project without a commit, the Leader sends the approved drafts in that project folder.

After its final checks pass, the phase finishes on its branch. Ask the Leader to merge it or leave it there, or open the phase detail and choose **Merge** or **Leave on branch**. Ask the Leader to cancel a phase with `cancel_phase` to stop it and retain its work. Failed checks, conflicts, and cancellations can require a decision in chat. Stopping the Leader also stops its agents and holds queued work. Ask the Leader to resume when ready.

## Roadmap

Open **Roadmap** to see each phase’s description and specs. Muted text marks planned work, normal text marks running work, and green marks finished work. Open a phase heading to see its phase detail, including specs and cost. Ask the Leader to start a phase. It proposes work for approval and waits for you before starting the next phase.

## Memory

Ask the Leader to remember or forget a preference or project fact. Open **Agents → Memory** to see saved entries. The **Scope** column shows **User** for memories that apply across projects and **Project** for memories that apply only to this project. Click a title (tap it on the phone) to read the memory. To remove it, use its row menu on desktop or tap **Remove** on the phone. Home stores the memory. The Mac can read its last copy while Home is offline.

## Usage and prices

The Agents panel shows the conversation’s token and estimated cost totals on one line; runs on a Codex or Gemini plan count as `Plan` (or `+ plan` alongside API cost), and if a plan limit stops an agent the Leader tells you when it resets. Expand a phase’s cost to see usage by role and model. Open **Statistics** for per-turn usage and timing. Use **Settings → Providers** to manage inference and billing keys, see available provider balances and spending, and open the **Prices** catalog.

Open **Settings → Usage** for 7, 30 or 90 days of tokens and estimated cost. Plan and API usage appear together under Claude, Codex and Gemini, with separate totals for other providers. Select a provider to see its models. Plan use is shown at API prices for comparison. In the Mac app, the page combines the Mac and connected computers. In a browser, it shows the computer serving the page.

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

## Preview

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

Launch names must be unique. `cwd` is optional and resolves inside the project, with the project root as the default. `path` is optional and defaults to `/`. The command needs to listen on the declared port. A new command needs approval before the app starts it. Choose a page from the picker in the Preview toolbar to show it, starting its launch if needed, and use the Start/Stop button beside it to start or stop the selected launch.

Use **Pick** to select an element and write a note. Select **Include screenshot** on any note whose image you want to send. **Send to Leader** submits the notes together.

## Notch island

The notch island shows while SymphonAI is in the background and hides when a SymphonAI window is focused. On the left, ♫ is followed by Q for questions, P for problems, and D for finished phases when those states are present. On the right, a spinner appears while conversations run, with a count when two or more are running.

Hover to see questions, problems, finished phases, running conversations, and up to five conversations touched in the last two hours. Click a row to open its conversation. Native full screen hides the island. The island moves to an external display when one is connected. On a display without a notch, it appears at the top center. In **Settings → SymphonAI**, use **Notch island** to turn it on or off and **Sounds** to enable alerts.

Below the conversations, the notch shows how much is left and when each 5-hour and weekly window resets for your signed-in Claude, Codex, and Gemini plans.
