# Cleo architecture

[Documentation](../README.en.md) · [中文](architecture.md) · [Backend guide](backend.md) · [Decision records](../adr/README.md)

Cleo coordinates development tasks locally. The desktop handles projects, input, approvals and review. The Python backend manages tasks and running turns. The selected client calls its model and executes tools. One Cleo task can refer to several native sessions over time.

```mermaid
flowchart TD
    UI["React · CleoClient"] -->|IPC| Main["Electron · preload / main"]
    Main -->|JSONL stdio| RPC["desktop.server · rpc"]
    RPC --> DS["DesktopService"]
    DS --> Runs["RunSupervisor"]
    Runs --> Agent["AgentAdapter · AgentService"]
    Runs --> Team["Swarm · WorkflowRuns"]
    Team --> Agent
    Agent --> Provider["SDK / ACP"]
    Agent --> Store["SessionStore"]
    Provider -. MCP .-> Tools["cleo · cleo_computer"]
    Store --> View["TimelineIndex · projection"]
    View --> RPC
```

## Follow a message

| Stage | Entry point | Responsibility |
| --- | --- | --- |
| Startup | [Composition root](../../cleo/bootstrap/container.py) · [configuration service](../../cleo/config/service.py) | Assemble `ConfigService`, `SessionStore`, `Runtime` and `DesktopService`. Each run binds the configuration snapshot it starts with |
| Request | [Desktop](../../ui/README.md) · [RPC registry](../../cleo/desktop/rpc.py) | React calls Electron through `CleoClient` and preload. The main process exchanges line-delimited JSON with a Python subprocess |
| Turn | [Desktop service](../../cleo/desktop/service.py) · [run supervisor](../../cleo/desktop/runs.py) | `stream_turn` associates a task, directory and run ID. The desktop handles queues, cancellation and approvals |
| Dispatch | [Turn hooks](../../cleo/desktop/turn_hooks.py) · [commands](../../cleo/desktop/commands.py) | Expand skills, computer requests and workflow authoring. Route `/workflow` and `/swarm` to their execution paths |
| Execution | [Agent system](../../cleo/desktop/agent_system.py) · [agent service](../../cleo/harnesses/service.py) | Create or resume a client session, send input and normalize native events |
| Response | [Session store](../../cleo/sessions/store.py) · [timeline](../../cleo/desktop/timeline.py) | Persist run records, project messages, tools, plans and requests, then stream updates back |

The browser preview uses a mock implementation of `CleoClient`. Use it to check layout and interaction. Exercise approvals, files and live sessions through Electron and Python.

## Clients and models

[task_providers](../../cleo/desktop/task_harnesses.py) merges `harnesses.json` entries with built-ins. Saved IDs take precedence. The [factory](../../cleo/integrations/harnesses/factory.py) constructs the implementation. [Capabilities](../../cleo/harnesses/capabilities.py) determine editing, steering, questions, approvals and speed controls. See [client setup](../guide/clients.en.md).

- `AgentAdapter` assembles the service. `AgentService` depends on the `AgentProvider` and `SessionRepository` protocols. The common path includes create, resume, prompt, cancel and close.
- `cleo/integrations/harnesses/` translates SDK and ACP events. Native history, forks and compaction are optional operations. ACP clients load MCP servers when creating or resuming sessions, and GLM registers them in its local OpenCode instance. GLM and Copilot SDK share turn and cancellation logic in [task_sdk.py](../../cleo/integrations/harnesses/task_sdk.py).
- `PermissionBroker` handles approvals and `QuestionBroker` handles client questions. A native completion signal can mark the end of a stage. Claude Code background work can continue after the first `ResultMessage`. See [harness lifecycle](harness-lifecycle.md) (Chinese).
- [Model connections](../reference/model-connections.en.md) supply Cleo's own calls. Each development task selects its client independently.

## Sessions, history and handoff

### Identity and storage

| Identifier or file | Contents |
| --- | --- |
| `space + project + session_id` | Task location. Development uses `productivity`. Older `non_productivity` chats migrate at startup |
| `cwd` | Client working directory, which can be a separate Git worktree |
| `manifest.json` | Task metadata, provider, native ID, runtime options and status |
| `events.jsonl` | Append-only task records. Contents depend on the task's history mode |
| `memory/sessions.sqlite3` | Registry for locating tasks from the sidebar and workspace |
| `data/runtime.json` | Language, projects, recent threads and other navigation state |

