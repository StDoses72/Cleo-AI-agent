# Cleo documentation

[中文](README.md) | [Project overview](../README.md)

Guides for installing, configuring, and using Cleo Desktop. Guides marked (Chinese) have no English edition yet.

## Use Cleo

1. [Getting started](GETTING_STARTED.en.md): install Cleo, configure a model, and start a conversation.
2. [Platforms and installation](PLATFORMS.en.md): packages, data locations, and updates on Windows, macOS, and Linux.
3. [Configuration](CONFIGURATION.en.md): model profiles, development harnesses, tools, and local data.
4. [Subscription sign-in and DreamAgent (Chinese)](SUBSCRIPTION_CHAT.md): model connections signed in through an official CLI.
5. [Workflows](workflows.en.md): build a workflow on the canvas or with `/create-workflow`, run it with `/workflow`, and handle review loops, retries, and resuming.
6. Use [Swarm](swarm.en.md) to split work, inspect nested teams and verify results. See [model guidance and AA](benchmark-routing.md) and [roles and permissions](routing-permissions.md) (Chinese).
7. [Computer use (Chinese)](computer-use.md): the three targets the agent chooses from per task: the per-conversation built-in browser, your own browser through the Cleo extension, and local computer control.
8. [Local skills](local-skills.en.md): discover and invoke skills in development sessions.
9. [Program versions and recovery](program-versions.en.md): update, switch versions, roll back a failed start, and reach the recovery entry.
10. [Release notes for v0.17.0](release-notes-v0.17.0.md); earlier versions are in `release-notes-v*.md`.

## Understand and develop the project

- [Architecture](ARCHITECTURE.en.md): components, sessions, harnesses, and memory flows.
- [Task token ledger](task-token-ledger.md): task boundaries, token attribution, and the dollar reference.
- [Development and releases (Chinese)](DEVELOPMENT.md): setup, checks, packaging, and dependency management.
- [Desktop subsystem (Chinese)](../ui/README.md): Electron, React, and IPC.
- [Repository guidance](../AGENTS.md): contribution rules.
- [Memory design record (Chinese)](CASTMIND_MEMORY_MIGRATION.md): design history and decisions.
- [Harness questions and turn lifecycle (Chinese)](harness/interactive-lifecycle.md): the native question, approval, turn-end, and background-task protocols of Claude, Codex, and ACP; how Cleo adapts them; and the assessment of a per-harness adapter layer.

## Architecture decision records

Decisions that change the architecture, data model, or a user-visible behaviour boundary are recorded under `docs/adr/` (Chinese). Each record explains why the option was chosen, what was rejected, and which limits remain. The full list with statuses is kept in one place, the [ADR index](adr/README.md); it currently runs from 0001 to 0026. By topic:

| Topic | Records |
| --- | --- |
| Session and harness lifecycle | [0004](adr/0004-claude-turn-and-background-task-lifecycle.md) · [0012](adr/0012-claude-notices-read-inside-a-running-turn.md) · [0015](adr/0015-start-and-send-without-waiting-on-harness-imports.md) · [0025](adr/0025-codex-single-writer-handoff-and-send-stages.md) · [0026](adr/0026-root-task-harness-lifecycle.md) |
| Harness integration and models | [0005](adr/0005-single-codex-cli-distribution.md) · [0014](adr/0014-codex-speed-from-the-model-catalog.md) · [0016](adr/0016-antigravity-sdk-and-cli-harnesses.md) |
| Multi-agent work and workflows | [0007](adr/0007-orchestration-layer-and-in-node-delegation.md) · [0021](adr/0021-workflow-execution-semantics.md) |
| Memory and projects | [0001](adr/0001-retry-failed-memory-sources.md) · [0002](adr/0002-move-conversation-into-project.md) |
| Computer use | [0003](adr/0003-per-conversation-built-in-browser.md) · [0017](adr/0017-agent-chosen-computer-modes.md) |
| Desktop UI and reading | [0008](adr/0008-single-sidebar-flat-ui-and-review-loop.md) · [0011](adr/0011-one-context-measure-and-on-demand-account-usage.md) · [0013](adr/0013-reading-position-is-the-readers.md) · [0018](adr/0018-history-pages-follow-the-reader.md) · [0019](adr/0019-open-a-conversation-without-its-task-usage.md) · [0020](adr/0020-a-turn-takes-distance-and-a-page-is-judged-on-arrival.md) |
| Startup, versions, and runtimes | [0006](adr/0006-online-runtime-ownership-and-retirement.md) · [0009](adr/0009-remove-local-evolution.md) · [0010](adr/0010-startup-cost-independent-of-history.md) · [0022](adr/0022-switch-versions-without-copying-user-data.md) · [0023](adr/0023-reuse-unchanged-runtime-layers.md) · [0024](adr/0024-reclaim-unknown-runtimes-on-confirmation.md) |

The main usage guides have Chinese and English editions. Research notes and internal development references retain their original language.
