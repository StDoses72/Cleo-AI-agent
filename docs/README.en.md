# Cleo documentation

[中文](README.md) · [Project home](../README.md) · [Download Cleo](https://stdoses72.github.io/Cleo-AI-agent/) · [Release history](https://github.com/StDoses72/Cleo-AI-agent/releases)

Cleo brings coding clients into one desktop workspace. Open a project, start a task, then switch clients in the same conversation, review changes or split work across agents.

**New to Cleo?** Start with [your first task](GETTING_STARTED.en.md). Already using Codex or Claude Code? Try [handing a task to another client](harness/handoff.en.md).

## Find a guide

| What you want to do | Guide |
| --- | --- |
| Install Cleo, run the source or locate local data | [Getting started](GETTING_STARTED.en.md) · [Platforms and installers](PLATFORMS.en.md) |
| Choose a signed-in client or compare SDK and ACP options | [Development clients](harness/task-clients.en.md) |
| Configure a model connection, application paths and permissions | [Configuration](CONFIGURATION.en.md) · [Subscription connections](SUBSCRIPTION_CHAT.en.md) |
| Switch clients, steer a turn or edit a message | [Task handoff](harness/handoff.en.md) |
| Delegate a goal to a team, review progress or retry | [Swarm](swarm.en.md) · [Model selection](benchmark-routing.md) and [roles and permissions](routing-permissions.md) (Chinese) |
| Save repeatable steps and run them again | [Workflows](workflows.en.md) |
| Use local skills, a browser or desktop control | [Local skills](local-skills.en.md) · [Computer use (Chinese)](computer-use.md) |
| Find previous work, back up tasks or investigate missing history | [Native memory and history](MEMORY_READING.en.md) |
| Update Cleo, switch versions or recover a failed launch | [Program versions and recovery](program-versions.en.md) |
| Understand task usage and token accounting | [Task token ledger](task-token-ledger.md) |

## Develop Cleo

- [Architecture](ARCHITECTURE.en.md) traces a turn from the desktop through a provider to storage.
- [Development and releases](DEVELOPMENT.md), [backend reading guide](BACKEND_CODE_REVIEW.md) and [desktop subsystem](../ui/README.md) cover setup, tests and packaging. See [repository guidance](../AGENTS.md) before contributing.
- [Harness lifecycle investigation](harness/interactive-lifecycle.md) and [Codex verification](verification-codex-handoff-and-latency.md) cover questions, approvals, background tasks, writer locks and timing.
- [Characterization tests](refactor/CHARACTERIZATION_TESTS.md) and [computer use benchmarks](benchmark-computer-use.md) describe how to reproduce results.
- The [architecture decision index](adr/README.md) tracks the rationale and status of each decision.

The engineering references above are mainly in Chinese. Older [memory designs](CASTMIND_MEMORY_MIGRATION.md), [client research](harness/subscriptions-and-acp.md), [refactoring proposals](refactor/BACKEND_ARCHITECTURE_V2.md) and versioned release notes describe earlier snapshots. For current recovery instructions see [native memory and history](MEMORY_READING.en.md).
