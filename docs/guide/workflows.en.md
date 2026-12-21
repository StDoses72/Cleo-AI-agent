# Workflows

[Documentation](../README.en.md) · [简体中文](workflows.md)

A workflow is a graph of steps. Each step goes to an agent you choose, and Cleo runs the graph.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/workflow-canvas-dark-en.png">
  <img src="../assets/readme/workflow-canvas-light-en.png" alt="The workflow canvas: four steps with a review loop, and the settings of one step" width="100%">
</picture>

## Create

| Way | How |
| --- | --- |
| Draw it | Open **Workflows** in the sidebar, create one, add steps, and connect them. Write each step's job yourself, or give one sentence and let AI draft it |
| Let AI draft it | Type `/create-workflow` and a description in a development conversation, open the draft in the reply, edit, and save |
| Distil it from conversations | In the create menu, choose one to five conversations of one project and describe the practice you want to keep |
| Save it from a swarm | Select **Save as workflow** on a finished swarm's card. Each task becomes a read-only step |

Save a step you use often on its own and reuse it in other workflows.

## Structure

| Structure | Behavior |
| --- | --- |
| Sequence | When a step finishes, its final reply goes to the next step |
| Parallel and join | Steps run together and pass on when all are done |
| Review loop | The review step decides **Pass** or **Revise**. Revise returns to the first step of the loop with the notes, up to the number of rounds you set |
| For each item | The previous step returns a list, and this step opens a session per item, in parallel |
| Human review | The run waits for you to approve, add notes, or reject |

Each step receives the original task and the final replies of its direct upstream steps. Steps in a loop also receive the round number; a step sent back for revision receives the notes and its own previous output.

Verdicts and lists are returned through the `workflow_submit_verdict` and `workflow_submit_items` tools, and the run proceeds only on their results. These two kinds of step can use Codex, Claude Code, and ACP clients.

## Step settings

| Setting | Description |
| --- | --- |
| Run with | Client, model, reasoning effort, and speed. Left empty, it follows the conversation that starts the workflow |
| Read-only or editing | Read-only steps can use Codex, Claude Code, and the Antigravity SDK |
| Permissions | Editing steps use the same levels as conversations, with **Review for me** as the default |
| Own worktree | Work in its own Git worktree. It is kept after the run with the branch name in the step summary, for you to merge |
| Session in a loop | Continues one session across rounds by default, or starts a new one each round for independent review |

## Run

Select **Run** in the workflow library, or type in a development conversation:

```text
/workflow <id> <task>
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/workflow-run-dark-en.png">
  <img src="../assets/readme/workflow-run-light-en.png" alt="A finished workflow run: the run card in the conversation, with the graph and results beside it" width="100%">
</picture>

- A run occupies the conversation that started it. Other conversations work as usual.
- The **Flow** tab on the right shows the graph, elapsed time, sessions, and tokens. Double-click a step to see its input, output, and tool calls.
- Approvals and questions appear in the conversation that started the run.
- Each run uses the definition it started with. Edits apply from the next run.

## Retry and continue

- A read-only step retries by itself when it fails, up to 3 times. Retrying an editing step is your decision.
- `/workflow retry` continues the latest run in the conversation and keeps completed steps and list items.
- A loop that used all its rounds can continue, counting on from there.
- A workflow still running when you quit Cleo is marked **Paused**. Select **Continue** after reopening to go on from the step where it stopped.

## Fork and compare

In a finished run, select a read-only step, then **Fork and rerun**, and edit its job. Unaffected results are reused, downstream steps run again, and the two versions appear side by side.

Before the run you can add local checks: one case-sensitive piece of text per line, with a leading `!` for text that must be absent. When both versions are done, Cleo checks them and marks improvements and regressions. Keep the version you like with **Save as new workflow**.

## Step lessons

Select **Save lesson** and write one sentence about what this step should watch for next time. The agent receives it whenever the step runs in the same project and workflow. See the source of each lesson, or delete it, under **Workflows → Step lessons**.

## Storage

Workflows are saved as `data/workflows/<id>.json` in the data directory and reusable steps under `data/workflows/roles/`, shared by all projects. [ADR 0021](../adr/0021-workflow-execution-semantics.md) covers the design of the execution rules.
