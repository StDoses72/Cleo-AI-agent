# Swarm

[中文](swarm.md) · [Documentation](README.en.md)

Send a goal with `/swarm` in a task. Follow the team’s progress and inspect individual subtasks on the card in the same conversation.

```text
/swarm Review this diff for paging edge cases, permissions and backward compatibility in parallel. Keep the repository unchanged. Rank verified findings and include file locations and reproduction steps.
```

## Background work and steering

After sending `/swarm`, continue chatting in the original conversation. When the desktop coordinator calls `swarm_start`, the graph starts after the current reply by default. Use `background=false` when the coordinator needs the result within that turn. Each conversation supports one background graph alongside one foreground turn. Put parallel assignments in the same graph.

The composer's stop button ends the foreground reply. The stop button next to Swarm progress ends the background graph. Steer in the main conversation to guide the foreground reply. To guide a direct worker, open its conversation from the task card. The harness takes the instruction during the turn if supported, otherwise on the next turn. Quitting the desktop backend interrupts background work.

## What runs

A read-only planner gets the goal and recent visible dialogue. It chooses a dependency graph and can assign configured providers. If the planner is unavailable, cannot run read-only, or produces an invalid graph, Cleo uses a worker followed by a verifier. A stop ends the run.

Each new worker has its own model session and shares the working directory. The planner is asked to assign one writer per file and order overlapping edits. This is a convention. For isolation start in a separate worktree. Ready tasks run concurrently. An independent verifier checks the artifacts and evidence, can fix defects within scope, and gives the final answer. A completed status records execution. Read the verdict for any remaining issues.

Each swarm is a **Subtasks** card at the turn that started it. Earlier swarms keep their own cards in place. The heading shows the count done and the state. The card is open while tasks run or remain unfinished, and folds once all are done. Each row has the state, part, role, runtime and model. A failed task shows the reason under its row. Select a row to open that task's conversation. While a swarm runs, one line above the composer shows its progress and leads back to the card.

Subtasks are not listed in the sidebar. Open them from the card. The conversation's row in the sidebar counts the subtasks still running. When a subtask waits for an approval or an answer, the conversation appears under **Needs you** and opens that subtask.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/swarm/tasks-dark-en.png">
  <img src="assets/swarm/tasks-light-en.png" alt="A sample swarm: the Subtasks card under the message that started it, two workers and a verifier all done, and Save as workflow at the end of the heading" width="100%">
</picture>

## Choose a model and explore the team

The planner receives configured candidates and [local Artificial Analysis evidence](benchmark-routing.md). Coordinators can also call `swarm_runtime_options`. Missing or stale scores never block execution.

Name a harness and model in the command to pin the entire team, including the initial planner, all descendants and the verifier. Retry preserves that choice. Unavailable selections fail visibly. Replace these example IDs with your own.

```text
/swarm {"goal":"Review the diff and verify the evidence","provider":"claude","model":"opus"}
```

- A **planner** can call `swarm_start` to break its assignment down further and report combined evidence. There is no fixed depth limit.
- **Workers** carry out assignments. **Verifiers** check artifacts. Neither receives delegation tools.
- Each agent has a stable ID and conversation. A planner's own swarm is a card in the planner's conversation. Open it to go down a level.

## Specify a graph

Supply the graph as JSON. Cleo runs it as given, including any review or synthesis steps you specify.

```text
/swarm {"tasks":[{"id":"api","role":"planner","prompt":"Check API compatibility."},{"id":"ui","prompt":"Review error handling in clients."},{"id":"review","role":"verifier","after":["api","ui"],"prompt":"Verify both reports and rank findings."}],"concurrency":2}
```

Each task requires a unique `id` and a `prompt`. Optional fields are `role` (defaults to `worker`), `part`, `after`, `provider`, `model`, `effort`, and `resume_agent_id`. Manual graphs default to four slots. Set any positive concurrency up to the number of tasks. Automatic plans use the host CPU count. Provider rates, usage and local resources apply.

Whether agents may start swarms on their own is set per task under **Details → Run settings**, with the default in **Settings → Swarm**. The command works either way.

Tool-capable coordinators call `swarm_start`, `swarm_status` and `swarm_retry` on Cleo's MCP server, `cleo`. Calls recorded under earlier names such as `run_swarm` still show as swarms in old conversations. For harnesses without MCP or tasks with automatic Swarm disabled, use the desktop command.

## Resume and reuse

For a second review, ask the coordinator to return to the original reviewer. For related work it can send a new assignment to the previous owner. When a plan returns work to a team with one matching verifier, Cleo also resumes that verifier unless the plan specifies another reviewer or a fresh review.

For an explicit graph, copy an `agentId` from a previous result into the new task's `resume_agent_id` and keep its `role`. The task `id` can change. The coordinator can look up recent agents in `swarm_runtime_options`. Each agent can take one assignment per graph within the same conversation, project, directory and tracked goal. A requested continuation requires the original session and runtime. Each turn uses the parent's current permissions. Workflow drafts leave session bindings behind.

Local checkpoints live under `.routing/swarms/` in the memory directory, scoped to the parent conversation. Reopening the conversation detects a crashed coordinator. A failed task blocks its dependents while independent branches finish. A planner-selected alternate can fall back to the parent provider before work starts. Inspect partial edits or external effects first, then choose **Retry** at the end of the card's heading. It appears when the conversation is idle, and completed outputs at this level are kept. Retry resumes an existing child thread when one was started. Check for partial work first. Changes are never rolled back by the scheduler.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/swarm/retry-dark-en.png">
  <img src="assets/swarm/retry-light-en.png" alt="A sample swarm that did not finish: the heading reads Failed, a failed worker shows its reason under the row, the verifier did not run, and Retry sits at the end of the heading" width="100%">
</picture>

The scheduler retains about 8,000 characters per reply and shares about 16,000 characters of predecessor excerpts per handoff. Ask workers to identify artifacts and verification commands for large jobs.

Once a swarm has finished, **Save as workflow** at the end of the card's heading opens a fresh [editable draft](workflows.en.md) from task instructions and dependencies without another model call. Only this level is converted. A planner becomes a single step. Steps start read-only on the new conversation's provider. The draft omits the separate goal, worker replies and permissions. Review the instructions for one-off details before saving.
