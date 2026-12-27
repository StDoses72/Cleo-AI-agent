# MCP tools

[Documentation](../README.en.md) · [简体中文](mcp.md)

Cleo starts a local MCP server named `cleo` for every session, with the tools the task needs. A separate server, `cleo_computer`, provides computer use. Both exist only inside Cleo's sessions, and your clients' global MCP configuration stays as it is.

## Memory and history

Read-only, in every session. See [Memory and history](../guide/history.en.md) for how to use them.

| Tool | Purpose |
| --- | --- |
| `memory_list_sources` | List available sources and their read status |
| `memory_browse_source` | List files with version, size, and project path, in pages |
| `memory_search_history` | Find messages and sessions by phrase and keywords |
| `memory_read_source` | Read the original text by path, version, and offset |

### History search

```json
{"query":"docker build","keywords":["docker","amd64","course-project"]}
```

Provide a literal phrase in `query`, distinct terms in `keywords`, or both. Matching ignores case. Optional filters are `source` (`codex` or `claude`), `role` (`user` or `assistant`), and an exact `project_path`. The bound native session is excluded by default. An unknown binding returns `current_session: "unbound"`. Set `exclude_current_session: false` to include this session.

- `exact_matches` contains phrase matches. `keyword_matches` contains other messages matching at least two distinct terms, or the sole term if only one was supplied.
- `conversations` contains metadata only. Terms can occur across messages, titles and working directories. Join `session_ref` to `ref` within each page. A message's `file` overrides its session's transcript path. Cleo includes `cwd` only when the working directory supplies a match missing from the title and message text.
- Inspect the original record using `file` and `line`. Line numbers start at 1. `matched_lines` lists up to five relevant lines in the session file. `timestamp` preserves the message time when available. Search still uses titles and keywords internally. Results omit titles, lists of matched terms and message indices. Search again if a file changes.
- `limit` defaults to 5 per group. Messages always include their session references. Each excerpt is limited to 200 tokens. `token_budget` defaults to 2,000 (range 512–5,000) for compact JSON with o200k_base. Without a local vocabulary, Cleo conservatively counts UTF-8 bytes and skips downloads.
- `totals` counts hits before pagination. Repeat the search with `next_cursor` as `cursor`. Restart on `stale`.
- Only requests with a `cursor` reuse ranked results. Cleo checks the matched files when paging and returns `stale` if one changes or disappears. Search without a cursor to include new sessions.
- Each MCP session caches up to three searches in memory with a combined 2 MiB limit. The last page or 120 seconds of inactivity releases the entry. When full, the cache evicts the least recently used results first. Single-page, partial and oversized results skip the cache. After eviction or restart, Cleo repeats the search and verifies the cursor.
- Pass `keywords: []` for compact phrase-only results. Omitting `keywords` also returns the legacy `matches` array and supports `source_id`, `offset` and `next_offset`. For `memory_read_source`, use the legacy match's `entry`, `version` and byte `offset`.

## Swarm

For main conversations and planners.

| Tool | Purpose |
| --- | --- |
| `swarm_runtime_options` | See candidate models, benchmark references, and recent members |
| `swarm_start` | Submit a task graph. Runs in the background by default; `background=false` waits for the result |
| `swarm_status` | Check progress |
| `swarm_retry` | Retry unfinished tasks |
| `task_set_title` | Name the current goal; main conversations only |

## Workflows

| Tool | For |
| --- | --- |
| `workflow_submit_verdict` | Review steps, to return pass or revise |
| `workflow_submit_items` | Steps that produce a list |

## Handoffs

| Tool | Purpose |
| --- | --- |
| `handoff_read` | Read the handoff snapshot |
| `handoff_search` | Search the snapshot |

## Standalone commands

With Cleo's Python package installed, other MCP clients can start these two stdio servers directly.

| Command | Tools |
| --- | --- |
| `cleo-codex-mcp` | `codex` runs a Codex turn and `codex-reply` continues it |
| `cleo-memory-mcp` | The four `memory_*` tools above |

```json
{
  "mcpServers": {
    "cleo-memory": {
      "command": "cleo-memory-mcp",
      "args": ["--memory-root", "/path/to/Cleo/memory"]
    }
  }
}
```

`cleo-memory-mcp` also accepts `--codex-home` and `--claude-home`.