[SessionStore](../../cleo/sessions/store.py) checks `native_history` when writing. For native history, [journal](../../cleo/sessions/native.py) preserves control records, usage and message references with digests. Text resolves from live events or native records. Codex and Claude Code have file readers. ACP may replay messages during resume. The regular journal stores the events themselves. A migrated or switched task can contain both types.

`TimelineIndex` uses an in-memory database for native history and can use `.desktop-timeline-v1.sqlite3` for other tasks. Cursors carry an ordering epoch. Locate the current position again after an epoch change. `compact.json` is a derived cache where applicable. Back up both Cleo and native sessions as described in [native memory and history](../guide/history.en.md).

### Switching and editing

1. The [composer](../../ui/src/harness-handoff.ts) keeps a pending choice. After the current turn ends, the next send triggers `switch_harness` and `AgentService.switch_session`.
2. [Context preparation](../../cleo/harnesses/context.py) checks records and prepares a snapshot. The [brief](../../cleo/harnesses/brief.py) selects existing records directly. The inline budget defaults to 48,000 bytes. Longer histories prioritize the last eight turns and shorten large records to stay within a 96,000-byte ceiling. Tool summaries retain outcomes and may excerpt failures.
3. The handoff records preparation, submission and delivery separately. If delivery is unclear, review records and files before retrying. The new client looks up the bound snapshot with `handoff_read` and `handoff_search`.
4. Editing applies to eligible turns after the latest switch. Codex reverts native turns. Claude Code forks before the target message. Files remain in the project.

Releasing a Codex writer lock follows a separate path. When idle, Cleo can release the native thread and synchronize turns added by other clients before sending again. See [ADR 0025](../adr/0025-codex-single-writer-handoff-and-send-stages.md).

## Multi-agent work

| | [Swarm](../guide/swarm.en.md) | [Workflows](../guide/workflows.en.md) |
| --- | --- | --- |
| Input | A goal or dependency graph | A saved graph of steps and edges |
| Execution | [swarm_runs.py](../../cleo/desktop/swarm_runs.py) coordinates planning, workers and verification | [engine.py](../../cleo/workflows/engine.py) evaluates the definition captured at startup. [workflow_runs.py](../../cleo/desktop/workflow_runs.py) runs each step |
| Interaction | A foreground turn and a background graph can run together with separate stop controls. Open workers from the card | Each step has a session. Structured verdicts and lists advance the graph. Human reviews can resume later |
| Recovery | Check existing results before retrying unfinished work | Retry from a failed step or fork eligible read-only steps |

Both record `parent_session_id`. Workers can share a directory. Worktrees provide file isolation. Each child has its own permissions and run state. [ADR 0026](../adr/0026-root-task-harness-lifecycle.md) describes the design for reusing compatible runtimes within a root task.

## MCP and usage

Every session connects to the `cleo` service. `memory_*` reads native sources. `swarm_*` and `task_*` depend on role bindings. `workflow_*` serves workflow nodes. `handoff_*` reads handoff snapshots. [Computer use](../guide/computer-use.en.md) runs through `cleo_computer`. Other MCP clients can start `cleo-memory-mcp` and `cleo-codex-mcp` directly. See [MCP tools](../reference/mcp.en.md).

The composer ring measures input from the latest request against the reported context window, including cache reads and writes. Account usage is fetched when the panel opens. Codex and Claude readings are reused for 60 seconds. The [usage report](../guide/usage.en.md) aggregates usage across tasks.

## Installation and extension

- [Platform paths](../guide/installation.en.md) separate the program and user data. The [version store](version-store.md) (Chinese) covers switching and cleanup.
- To add a client, check the provider protocol, capabilities, factory and picker. For a desktop method, align the Python RPC registry, Electron allowlist, types and client implementations.
- [Development](README.md) lists verification commands. The [backend guide](backend.md) maps common issues to source files and tests. Both are in Chinese.
