# Swarm

[中文](swarm.md)

Send a goal in a development conversation or open **Swarm** in the inspector.

```text
/swarm Review this diff for paging edge cases, permissions and backward compatibility in parallel. Keep the repository unchanged. Rank verified findings and include file locations and reproduction steps.
```

## What runs

A read-only planner gets the goal and recent visible dialogue. It chooses a dependency graph and can assign configured providers. If the planner is unavailable, cannot run read-only, or produces an invalid graph, Cleo uses a worker followed by a verifier. A stop ends the run.

Each worker has its own model session and shares the working directory. The planner is asked to assign one writer per file and order overlapping edits. This is a convention. For isolation start in a separate worktree. Ready tasks run concurrently. An independent verifier checks the artifacts and evidence, can fix defects within scope, and gives the final answer. A completed status records execution. Read the verdict for any remaining issues.

Select a stage to filter the board by dependency depth. Select it again to see all tasks. Open a task's conversation for details. Use the history menu for older runs.

## Specify a graph

Expand the manual editor or supply JSON. Cleo runs the graph as given, including any review or synthesis steps you specify.

```text
/swarm {"tasks":[{"id":"api","prompt":"Check API compatibility."},{"id":"ui","prompt":"Review error handling in clients."},{"id":"review","after":["api","ui"],"prompt":"Verify both reports and rank findings."}],"concurrency":2}
```

Each task requires a unique `id` and a `prompt`. Optional fields are `part`, `after`, `provider`, `model`, and `effort`. Manual graphs default to four slots. Set any positive concurrency up to the number of tasks. Automatic plans use the host CPU count. Provider rates, usage and local resources apply.

Tool-capable parent sessions can call `run_swarm`, `swarm_status`, and `retry_swarm` independently of the old benchmark router. Workers cannot recursively dispatch. Legacy tools remain available for existing clients. For providers without MCP, use the desktop command.

## Resume and reuse

Local checkpoints live under `.routing/swarms/` in the memory directory, scoped to the parent conversation. Reopening the board detects a crashed coordinator. A failed task blocks its dependents while independent branches finish. A planner-selected alternate can fall back to the parent provider before work starts. Inspect partial edits or external effects before retrying. Retry retains completed outputs. Changes are never rolled back by the scheduler.

The board shows redacted previews. The scheduler retains about 8,000 characters per reply and shares about 16,000 characters of predecessor excerpts per handoff. Ask workers to identify artifacts and verification commands for large jobs.

**Save as workflow** opens a fresh [editable draft](workflows.en.md) from task instructions and dependencies without another model call. Steps start read-only on the new conversation's provider. The draft omits the separate goal, worker replies and permissions. Review the instructions for one-off details before saving.
