<div align="center">

<img src="ui/public/cleo-256.png" alt="Cleo" width="88">

# Cleo

**Every agent. One workspace.**

Start a coding task with one client, hand it to another, and review the changes in the same desktop workspace.

[![Release](https://img.shields.io/github/v/release/StDoses72/Cleo-AI-agent?label=release&color=222225)](https://github.com/StDoses72/Cleo-AI-agent/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-222225)](docs/PLATFORMS.en.md)
[![License](https://img.shields.io/github/license/StDoses72/Cleo-AI-agent?color=222225)](LICENSE)

[**Download**](https://stdoses72.github.io/Cleo-AI-agent/) · [Documentation](docs/README.en.md) · [Architecture](docs/ARCHITECTURE.en.md) · [Releases](https://github.com/StDoses72/Cleo-AI-agent/releases) · [中文](README.zh-CN.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/task-dark-en.png">
  <img src="docs/assets/readme/task-light-en.png" alt="A development task in Cleo: the conversation, a swarm card with two finished subtasks on Claude and Codex, and the diff with commit, push and pull request beside it" width="100%">
</picture>

<p align="center"><sub>Screenshots show Cleo's demo mode with sample data, and follow your GitHub theme.</sub></p>

## Work on one project across clients

Suppose you are building an issue tracker. Ask Codex to implement filtering, write tests and connect a basic table. When the API is ready, select Claude Code in the same conversation and ask it to turn the table into a board. The second client gets a brief of the work so far. You can review both sets of changes in Cleo.

| Goal | Start here |
| --- | --- |
| Work in a repository | [Install Cleo and send a first task](docs/GETTING_STARTED.en.md) |
| Use another client for the next turn | [Switch clients](docs/harness/handoff.en.md) |
| Run several assignments in parallel | [Swarm](docs/swarm.en.md) |
| Repeat a sequence of steps | [Workflows](docs/workflows.en.md) |

## Choose a client and a model

Open the model menu below the composer. Its heading returns to the client list. Cleo calls each client a **harness**. Sign-in and available models come from that client. Check permissions, reasoning effort and speed in the composer.

| Client | How Cleo connects |
| --- | --- |
| Codex and Claude Code | Codex SDK and Claude Agent SDK, using local sign-in and session directories |
| GLM | OpenCode SDK with a Zhipu or Z.ai coding plan |
| Kimi Code | Kimi CLI over ACP |
| MiniMax Code and Qwen Code | ACP via `mcode acp --no-ptc` and `qwen --acp` |
| GitHub Copilot | Copilot SDK or ACP, each with its own sessions |
| Gemini | Antigravity CLI over ACP for a personal Google account, or Antigravity SDK for API keys and Google Cloud credentials |
| Gemini CLI, OpenCode and Grok | Local command-line clients over the Agent Client Protocol (ACP) |

See the [client guide](docs/harness/task-clients.en.md) for sign-in, tools and permissions. Configure other ACP clients in [`harnesses.json`](docs/CONFIGURATION.en.md).

### Switch clients mid-task

Select the next client and model, then send a message. Once the running turn finishes, Cleo passes a brief with recent requests, replies and tool outcomes. Clients with Cleo MCP support can look up earlier records in the handoff snapshot. The files stay in the same working directory.

## Coordinate and review work

### Swarm

Try `/swarm Review this diff for regressions and missing tests` in a development conversation. Planners can split a task into smaller swarms. Workers complete their own assignments, and a separate verifier checks the result.

Choose a harness and model for the team, or let the planner use your preferences and local Artificial Analysis benchmarks. Each swarm is a card at the turn that started it: open any agent's conversation, retry unfinished work, or save the plan as an editable workflow. Subtasks stay out of the sidebar. See [Swarm](docs/swarm.en.md).

### Workflows

A workflow is a graph of steps, each run by an agent you choose. Draw it on the canvas, or type `/create-workflow` in a development conversation and describe it; the draft is yours to edit before saving.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/workflow-canvas-dark-en.png">
  <img src="docs/assets/readme/workflow-canvas-light-en.png" alt="The workflow canvas: planner, reviewer, executor and acceptance steps with a review loop of at most three rounds, and one step's harness, model, effort and speed" width="100%">
</picture>

- Steps run in sequence, in parallel, in a bounded review loop, or once per item of a list.
- Each step takes its own harness, model, effort and speed, or follows the conversation.
- A reviewer returns pass or revise through a structured tool, so prose in a reply never moves the graph.

Run one from the library or with `/workflow <id> <task>`. It runs inside the conversation that started it. Every step is a session you can open, approvals arrive in that conversation, and a failed run retries from the step that failed.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/workflow-run-dark-en.png">
  <img src="docs/assets/readme/workflow-run-light-en.png" alt="A finished workflow run: three reviews on Codex and Claude in parallel, a summary step, and the result beside the conversation" width="100%">
</picture>

See the [workflow guide](docs/workflows.en.md).

### Native memory and history

Clients with Cleo MCP support can look up [native memory and conversations](docs/MEMORY_READING.en.md) from Codex and Claude Code, including work outside Cleo. They see available sources at startup and choose when to read them. Cleo does not extract or sync preferences.

### Review and ship

The Changes tab holds the diff for each turn and for the workspace. Comment on lines and send the comments to the agent as one message, revert a file or a hunk, then commit, push and open a pull request (through the GitHub CLI) without leaving the conversation. A task can also work in its own Git worktree.

The sidebar footer opens the pull requests and the issues of the repositories behind your projects, read through the GitHub CLI you are signed in to. Open pull requests are grouped by what happens next: your review, your fix, ready to merge, waiting on review. Issues filter by state and label. Either can be handed to a new task with its first message written, and an issue shows the conversation started for it and the pull requests that close it.

### Computer use

The agent picks its target per task: a built-in browser kept separate for each conversation, your own Chrome or Edge through the Cleo extension (background tabs, approval per site), or the local Windows desktop. See [computer use](docs/computer-use.md) (Chinese).

### Everyday controls

- **[Context and usage](docs/task-token-ledger.md)**. The ring beside Send shows context use. Open the panel for account limits and reset times, or choose **Usage** in the sidebar for tokens by day, model and task.

- **Demos in replies.** An agent can put a small interactive demo in its reply. It runs in place in a sandbox with no network, no files and no access to Cleo.
- **Queue and steer.** Messages sent while a turn runs wait in a queue. On supported clients, select Steer to add a message to the current turn. Otherwise it waits for the next turn.
- **Edit to rewind.** In Codex and Claude Code, edit a message you sent after the last handoff. Cleo rewinds the conversation and resends the message. File changes stay in place.
- **Archive.** Right-click a conversation, or use the button on a project folder, to archive it. The notice offers Undo. Restore or delete it later under **Settings → Archived**.
- **Shared Codex sessions.** Cleo releases a Codex session when idle, so the Codex app or CLI can continue the same thread.
- **Local skills.** Type `/` in a Claude or Codex task to find and invoke the skills on your machine.
- **Updates that roll back.** A new version that fails to start returns to the previous one. Once an update has started successfully, only the current version stays on disk; earlier versions can be downloaded again, and a recovery entry point is always reachable.
- **Simplified Chinese and English** interface, light and dark themes.

## Install

Open the **[Cleo website](https://stdoses72.github.io/Cleo-AI-agent/)**. It offers the installer for the system your browser reports and lists the rest.

| Platform | Installer |
| --- | --- |
| macOS, Apple silicon | [Cleo-macos-arm64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-arm64.pkg) |
| macOS, Intel | [Cleo-macos-x64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-x64.pkg) |
| Windows x64 | [Cleo-windows-x64-setup.exe](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-windows-x64-setup.exe) |
| Debian and Ubuntu x64 | [Cleo-linux-x64.deb](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-linux-x64.deb) |

The installer downloads and verifies the program. On macOS, stay online the first time you open Cleo so it can download and verify dependencies for your account. Windows and Linux prepare dependencies during installation. macOS packages use development signing and are not notarized by Apple. Download scripts with SHA-256 verification, data locations and signing details are in [platforms and installation](docs/PLATFORMS.en.md).

On first launch, select **New task**, choose your project folder and pick a signed-in client. Try “Find the startup command and its definition. Leave files unchanged.” For optional API and subscription connections, see [configuration](docs/CONFIGURATION.en.md).

## Run from source

Use Python 3.12 and Node.js (CI uses 24). The [source setup guide](docs/GETTING_STARTED.en.md#run-from-source) covers Windows, macOS and Linux. With the environment active and configuration in place, run these commands from the repository root.

```sh
npm ci --prefix ui
npm --prefix ui start
```

To explore the UI without signing in, [open the sample workspace](docs/GETTING_STARTED.en.md#preview-the-sample-workspace).

## How it works

```mermaid
flowchart TB
  UI["Cleo Desktop<br/>Electron · React"] -- "JSONL over stdio" --> SVC["Desktop service<br/>Python, on your machine"]
  SVC --> WF["Workflow orchestrator<br/>one child session per step"]
  SVC --> RT["Swarm<br/>planners, workers and verifiers"]
  SVC --> AD["Harness adapter"]
  WF --> AD
  RT --> AD
  AD --> H["SDK and ACP clients"]
  SVC --> ST[("Session store<br/>events.jsonl + rebuildable indexes")]
  AD --> META[("Task metadata and native references")]
  H --> MCP["Read-only queries"]
  MCP --> MEM["Native memory and transcripts"]
```

Cleo stores task metadata and run events locally. The timeline combines live events, stored records and native transcripts where available. [Native history](docs/MEMORY_READING.en.md) explains what to back up.

Clients with MCP support receive tools through the `cleo` server. The available groups depend on the session. Computer use runs separately through `cleo_computer`. Two standalone commands are available to other clients.

| Command | Tools |
| --- | --- |
| `cleo-codex-mcp` | `codex` and `codex-reply`: run and continue a Codex turn |
| `cleo-memory-mcp` | Read-only access to native Codex and Claude Code memory and history |

See the [architecture guide](docs/ARCHITECTURE.en.md) for components and data flow, and the [decision records](docs/adr/README.md) (Chinese) for why each boundary is where it is.

## Data and permissions

Cleo stores configuration, session records, runtime state and tool audits on your machine. Your selected provider receives prompts, attachments and relevant tool context. When [task tracking](docs/task-token-ledger.md) is enabled, an evaluator can also receive recent user messages to identify a change of goal.

Coding clients can run commands, change files and access the network within their sandbox and approval settings. Check permissions below the composer before sending. `config/cleo.json` can contain plaintext API keys. Remove keys before sharing configuration. See the [configuration guide](docs/CONFIGURATION.en.md).

## Repository map

```text
Cleo-AI-agent/
├── cleo/        Python backend: desktop service, sessions, memory, harnesses, Swarm, workflows
├── ui/          Electron + React desktop client
├── download/    The Cleo website and download scripts (GitHub Pages)
├── docs/        Guides, architecture, decision records and release notes
├── scripts/     Dependency, release, installer and maintenance scripts
├── skills/      Skills shipped with Cleo
├── memory/      Memory policy; local memory data is ignored by Git
├── config/      Local configuration, created by you and ignored by Git
└── tests/       Tests organized by production responsibility
```

## Documentation

| I want to | Read |
| --- | --- |
| Install and send a first task | [Getting started](docs/GETTING_STARTED.en.md) · [Platforms and installation](docs/PLATFORMS.en.md) |
| Configure clients, models and permissions | [Development clients](docs/harness/task-clients.en.md) · [Configuration](docs/CONFIGURATION.en.md) · [Model connections](docs/SUBSCRIPTION_CHAT.en.md) |
| Coordinate agents and reuse a plan | [Swarm](docs/swarm.en.md) · [Workflows](docs/workflows.en.md) |
| Use skills, updates and recovery | [Local skills](docs/local-skills.en.md) · [Program versions and recovery](docs/program-versions.en.md) |
| Understand the system | [Architecture](docs/ARCHITECTURE.en.md) · [Decision records](docs/adr/README.md) (Chinese) |
| Contribute | [Development and releases](docs/DEVELOPMENT.md) (Chinese) · [Desktop subsystem](ui/README.md) (Chinese) |
| See what changed | [Release history](https://github.com/StDoses72/Cleo-AI-agent/releases) |

The [documentation index](docs/README.en.md) lists everything. The main guides are in Chinese and English; development references and research notes keep their original language.

## Development

```bash
pip install -e ".[dev]"
ruff check cleo tests
pytest -q

cd ui
npm ci
npm run typecheck
npm run test:backend
npm run test:context
npm run smoke
```

`python scripts/update_project.py` refreshes dependency locks and upgrades development dependencies in an existing `.venv`; `--check` leaves the environment unchanged. On the target OS and architecture, `npm run package:portable` in `ui/` builds the full release into `release/`. See the [development guide](docs/DEVELOPMENT.md) and the [desktop subsystem guide](ui/README.md).

## Contributing

Issues and pull requests are welcome. Before changing code, read [AGENTS.md](AGENTS.md), the [development guide](docs/DEVELOPMENT.md) and the relevant tests. Changes to session, memory or provider protocols need focused regression tests and documentation updates.

Keep test logs, scratch screenshots and debugging copies in a temporary directory. After verification, check each path, remove temporary files created for your change and review `git status --short`. Preserve user data and development dependencies.

Licensed under the [MIT License](LICENSE).
