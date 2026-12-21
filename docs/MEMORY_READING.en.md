# Native memory and history

[Documentation](README.en.md) · [中文](MEMORY_READING.md) · [Task handoff](harness/handoff.en.md)

To revisit an earlier decision from another task, ask “Find the two options we compared yesterday for this project. Summarize the second one and link the discussion.” A client with Cleo MCP support learns which sources are available at startup and decides when to search. Source discovery checks directories. A search reads the relevant records.

## Sources

| Client | Memory | History |
| --- | --- | --- |
| Codex | `memories/**/*.md` | `sessions/**/*.jsonl` and `archived_sessions/**/*.jsonl` |
| Claude Code | `projects/*/memory/**/*.md` and an absolute `autoMemoryDirectory` from native settings | `projects/**/*.jsonl` |

Cleo resolves the same `CODEX_HOME` and `CLAUDE_CONFIG_DIR` as for sign-in. Searches can cover multiple projects and sessions created outside Cleo. Root `AGENTS.md` and `CLAUDE.md` files are identified as guidance. Retrieved history supplies context. Permissions come from the active task.

The session's `cleo` MCP server offers four read-only tools.

| Tool | Result |
| --- | --- |
| `memory_list_sources` | Available sources and read status |
| `memory_browse_source` | A page of files, versions, sizes and project paths. A project filter excludes unknown scopes |
| `memory_search_history` | Matching user and assistant messages, newest files first. Continue with `next_offset` |
| `memory_read_source` | Original text by relative path, version and offset. Refresh the version if the file changes |

A source can contain sensitive tool inputs and outputs. Specify a project when you want to restrict a lookup. Cleo configures these tools for the session and leaves global MCP settings alone.

## What survives a restart

Cleo keeps project and task metadata, native session IDs, run state and handoff records. Code stays in the project directory.

| Record | What Cleo reads |
| --- | --- |
| Tasks using native history | `events.jsonl` holds control records and message references. Cleo resolves Codex and Claude Code text from native files |
| ACP and Antigravity | Clients can resume by native ID. There is no native file reader for these formats. ACP replay may temporarily restore matching messages |
| Tasks using the regular event journal | Cleo reads messages and tool events from its own log. An older task may contain both kinds of record |
| Index and navigation | `memory/sessions.sqlite3` locates tasks. `data/runtime.json` holds navigation. Neither contains a complete transcript |

## Backup and recovery

1. Let active tasks finish. Quit Cleo and clients writing to the same directories. Check the effective [data root](CONFIGURATION.en.md).
2. Preserve configuration, `memory/`, `data/`, skills, workspace and any custom paths. Back up project files, native sessions and memory separately. Protect account data in native directories.
3. Restore the directory structure and check native homes and project paths. Open an older task and verify its text, files and latest handoff before continuing.

**Missing messages.** Check `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and the original files. Interrupted text, replayed messages and tool details visible in a running process may be unavailable after restart. Removing a Cleo task can leave searchable native history in place.

**Older data.** Chat conversations now appear as standalone tasks. Earlier data is backed up under `backups/chat-migration/`. Old preference files, Persona and consolidation settings stay in place. Cleo uses native sources on demand. [Switching program versions](program-versions.en.md) keeps current data.
