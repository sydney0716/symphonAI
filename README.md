# SymphonAI

A multi-agent coding harness: a Leader plans and delegates, and Implementers build, each on the model you choose.

SymphonAI gives one conversation a **Leader** and a team of agents. The Leader reads the project, turns your request into specs, hands them to **Implementers**, and checks the result before reporting back to you. You see whether each agent is working and on what.

It is built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) as plugins and a profile patch, without modifying Harness itself, and ships as a Mac app with an optional Ubuntu server and Android client.

## Features

- **Leader and Implementer roles,** with a model chosen per Implementer slot and a configurable team limit
- **Plans and phases:** `/plan` turns a request into an approved plan; each phase runs on its own Git branch in isolated worktrees
- **Agents panel and Roadmap** showing role slots and their current work, with specs, reports, checks, and Git changes
- **Cost tracking** per conversation, phase, role, and model
- **Memory** for preferences and project facts, shared across devices
- **Preview** of web apps and HTML files, with element notes sent back to the Leader
- **Notch island:** while the app is in the background, the MacBook notch shows questions, problems, finished phases, and running work; click a row to open its conversation
- **Remote and mobile:** run work on an Ubuntu server and follow it from a native Android app

<table>
  <tr>
    <td width="50%"><img src="docs/images/agent_panel.png" alt="Agents panel"></td>
    <td width="50%"><img src="docs/images/roadmap.png" alt="Roadmap panel"></td>
  </tr>
  <tr>
    <td><b>Agents</b>: the Leader, Implementer slots, current work, and the conversation's token use and cost.</td>
    <td><b>Roadmap</b>: the project's phases and specs, with finished work in green.</td>
  </tr>
</table>

## Benchmark

One four-stage task chain: customise a fork of an open-source gym app (web, server, and a smartwatch-style band app), with a change of direction mid-chain. Each arm ran each stage once and was scored by hidden automated checks. SymphonAI ran an Opus Leader with GPT Implementers and Reviewers at medium effort. Costs are API list prices.

| | SymphonAI | Claude Code | Codex |
|---|---|---|---|
| Checks passed | 78/81 | 75/81 | 81/81 |
| Stages fully passed | 3/4 | 2/4 | 4/4 |
| Total tokens | 18.3M | 43.3M | 12.4M |
| Cost | $7.74 | $20.77 | $2.86 |
| Active time | 60 min | 56 min | 56 min |

Against Claude Code, SymphonAI used 58% fewer tokens and cost 63% less while passing more checks. Codex used fewer tokens, cost less, and passed every check. This is a single chain with one run per arm, so treat it as an indication rather than a trend. See [eval/](eval/README.md) to reproduce it.

## Getting started

Requires macOS, Node 24.9 or newer, and pnpm 10.28.2.

```sh
git clone https://github.com/sydney0716/symphonAI.git
cd symphonAI
pnpm install --frozen-lockfile
pnpm run app:install   # builds, signs locally, and installs SymphonAI.app
```

Open SymphonAI from Applications, add a model under **Settings → Providers**, and choose **Orchestration** in the agent picker to start with the Leader. Use `pnpm run app` to run from the checkout while developing.

To run Implementers on your ChatGPT or Google plan through the official `codex` or `agy` CLI instead of an API key, install and sign in to `codex` (`codex login`) or `agy` (`agy login`), and choose a model from the **Codex** or **Gemini** group for an Implementer slot in the **Agents** panel.

<details>
<summary>Try it in a throwaway Harness Web profile instead</summary>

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

Open the URL Harness prints, configure a model in **Settings → Providers**, and start a new conversation.
</details>

## Documentation

- [User guide](docs/user-guide.md): agents, plans and phases, Roadmap, memory, prices, Preview, and the notch island
- [Home server](docs/home-server.md): Ubuntu setup, SSH help, and keeping it awake
- [Phone](docs/phone.md): phone access, push notifications, and the Android app
- [Benchmark](eval/README.md): tasks, run driver, judging, and scoring
- [UI design guide](docs/design/DESIGN.md)

## Project structure

```
bundle/          profile patch defining the leader and implementer presets
plugins/leader/  host plugin enforcing who may start agents and per-role limits
plugins/board/   work tools, worktrees, Roadmap, memory, prices, and the browser UI
apps/shell/      Electron Mac app and Ubuntu server
apps/mobile/     React Native Android app
apps/notch/      Swift notch helper
eval/            benchmark tasks, driver, judging, and scoring
tools/           flow-test driver and fixtures
```

## License

[MIT](LICENSE). DeepSeek Harness is a separate MIT-licensed dependency. The benchmark's reference patches modify [openGym](https://github.com/DuarteSantos8/openGym) and are licensed under AGPL-3.0; see [eval/tasks/NOTICE.md](eval/tasks/NOTICE.md).
