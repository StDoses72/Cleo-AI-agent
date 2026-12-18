# Swarm

[中文](swarm.md)

Send a goal with `/swarm` in a development conversation. A swarm has no panel of its own. Its tasks and progress stay in that conversation.

```text
/swarm Review this diff for paging edge cases, permissions and backward compatibility in parallel. Keep the repository unchanged. Rank verified findings and include file locations and reproduction steps.
```

## What runs

A read-only planner gets the goal and recent visible dialogue. It chooses a dependency graph and can assign configured providers. If the planner is unavailable, cannot run read-only, or produces an invalid graph, Cleo uses a worker followed by a verifier. A stop ends the run.

Each worker has its own model session and shares the working directory. The planner is asked to assign one writer per file and order overlapping edits. This is a convention. For isolation start in a separate worktree. Ready tasks run concurrently. An independent verifier checks the artifacts and evidence, can fix defects within scope, and gives the final answer. A completed status records execution. Read the verdict for any remaining issues.

The tasks are listed under the answer as **Subtasks**, each with its role, runtime and status. A failed task shows the reason under its row. Select a row to open that task's conversation. The same conversations are nested under this one in the sidebar.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/swarm/tasks-dark-en.png">
  <img src="assets/swarm/tasks-light-en.png" alt="A sample swarm: three tasks listed as subtasks under the answer, two workers and a verifier, all done" width="100%">
</picture>

## Choose a model and explore the team

The planner receives configured candidates and [local Artificial Analysis evidence](benchmark-routing.md). Coordinators can also call `swarm_reference`. Missing or stale scores never block execution.

Name a harness and model in the command to pin the entire team, including the initial planner, all descendants and the verifier. Retry preserves that choice. Unavailable selections fail visibly. Replace these example IDs with your own.

```text
/swarm {"goal":"Review the diff and verify the evidence","provider":"claude","model":"opus"}
```

- A **planner** can call `run_swarm` to break its assignment down further and report combined evidence. There is no fixed depth limit.
- **Workers** carry out assignments. **Verifiers** check artifacts. Neither receives delegation tools.
- Every task has its own agent ID. Hover over a subtask in the sidebar to see its role and full ID. A planner's own swarm is listed in the planner's conversation. Open it to go down a level.

## Specify a graph

Supply the graph as JSON. Cleo runs it as given, including any review or synthesis steps you specify.

```text
/swarm {"tasks":[{"id":"api","role":"planner","prompt":"Check API compatibility."},{"id":"ui","prompt":"Review error handling in clients."},{"id":"review","role":"verifier","after":["api","ui"],"prompt":"Verify both reports and rank findings."}],"concurrency":2}
```

Each task requires a unique `id` and a `prompt`. Optional fields are `role` (defaults to `worker`), `part`, `after`, `provider`, `model`, and `effort`. Manual graphs default to four slots. Set any positive concurrency up to the number of tasks. Automatic plans use the host CPU count. Provider rates, usage and local resources apply.

Whether agents may start swarms on their own is set per conversation under **Details → Run settings**, with the default in **Settings → Swarm**. The command works either way.

The former AA delegation tools have been removed. Tool-capable coordinators can call `run_swarm`, `swarm_status` and `retry_swarm`. For harnesses without MCP or conversations with automatic Swarm disabled, use the desktop command.

## Resume and reuse

Local checkpoints live under `.routing/swarms/` in the memory directory, scoped to the parent conversation. Reopening the conversation detects a crashed coordinator. A failed task blocks its dependents while independent branches finish. A planner-selected alternate can fall back to the parent provider before work starts. Inspect partial edits or external effects first, then choose **Retry unfinished tasks** at the end of the Subtasks heading. Only the latest swarm can be retried, and completed outputs at this level are kept. Retrying a failed planner starts a new session, so check its conversation for partial work first. Changes are never rolled back by the scheduler.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/swarm/retry-dark-en.png">
  <img src="assets/swarm/retry-light-en.png" alt="A sample swarm that did not finish: the failed verifier shows its reason under the row, and Retry unfinished tasks sits at the end of the heading" width="100%">
</picture>

The scheduler retains about 8,000 characters per reply and shares about 16,000 characters of predecessor excerpts per handoff. Ask workers to identify artifacts and verification commands for large jobs.

Once the latest swarm has finished, **Save as workflow** at the end of the Subtasks heading opens a fresh [editable draft](workflows.en.md) from task instructions and dependencies without another model call. Only this level is converted. A planner becomes a single step. Steps start read-only on the new conversation's provider. The draft omits the separate goal, worker replies and permissions. Review the instructions for one-off details before saving.
