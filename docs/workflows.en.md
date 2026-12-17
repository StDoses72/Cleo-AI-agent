# Workflows

[中文](workflows.md) | [Documentation](README.en.md)

A workflow splits a development task into steps and gives each step to an agent you choose. Cleo's orchestrator runs the graph; the agents inside the steps do not see it and cannot skip or add steps. The design decisions are in [ADR 0021](adr/0021-workflow-execution-semantics.md) (Chinese).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/workflow-canvas-dark-en.png">
  <img src="assets/readme/workflow-canvas-light-en.png" alt="The workflow canvas: four steps with a review loop, and the settings of one step" width="100%">
</picture>

## Create one

- When a [Swarm](swarm.en.md) has finished, choose **Save as workflow** at the end of the Subtasks heading in its conversation. Each task of that swarm becomes a read-only step with its instructions and dependencies. A planner stays one step, even if it ran a nested swarm. The draft omits the separate goal, replies, runtime choices and permissions. Review the instructions for task-specific details before saving.
- **Learn from conversations.** Pick one to five development conversations in the same project and describe which practices to keep. Sending this request shares selected text excerpts with the drafting model.

- **Draw it on the canvas.** Open **Workflows** in the sidebar, create one, add steps and connect them. Open a step to write what it is responsible for, or write one sentence and let AI draft the step.
- **Let AI draft it.** In a development conversation, type `/create`, select `/create-workflow`, describe the workflow and send. Open the draft in the reply, edit it, then save it to your library.

A step you use often can be saved and reused in other workflows.

## Structures

| Structure | Behaviour | Limit |
| --- | --- | --- |
| Sequence | A step hands its final reply to the next step | |
| Parallel and join | Several steps run at once and hand over when all are done | Host CPU count |
| Review loop | A reviewer returns pass or revise; revise goes back to the first step of the loop with the feedback | Any positive round count |
| Once per item | The step before returns a list, and this step starts one session for each item | Set a limit of at least 2 |

A step receives the task as written, plus the final reply of each step directly before it. It does not see how other steps worked. Steps in a loop are also told the current round and the round limit, and a step sent back for changes receives the reviewer's feedback and its own previous output.

Review decisions and lists are returned through tools that Cleo provides and the backend validates. A "pass" written in a reply, an example or a code block does not move the graph. A harness that cannot receive Cleo's tools cannot be a reviewer or return a list; the editor says so before you save.

## Settings for each step

- **Runtime.** Harness, model, reasoning effort and speed are chosen separately. Leave them empty to follow the conversation that starts the workflow.
- **Read-only or editing.** A read-only step does not change files and never asks for approval. ACP harnesses cannot enforce read-only, so their steps always edit.
- **Permissions.** An editing step takes one of the three presets a conversation has: Request approval, Review for me, or Full access. The default is Review for me.
- **Own worktree.** The step works in its own Git worktree. The worktree is kept after the run, its branch is shown in the step summary, and merging is up to you. Not available when the project is not a Git repository.
- **Sessions in a loop.** By default a step continues its own session on each round. Choose a fresh session per round when a step needs an independent review.

## Run one

Select **Run** in the library, or type in a development conversation:

```text
/workflow <id> <task>
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/workflow-run-dark-en.png">
  <img src="assets/readme/workflow-run-light-en.png" alt="A finished workflow run: the run card in the conversation, with the graph and the result beside it" width="100%">
</picture>

- A run happens inside the conversation that started it and occupies that conversation until it ends or you stop it. Other conversations are not affected.
- The card in the conversation shows the state of each step. The **Flow** tab beside it shows the graph, the elapsed time, the number of sessions and the tokens used.
- Each step is a read-only child session. Double-click a step in the graph to open it and read its input, output and tool activity. A running step updates as you watch.
- Steps follow the saved graph and cannot start swarms. Approval requests and questions appear in the conversation that started the workflow.
- The definition does not change once a run has started. To change the workflow, stop the run and start it again.
- Closing the window does not stop a run. Quitting Cleo interrupts it.

## Review, fork and remember

Add a human review step when a decision belongs to you. The run card shows the incoming work. Independent branches continue. Approve with an optional note or reject the run, even after restarting the app.

Select a step on a completed run and choose **Fork and rerun**. Preview the affected steps and edit the instructions. A new run reuses unaffected outputs, repeats downstream reviews and replays any affected loop. Only read-only steps can be rerun. Completed upstream edits can be reused.

Each optional local check is a case-sensitive literal on a separate line. Prefix with `!` to require absence. The host checks both full results without including the checks in worker prompts. Compare the answers and save a variant as a new workflow.

Choose **Save lesson** to write a note for future runs of that step. The project, workflow, step ID and role must all match. View sources or forget a lesson under **Workflows → Step lessons**. Retries and forks keep their original snapshot.

## Failures, retries and resuming

- A read-only step that fails is retried automatically, up to 3 times.
- When an editing step fails, you decide whether to retry it, so the workspace is not changed twice.
- A retry runs only the unfinished work and keeps completed steps and list items. `/workflow retry` resumes the last run of the conversation.
- A loop that has used its rounds can be continued, and the round numbers carry on in sequence.
- A workflow still running when Cleo quits is marked as paused at the next start. Select **Continue** to restart from the step where it stopped. It does not continue by itself.
- When a workflow and another task edit the same workspace at the same time, Cleo disables per-turn undo.

## Where workflows are kept

Each workflow is one JSON file, `data/workflows/<id>.json` under the Cleo data directory. Saved steps are in `data/workflows/roles/`. Workflows are available in every project; per-project storage is not supported yet.
