# Changelog

User-visible changes in each Cleo release. Each version links to its full release notes in [docs/releases](docs/releases/). Releases before v0.8.0 are on [GitHub Releases](https://github.com/StDoses72/Cleo-AI-agent/releases).

## [1.1.2](docs/releases/v1.1.2.md) — 2027-01-02

- Ask Claude Code or Codex to open a browser, preview a local app or check a UI change in the current Cleo workspace.
- Give each session guidance that matches its role and connected tools. Agents can look up earlier decisions, check handoff evidence and choose when to use Swarm.
- Check for disabled or busy Swarm sessions before looking up models or dispatching work.
- Cleo now uses [MITNC-1.0](LICENSE). The [NOTICE](NOTICE) file retains prior MIT notices.

## [1.1.1](docs/releases/v1.1.1.md) — 2026-12-27

- Keep saved app shortcuts across updates. Compatible Mac installations run directly from the same app bundle, and Windows preserves Start menu links.
- Reuse the focused tab for ordinary navigation. Drag a task from the sidebar or use the top-right **+** to keep the current tab.
- Follow subtasks above the message box, compare changed images, and see pull requests in Git Graph.
- Find earlier discussions by phrase or keywords and page through compact results with source references.

## [1.1.0](docs/releases/v1.1.0.md) — 2026-12-24

- Work with sessions and browser pages in one tab strip. Drag to group, replace a pane or swap sides.
- Select page elements, send a box selection as one reference and optionally track changes until you send.
- Browse Git history in the right Inspector with a color legend, merge parents and automatic loading.
- Improve inline demo guidance and keep long Swarm work running across MCP progress replies. Recognize installed Antigravity and Kimi clients.

## [1.0.4](docs/releases/v1.0.4.md) — 2026-12-24

- Steer a running task with images and text from the composer or the queue. Restore both together after a failed submission.
- Keep the project icon visible and put **+** at the far right, immediately after the sliders button.

## [1.0.3](docs/releases/v1.0.3.md) — 2026-12-24

- Open long Codex and Claude conversations faster and calculate usage across the full task in fewer passes.
- Keep queued messages and attachments when a Swarm review interrupts delivery.
- Stop a reply without an extra card and expand repeated errors beside the duration.
- Switch worktrees and branches in the conversation header. Manage projects from the sliders menu in the sidebar.
- Group Swarm batches by turn and let the coordinator cancel individual assignments.

## [1.0.2](docs/releases/v1.0.2.md) — 2026-12-23

- Group conversation tabs by project folder and drag a task to the right edge to work in two panes.
- The main assistant returns once to review a batch of background tasks it delegated. This uses the main model's quota.
- Subtasks stay with the turn that started them. Details lists every batch, newest first.
- On macOS, Cleo repairs Dock shortcuts that point to temporary version folders during updates.

## [1.0.1](docs/releases/v1.0.1.md) — 2026-12-22

- Connect a Google account through Antigravity and see the reported plan and usage windows.
- Swarm workers can start while the main assistant is still working on its own reply.
- Tasks stay in their project when waiting for input. Codex and Claude Code show one question at a time.
- Qwen Code and MiniMax Code show ACP setup instructions. A signed-in Copilot SDK client can use its default model when the catalog is empty.

## [1.0.0](docs/releases/v1.0.0.md) — 2026-12-21

- Kimi Code, Qwen Code, and MiniMax Code connect through ACP, and GLM Coding Plan through the OpenCode SDK.
- Every client's session receives Cleo's memory, Swarm, and computer tools over MCP, so a swarm can mix clients.
- New installations start with the model selection open; existing choices are kept.

## [0.18.0](docs/releases/v0.18.0.md) — 2026-12-20

- Swarms run in the background while you keep chatting in the same conversation, with separate stop controls.
- Coordinators can return follow-up work to the agent that did it, with its history.
- Archive conversations and projects, with undo. Chat conversations became standalone tasks.

## [0.17.1](docs/releases/v0.17.1.md) — 2026-12-18

- Messages, thoughts, and tool calls keep their place while a turn is streaming.

## [0.17.0](docs/releases/v0.17.0.md) — 2026-12-18

- `/swarm` splits a goal between planners, workers, and a verifier. It replaces subtask routing.
- Save a finished swarm as a workflow; fork and compare workflow runs.
- Agents search the native memory and history of Codex and Claude Code.

## [0.16.1](docs/releases/v0.16.1.md) — 2026-12-06

- Handoff briefs carry the last eight turns in full, with an index of earlier ones.
- An installation keeps one runtime after a successful update.

## [0.16.0](docs/releases/v0.16.0.md) — 2026-12-04

- Pull request and issue lists for the repositories behind your projects.
- Usage reports for the last 7, 30, or 90 days.

## [0.15.8](docs/releases/v0.15.8.md) — 2026-12-04

- Steer a running Claude Code turn. Stopping one takes effect at once.

## [0.15.7](docs/releases/v0.15.7.md) — 2026-12-03

- The sidebar lists conversations by when you last sent them a message.

## [0.15.6](docs/releases/v0.15.6.md) — 2026-12-03

- Draft a workflow from a conversation with `/create-workflow`.
- Choose permissions for the next client before switching to it.

## [0.15.5](docs/releases/v0.15.5.md) — 2026-12-03

- Context menu for links in messages. Failed replies show the step where they stopped.

## [0.15.4](docs/releases/v0.15.4.md) — 2026-12-02

- Sessions open while you write the first message, and the workflow library opens at once.
- Codex sessions use the largest context window their model offers.

## [0.15.3](docs/releases/v0.15.3.md) — 2026-12-02

- Codex sessions are released when idle and shared with the Codex app and CLI.

## [0.15.2](docs/releases/v0.15.2.md) — 2026-11-30

- Version switches no longer copy user data, and updates reuse unchanged parts of the runtime.

## [0.15.1](docs/releases/v0.15.1.md) — 2026-11-28

- Drag the scrollbar to any point of a long conversation.
- Steps in a review loop continue their own session across rounds.

## [0.15.0](docs/releases/v0.15.0.md) — 2026-11-28

- Workflows: draw a graph of steps, run it in a conversation, review in loops, and retry from the step that failed.

## [0.14.4](docs/releases/v0.14.4.md) — 2026-11-25

- Stable scrolling through long turns. On macOS, Cleo finds the Claude Code bundled with the Claude desktop app.

## [0.14.3](docs/releases/v0.14.3.md) — 2026-11-23

- Agents choose between the built-in browser, your Chrome or Edge, and the Windows desktop. Websites are approved one at a time.

## [0.14.2](docs/releases/v0.14.2.md) — 2026-11-19

- Faster start and first message. Codex Ultrafast. Gemini through Google Antigravity.

## [0.14.1](docs/releases/v0.14.1.md) — 2026-11-17

- Claude Code replies stream as they are written, and your reading position stays put.

## [0.14.0](docs/releases/v0.14.0.md) — 2026-11-13

- Client, model, and reasoning effort are separate choices. The context ring works the same way for every client and shows account limits.

## [0.13.1](docs/releases/v0.13.1.md) — 2026-11-11

- New interface: one sidebar, a work log per turn, and review, commit, push, and pull request beside the conversation. Tasks can start in a Git worktree.
- Replaces v0.13.0. Local evolution was removed.

## [0.12.2](docs/releases/v0.12.2.md) — 2026-11-01

- Subtask routing with Artificial Analysis benchmarks, and usage by task.

## [0.11.0](docs/releases/v0.11.0.md) — 2026-10-27

- Interface in Simplified Chinese and English.

## [0.10.0](docs/releases/v0.10.0.md) — 2026-10-20

- Storage usage and cleanup in Settings. Tasks without a project folder.
- Follow-up releases: [0.10.1](docs/releases/v0.10.1.md), [0.10.2](docs/releases/v0.10.2.md), [0.10.3](docs/releases/v0.10.3.md).

## [0.9.0](docs/releases/v0.9.0.md) — 2026-10-11

- Conversations are saved incrementally. Cleo stays in the tray after its window closes.

## [0.8.0](docs/releases/v0.8.0.md) — 2026-10-07

- Configuration changes apply without a restart. The terminal interface was removed in favor of the desktop app.
- Follow-up releases: [0.8.1](docs/releases/v0.8.1.md), [0.8.2](docs/releases/v0.8.2.md).
