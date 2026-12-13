<div align="center">

<img src="ui/public/cleo-256.png" alt="Cleo" width="88">

# Cleo

**Every agent. One workspace.**

Run Codex, Claude Code, Gemini and ACP agents from one desktop app,<br>
with shared sessions, memory, workflows and subtask routing across them.

[![Release](https://img.shields.io/github/v/release/StDoses72/Cleo-AI-agent?label=release&color=222225)](https://github.com/StDoses72/Cleo-AI-agent/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-222225)](docs/PLATFORMS.en.md)
[![License](https://img.shields.io/github/license/StDoses72/Cleo-AI-agent?color=222225)](LICENSE)

[**Download**](https://stdoses72.github.io/Cleo-AI-agent/) · [Documentation](docs/README.en.md) · [Architecture](docs/ARCHITECTURE.en.md) · [Releases](https://github.com/StDoses72/Cleo-AI-agent/releases) · [中文](README.zh-CN.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/task-dark-en.png">
  <img src="docs/assets/readme/task-light-en.png" alt="A development task in Cleo: the conversation, two subtasks delegated to Claude and Codex, and the diff with commit, push and pull request beside it" width="100%">
</picture>

<p align="center"><sub>Screenshots show Cleo's demo mode with sample data, and follow your GitHub theme.</sub></p>

> Current version: [v0.16.1](https://github.com/StDoses72/Cleo-AI-agent/releases/tag/v0.16.1) · [Download the desktop app](https://stdoses72.github.io/Cleo-AI-agent/)

## Why Cleo

Each coding agent keeps its own history, permissions and project context, and a general assistant knows none of them. Cleo is a product layer over the agents you already use:

- **One workspace.** Development tasks and general chat share one sidebar and one search.
- **Your harnesses, your accounts.** Cleo drives the native Codex, Claude and Gemini clients with the logins and session folders they already have. No Cleo account, no hosted service.
- **Agents that work together.** A task can change harness partway and keep its history, delegate subtasks to another harness, or run as a workflow whose steps are separate agents.
- **Local and auditable.** Sessions, memory, configuration and tool logs are files on your machine.

## What you get

### Every harness in one composer

Pick a harness, then one of its models, from one menu. Reasoning effort, speed and permissions sit beside it and are saved per conversation. A harness that is not installed or signed in stays in the list, marked as not connected.

| Harness | Connection |
| --- | --- |
| **Codex** | Codex SDK and CLI. Shares the native login, configuration and sessions (`CODEX_HOME` or `~/.codex`). |
| **Claude Code** | Claude Agent SDK. Shares the native login, configuration and sessions (`CLAUDE_CONFIG_DIR` or `~/.claude`). |
| **Gemini** | Antigravity CLI for a Google AI Pro or Ultra subscription, Antigravity SDK for an API key or Google Cloud. |
| **ACP agents** | Presets for OpenCode, Gemini CLI, Copilot and Grok. Any other Agent Client Protocol agent through `harnesses.json`. |

General chat runs on any model you configure: an API provider, or a subscription signed in through its official CLI.

### Switch harness mid-task

Choose another harness in a development task and it takes over with the next message, once the running turn has finished. It starts from a brief of the conversation so far: the requests and replies of the last eight turns in full, tool calls with their outcomes, and a list of earlier requests. For anything else it reads the original records through a read-only MCP server. Only messages sent after the latest switch can be edited.

### Subtask routing

With routing on, the conversation's model stays the coordinator and delegates subtasks to the other harnesses you have connected. Subtasks appear under their task in the sidebar, each with its own conversation, and a ledger shows what every model spent. See [subtask routing](docs/benchmark-routing.md) (Chinese).

### Swarm

Type `/swarm` and a goal in a development conversation. Cleo plans the work, runs independent steps in parallel and verifies the result in a separate session. Open worker threads, retry unfinished work or [turn the run into an editable workflow](docs/swarm.en.md) from the inspector.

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

### Memory you can read

Preferences are kept per project as Markdown, with every change recorded in an embedded Git history. Each turn shows which preferences the agent was given. Work facts are not summarized into memory: agents look them up in the original sessions, across projects, through Cleo's memory MCP server. Background consolidation is off until you turn it on.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/memory-dark-en.png">
    <img src="docs/assets/readme/memory-light-en.png" alt="A message with its attachments and the two saved preferences the agent was given before the turn" width="640">
  </picture>
</p>

### Review and ship

The Changes tab holds the diff for each turn and for the workspace. Comment on lines and send the comments to the agent as one message, revert a file or a hunk, then commit, push and open a pull request (through the GitHub CLI) without leaving the conversation. A task can also work in its own Git worktree.

The sidebar footer opens the pull requests and the issues of the repositories behind your projects, read through the GitHub CLI you are signed in to. Open pull requests are grouped by what happens next: your review, your fix, ready to merge, waiting on review. Issues filter by state and label. Either can be handed to a new task with its first message written, and an issue shows the conversation started for it and the pull requests that close it.

### Computer use

The agent picks its target per task: a built-in browser kept separate for each conversation, your own Chrome or Edge through the Cleo extension (background tabs, approval per site), or the local Windows desktop. See [computer use](docs/computer-use.md) (Chinese).

### And the details

- **Context and usage.** A ring beside the send button measures context the same way for every harness. Its panel lists the Codex or Claude account's usage windows and reset times. The usage window in the sidebar footer sums what tasks consumed over 7, 30 or 90 days from their token ledgers: tokens per day, by model and by task, with reference USD where prices are known.
- **Queue and steer.** Messages sent while a turn runs wait in a queue. Steer one into the running turn, or let it send next.
- **Edit to rewind.** Edit an earlier message to take the conversation back to that point and resend.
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

The installer downloads the program and a tested dependency snapshot, and verifies both before the first launch. macOS packages use development signing and are not notarized by Apple. Download scripts with SHA-256 verification, data locations and signing details are in [platforms and installation](docs/PLATFORMS.en.md).

On first launch:

1. Open **Settings → Model connections** and add a connection: an API provider with a key, or a subscription signed in through its CLI.
2. For development tasks, pick a folder and a harness in the composer. Codex and Claude use the login their own clients already have.

API keys are written only to local configuration and are never returned in plaintext by the desktop read API. Continue with [getting started](docs/GETTING_STARTED.en.md).

## Run from source

You need Python 3.12 and Node.js (CI uses 24).

macOS and Linux:

```bash
git clone https://github.com/StDoses72/Cleo-AI-agent.git
cd Cleo-AI-agent
python3.12 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
mkdir -p config
cp cleo/config/templates/cleo.example.json config/cleo.json
cp cleo/config/templates/harnesses.example.json config/harnesses.json
cd ui && npm install && npm start
```

Windows PowerShell:

```powershell
git clone https://github.com/StDoses72/Cleo-AI-agent.git
Set-Location Cleo-AI-agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".[dev]"
New-Item -ItemType Directory -Force config | Out-Null
Copy-Item cleo\config\templates\cleo.example.json config\cleo.json
Copy-Item cleo\config\templates\harnesses.example.json config\harnesses.json
Set-Location ui; npm install; npm start
```

Add at least one working model profile to `config/cleo.json` before starting. `npm start` builds the interface and launches Electron, which starts the Python backend (`python -m cleo.desktop.server`) from the checkout. Keep the virtual environment active, or point `CLEO_PYTHON` at its interpreter. The chat agent's browser tools also need `npm install -g agent-browser@0.33.1`.

Cleo has no terminal CLI: the backend is reached through the desktop app and the MCP entry points.

## How it works

```mermaid
flowchart TB
  UI["Cleo Desktop<br/>Electron · React"] -- "JSONL over stdio" --> SVC["Desktop service<br/>Python, on your machine"]
  SVC --> CHAT["Chat agent<br/>Deep Agents + the model you configure"]
  SVC --> WF["Workflow orchestrator<br/>one child session per step"]
  SVC --> RT["Subtask routing<br/>delegated child sessions"]
  SVC --> AD["Harness adapter"]
  WF --> AD
  RT --> AD
  AD --> H["Codex · Claude · Antigravity SDK · ACP agents"]
  CHAT --> ST[("Session store<br/>events.jsonl + rebuildable indexes")]
  AD --> ST
  ST --> DR["DreamAgent<br/>consolidation"]
  DR --> MEM["Project preferences<br/>Markdown + embedded Git"]
```

Four rules define the system:

1. `events.jsonl` is the session source of truth. Manifests, compact views, SQLite and Markdown are projections that can be rebuilt.
2. Every session and memory record belongs to `space + project + session_id`.
3. Provider-native output is translated into canonical Cleo events before storage.
4. Automatic memory never edits `AGENTS.md`, grants permissions, or creates skills.

Harnesses reach Cleo's memory, routing, workflow and computer-use tools through MCP servers that Cleo starts for them. Two are also installed as commands for other clients:

| Command | Tools |
| --- | --- |
| `cleo-codex-mcp` | `codex` and `codex-reply`: run and continue a Codex turn |
| `cleo-memory-mcp` | Read-only search over Cleo's sessions and project preferences |

See the [architecture guide](docs/ARCHITECTURE.en.md) for components and data flow, and the [decision records](docs/adr/README.md) (Chinese) for why each boundary is where it is.

## Data, privacy and security

Local-first does not mean offline:

- Configuration, sessions, memory, runtime state and tool audits are stored on your machine.
- Prompts, attachments and tool context go to the model or harness provider you select, under that service's policies.
- Browser tools can reach the network. Localhost, private networks, link-local addresses and cloud metadata endpoints are denied by default.
- The shell tool and coding harnesses can run commands and change files, within `cleo.json`, `harnesses.json` and the provider's sandbox and approval settings.
- `config/cleo.json` holds API keys. Do not commit or share it.

Review [configuration and security boundaries](docs/CONFIGURATION.en.md) before deploying.

## Repository map

```text
Cleo-AI-agent/
├── cleo/        Python backend: agents, desktop service, sessions, memory, harnesses, routing, workflows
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
| Configure models, harnesses and limits | [Configuration and security](docs/CONFIGURATION.en.md) |
| Build and run workflows | [Workflows](docs/workflows.en.md) |
| Use skills, updates and recovery | [Local skills](docs/local-skills.en.md) · [Program versions and recovery](docs/program-versions.en.md) |
| Understand the system | [Architecture](docs/ARCHITECTURE.en.md) · [Decision records](docs/adr/README.md) (Chinese) |
| Contribute | [Development and releases](docs/DEVELOPMENT.md) (Chinese) · [Desktop subsystem](ui/README.md) (Chinese) |
| See what changed | [Release notes for v0.16.1](docs/release-notes-v0.16.1.md) |

The [documentation index](docs/README.en.md) lists everything. The main guides are in Chinese and English; development references and research notes keep their original language.

## Development

```bash
pip install -e ".[dev]"
ruff check cleo tests
pytest -q

cd ui
npm install
npm run typecheck
npm run test:backend
npm run smoke
```

`python scripts/update_project.py --local-resolver` refreshes dependency locks and upgrades development dependencies in an existing `.venv`; `--check` leaves the environment unchanged. On the target OS and architecture, `npm run package:portable` in `ui/` builds the full release into `release/`. See the [development guide](docs/DEVELOPMENT.md) and the [desktop subsystem guide](ui/README.md).

## Contributing

Issues and pull requests are welcome. Before changing code, read [AGENTS.md](AGENTS.md), the [development guide](docs/DEVELOPMENT.md) and the relevant tests. Changes to session, memory or provider protocols need focused regression tests and documentation updates.

Finishing a task includes cleaning up after it. Keep test, debug and build scratch files in one temporary directory, and remove them once the work is verified: temporary data, logs, screenshots, patch copies and backup directories. Leave only the requested deliverables, and use Git rather than extra copies for versions. Check each deletion target first: never remove user data, real repositories, development dependencies or anything in use. Recheck Git status at the end and report whatever could not be cleaned up.

Licensed under the [MIT License](LICENSE).
