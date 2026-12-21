# MCP tools

[Documentation](../README.en.md) · [简体中文](mcp.md)

Cleo starts a local MCP server named `cleo` for every session, with the tools the task needs. A separate server, `cleo_computer`, provides computer use. Both exist only inside Cleo's sessions, and your clients' global MCP configuration stays as it is.

## Memory and history

Read-only, in every session. See [Memory and history](../guide/history.en.md) for how to use them.

| Tool | Purpose |
| --- | --- |
| `memory_list_sources` | List available sources and their read status |
| `memory_browse_source` | List files with version, size, and project path, in pages |
| `memory_search_history` | Search user messages and replies from newest to oldest; page with `next_offset` |
| `memory_read_source` | Read the original text by path, version, and offset |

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
