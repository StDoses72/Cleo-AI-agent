<div align="center">

<img src="ui/public/cleo-256.png" alt="Cleo" width="88">

# Cleo

**Every agent. One workspace.**

Run Codex, Claude Code, and other coding agents in one desktop app. Hand a task from one to another, let them work as a team, and review every change in the same place.

[![Release](https://img.shields.io/github/v/release/StDoses72/Cleo-AI-agent?label=release&color=222225)](https://github.com/StDoses72/Cleo-AI-agent/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-222225)](docs/guide/installation.en.md)
[![License](https://img.shields.io/github/license/StDoses72/Cleo-AI-agent?color=222225)](LICENSE)

[**Download**](https://stdoses72.github.io/Cleo-AI-agent/) · [Documentation](docs/README.en.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [简体中文](README.zh-CN.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/task-dark-en.png">
  <img src="docs/assets/readme/task-light-en.png" alt="A development task in Cleo: the conversation, a swarm card with two finished subtasks on Claude and Codex, and the diff with commit, push and pull request beside it" width="100%">
</picture>

## Highlights

- **Switch clients mid-task.** Let Codex write the API, then continue in the same conversation with Claude Code. The next client gets a brief of the work so far and the same files.
- **Swarm.** `/swarm` splits a goal between a planner, parallel workers, and a verifier, each on the client and model that suits it.
- **Workflows.** Draw a graph of steps with review loops and human approval, and run it whenever you need it.
- **Review and ship.** Comment on a diff, send the notes to the agent, then commit, push, and open a pull request beside the conversation.
- **Shared history.** Any agent can search your past Codex and Claude Code conversations and memory.
- **Computer use.** Agents work in a built-in browser, your own Chrome or Edge, or the Windows desktop.

## Install

| Platform | Installer |
| --- | --- |
| macOS, Apple silicon | [Cleo-macos-arm64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-arm64.pkg) |
| macOS, Intel | [Cleo-macos-x64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-x64.pkg) |
| Windows x64 | [Cleo-windows-x64-setup.exe](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-windows-x64-setup.exe) |
| Debian / Ubuntu x64 | [Cleo-linux-x64.deb](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-linux-x64.deb) |

Stay online during installation and the first launch while Cleo prepares its runtime. On macOS, approve the first launch under **System Settings → Privacy & Security → Open Anyway**. The [installation guide](docs/guide/installation.en.md) covers each platform.

## Quick start

1. Sign in to a coding client on your machine, for example with `codex login`.
2. In Cleo, select **New task**, choose your project folder, then a client and model.
3. Send a first message:

   > Find this project's startup entry point and test command, with the paths of the files. Don't change anything yet.

Continue with [Getting started](docs/guide/getting-started.en.md).

## Supported clients

Cleo uses each client's own sign-in, quota, and models.

| Client | Connection |
| --- | --- |
| Codex | Codex SDK |
| Claude Code | Claude Agent SDK |
| Kimi Code, Qwen Code, MiniMax Code | ACP |
| GLM Coding Plan | OpenCode SDK |
| GitHub Copilot | ACP or Copilot SDK |
| Gemini | Antigravity CLI, Antigravity SDK, or Gemini CLI |
| Grok, OpenCode | ACP |

Add any other [Agent Client Protocol](https://agentclientprotocol.com) client in [`harnesses.json`](docs/reference/configuration.en.md#harnessesjson). See [Clients](docs/guide/clients.en.md) for setup and a capability comparison.

## Features

### Swarm

```text
/swarm Review this diff for regressions and missing tests
```

The planner splits the goal into tasks with dependencies, independent tasks run at the same time, and a verifier checks the result. Keep chatting while the team works, open any agent's session, retry what did not finish, or save the plan as a workflow. [Learn more](docs/guide/swarm.en.md)

### Workflows

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/workflow-canvas-dark-en.png">
  <img src="docs/assets/readme/workflow-canvas-light-en.png" alt="The workflow canvas: planner, reviewer, executor and acceptance steps with a review loop, and the settings of one step" width="100%">
</picture>

Steps run in sequence, in parallel, in a review loop, or once per item of a list, each with its own client, model, and permissions. Draw them on the canvas or describe them with `/create-workflow`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/workflow-run-dark-en.png">
  <img src="docs/assets/readme/workflow-run-light-en.png" alt="A finished workflow run: three reviews on Codex and Claude in parallel, a summary step, and the result beside the conversation" width="100%">
</picture>

A run lives in the conversation that started it. Open any step, answer approvals there, and retry from the step that failed. [Learn more](docs/guide/workflows.en.md)

### Review and GitHub

Every turn has its own diff. Comment on lines, revert a hunk, commit only what the task changed, and follow the pull request's checks. Tasks can work in separate Git worktrees. The sidebar also lists your projects' pull requests and issues, and turns any of them into a new task. [Learn more](docs/guide/review.en.md)

### Everyday work

- **Queue and steer** messages while a turn is running, and [edit an earlier message](docs/guide/handoff.en.md#while-a-turn-is-running) to start again from there.
- **[Usage](docs/guide/usage.en.md)** shows context, account limits, and tokens by day, model, and task.
- **[Local skills](docs/guide/skills.en.md)** from Claude Code and Codex are available by typing `/`.
- **Interactive demos** in replies run in a sandbox right in the conversation.
- **[Updates](docs/guide/updates.en.md)** return to the previous version if the new one fails to start.
- The interface is in English and Simplified Chinese, with light and dark themes.

## How it works

```mermaid
flowchart LR
  UI["Desktop app<br/>Electron · React"] -- "JSONL over stdio" --> SVC["Desktop service<br/>Python"]
  SVC --> TEAM["Swarm · Workflows"]
  SVC --> AD["Client adapters"]
  TEAM --> AD
  AD --> H["SDK and ACP clients"]
  H -- MCP --> TOOLS["Cleo tools<br/>history · swarm · computer"]
  SVC --> ST[("Local task records")]
```

Cleo runs on your machine. Tasks, settings, and run records are stored in a [local data directory](docs/guide/history.en.md#where-conversations-are-stored), and each client talks to its own model service. You choose what agents may do with [permissions](docs/reference/permissions.en.md) for each task. Read the [architecture](docs/development/architecture.en.md) for the full picture.

## Documentation

| | |
| --- | --- |
| **Guides** | [Getting started](docs/guide/getting-started.en.md) · [Clients](docs/guide/clients.en.md) · [Handoffs](docs/guide/handoff.en.md) · [Swarm](docs/guide/swarm.en.md) · [Workflows](docs/guide/workflows.en.md) · [Computer use](docs/guide/computer-use.en.md) |
| **Reference** | [Configuration](docs/reference/configuration.en.md) · [Permissions](docs/reference/permissions.en.md) · [Commands and shortcuts](docs/reference/commands.en.md) · [MCP tools](docs/reference/mcp.en.md) |
| **Development** | [Architecture](docs/development/architecture.en.md) · [Development guide](docs/development/README.md) (Chinese) · [Decision records](docs/adr/README.md) (Chinese) |

See the [documentation index](docs/README.en.md) for everything.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, checks, and pull requests, and you can [run Cleo from source](docs/guide/getting-started.en.md#run-from-source) with Python 3.12 and Node.js 24.

## License

Cleo is available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Section 2 excludes Anthropic and its affiliates. Independent users can still choose their own tools, including Claude Code, for their own purposes unrelated to Anthropic.

See [NOTICE](NOTICE) for earlier MIT-licensed contributions.
