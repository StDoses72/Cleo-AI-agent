# Memory and history

[Documentation](../README.en.md) · [简体中文](history.md)

Agents can search the memory and conversations that Codex and Claude Code keep on your machine, including those held outside Cleo. Just ask:

> Find the two approaches we compared yesterday and continue with the second.

An agent learns which sources exist when its session starts, and decides when to search. Every built-in client has these tools, so Kimi Code, for example, can look up what you discussed with Codex.

## What is searched

| Source | Memory | Conversations |
| --- | --- | --- |
| Codex | `memories/**/*.md` | `sessions/**/*.jsonl`, `archived_sessions/**/*.jsonl` |
| Claude Code | `projects/*/memory/**/*.md`, `autoMemoryDirectory` from settings | `projects/**/*.jsonl` |

Paths are relative to `~/.codex` and `~/.claude`, or to `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. Searching is read-only and covers all projects by default; name the project in your request to narrow it. See [MCP tools](../reference/mcp.en.md#memory-and-history) for the tools.

For example, ask “How did I build the Docker image for the course project?” The agent can search for `docker build` alongside the course name and target platform. Cleo returns excerpts and metadata-only references to relevant sessions, even when different messages contain different keywords. To confirm that a command succeeded, the agent can inspect the original call and result at the referenced location.

Search tries to exclude the current native session by default. Ask to include it to find something you just said. Logs kept only in a project folder require a separate check.

## Where conversations are stored

| Content | Location |
| --- | --- |
| Codex and Claude Code message text | The client's native directory; Cleo reads it by reference |
| Tasks, titles, run state, handoff records | `memory/` in the Cleo data directory |
| Interface state, workflows, tool output | `data/` in the Cleo data directory |
| Configuration and API keys | `config/` in the Cleo data directory |
| Code | Your project directory |

ACP and Antigravity sessions are stored by their clients, and Cleo continues them by session ID. See [Installation](installation.en.md) for the data directory.

## Archive

Right-click a conversation to archive it. Hover over a project and use **+** at the far right to start a task, or the sliders button immediately to its left to archive or remove the project. You can undo an archive immediately, or restore or delete an archived item under **Settings → Archived**.

## Back up and restore

1. Wait for tasks to finish, then quit Cleo and any client that uses the same directories.
2. Back up the Cleo data directory, the clients' native directories, and your project code. The native directories contain account credentials, so store the backup safely.
3. Restore the same directory layout in the new environment and open an old task to check its content.

If messages show as unavailable, check that `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, and the native records are where they were. Old Chat conversations are now standalone tasks, with the original data backed up in `backups/chat-migration/`.
