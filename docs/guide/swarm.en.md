# Swarm

[Documentation](../README.en.md) · [简体中文](swarm.md)

A swarm divides one goal between several agents: a planner splits the work, workers run in parallel, and a verifier checks the results and gives the final answer.

```text
/swarm Review this diff for pagination boundaries, permissions, and backward compatibility, each separately. Only review the code. Sort findings by impact, with file locations and evidence.
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/swarm/tasks-dark-en.png">
  <img src="../assets/swarm/tasks-light-en.png" alt="A swarm: the subtasks card under the message that started it, with two workers and a verifier completed and Save as workflow in the header" width="100%">
</picture>

## How it runs

1. The planner reads the goal and the recent conversation in a read-only session, writes a plan with dependencies, and chooses a client and model for each task.
2. Independent tasks start together, each in its own session. A task starts as soon as everything it depends on is done.
3. The verifier checks the actual output, fixes omissions within scope, and gives the conclusion.

While subtasks run, the bar above the message box shows the current work and a completion count. Select the arrow to expand the list. Tasks waiting for your approval or answer appear first. Select a row with an arrow to open its conversation. Press Esc to collapse the list. Select the summary to jump to the original task card. If the card is outside the loaded history, Cleo opens **Details**.

Batches launched in the same turn share a **Subtasks** card and a progress count in that turn. **Details** lists all subtasks in this conversation, most recent batch first. Expand a batch to see the original assignment order. Select a row to open its session. Older tasks with no known starting turn appear only in **Details**.

Workers share the project directory; the planner assigns an owner to each file and orders the work. To keep the whole swarm apart from your current directory, start the task in a [separate worktree](review.en.md#work-in-a-separate-worktree).

## Keep talking while it runs

Each conversation runs one swarm at a time. When the main assistant delegates, workers can start before the assistant finishes its reply. For example, ask “Handle the backend while Opus builds the frontend.” You can steer the assistant while it works. Once it finishes replying, you can keep chatting while workers finish. Results appear on the turn that started the work.

Stopping the original turn before the main reply ends also stops the workers it launched. Once that reply ends, you can stop subsequent replies and the background swarm independently.

When an assistant-dispatched background batch finishes, including a batch with failures, Cleo starts one review turn in the original session. This uses the main assistant's model quota. If you are chatting, the review waits for the current reply. Cancellation, a client switch, or a change to the tracked goal suppresses the review. The review cannot delegate again.

To drop one unfinished assignment, tell the main assistant which one to cancel. The coordinator can use `swarm_cancel` with the batch and task IDs. Cleo removes that task and its dependants from the batch. Independent work can continue, and Cleo keeps existing edits and session history.

Manual `/swarm` commands still deliver their own results. Synchronous calls receive no extra review turn.

| To | Do this |
| --- | --- |
| Stop the current reply | The stop button in the message box |
| Stop the swarm | **Stop all subtasks** above the message box (**Stop all** in a narrow pane) |
| Steer the main conversation | Select **Steer** there |
| Steer one worker | Open its session from the card and select **Steer** there |
| Handle approvals and questions | Select the task marked as waiting in its project to open the conversation that asked |

Swarms run in Cleo's backend: they continue when you close the window and stop when you quit the app.

## Choose the client and model

The planner chooses by default; see [Swarm model selection](swarm-models.en.md). To fix the whole team, put the choice in the command:

```text
/swarm {"goal":"Review this change and verify the evidence","provider":"claude","model":"opus"}
```

This applies to the planner, nested swarms, and the verifier, and is kept on retry. `provider` is a [client ID](clients.en.md#built-in-clients); `model` is a full ID from the client's model list.

## Write the task graph yourself

Write tasks and dependencies as JSON and Cleo runs them as given:

```text
/swarm {"tasks":[{"id":"api","role":"planner","part":"API","prompt":"Check API compatibility and give evidence."},{"id":"ui","part":"Interface","prompt":"Check whether callers miss error states."},{"id":"verify","role":"verifier","part":"Verify","after":["api","ui"],"prompt":"Verify both reports, merge duplicates, and sort by priority."}],"concurrency":2}
```

| Field | Description |
| --- | --- |
| `id`, `prompt` | Required; `id` is unique in the graph |
| `role` | `worker` (default), `planner`, or `verifier` |
| `part` | Name shown on the card |
| `after` | List of `id`s this task waits for |
| `provider`, `model`, `effort` | Client, model, and reasoning effort for this task |
| `resume_agent_id` | Continue an earlier member's session, using `agentId` from a previous result and the same `role` |
| `concurrency` | Tasks running at once, default 4. Automatic plans set it from the number of logical processors |

A planner can split its own part further with `swarm_start`; the nested swarm appears as a card in its session.

## Let agents start swarms

**Allow automatic swarms** under **Settings → Swarm** is the default, and each task can change it under **Details → Run settings**. `/swarm` is always available.

## Retry and reuse

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/swarm/retry-dark-en.png">
  <img src="../assets/swarm/retry-light-en.png" alt="An unfinished swarm: the failed worker states its reason, the verifier did not run, and the header offers Retry" width="100%">
</picture>

- **Retry**: select **Retry** in the card header. Completed results are kept and unfinished tasks continue their original sessions. Open a failed subtask first to see what it already wrote.
- **Second review**: ask the coordinator to send the fix back to the original reviewer, who continues with the earlier context.
- **Save as workflow**: when a swarm finishes, select **Save as workflow** to turn its tasks and dependencies into an editable [workflow](workflows.en.md) draft.

Tasks pass on about the first 8,000 characters of each reply, and about 16,000 characters per handoff in total. For larger work, ask workers to state where the output is and how to check it.
