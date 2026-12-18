# Cleo v0.17.0

One goal can now go to a team of agents. Swarm replaces subtask routing, a finished swarm can be kept as a workflow, workflow runs can be reviewed, forked and compared, and agents look up Codex and Claude Code's own memory and history instead of a memory Cleo maintained. Replies can carry a demo you can try in place.

## Swarm

Type `/swarm` and a goal in a development conversation.

```text
/swarm Review this diff for paging edge cases, permissions and backward compatibility in parallel. Rank verified findings and include file locations.
```

- A read-only planner splits the goal into tasks with dependencies. Tasks that do not depend on each other run at the same time, each in its own session, and a separate verifier checks the result and gives the final answer.
- A planner can split its own part into a further swarm. Workers and verifiers cannot start one.
- The tasks are listed under the answer as subtasks, with role, harness and model. A failed task shows its reason. Select a row to open that task's conversation.
- A swarm that did not finish can be retried from the same list. Only unfinished tasks run again, and progress survives a restart of Cleo.
- Name a harness and model in the command to pin the whole team, or leave the choice to the planner, which can use your preferences and local Artificial Analysis benchmarks. Settings → Swarm holds the defaults.
- Whether agents may start swarms on their own is a setting, with an override per conversation under Details → Run settings. `/swarm` works either way.

Swarm replaces subtask routing. The earlier delegation tools, the evaluator and automatic escalation are gone; clients that called them should use `run_swarm`. See the [Swarm guide](https://github.com/StDoses72/Cleo-AI-agent/blob/v0.17.0/docs/swarm.en.md).

## Workflows

- **From a swarm**: when a swarm has finished, **Save as workflow** opens its tasks and dependencies on the canvas as an editable draft.
- **From conversations**: choose up to five past conversations of a project and let an agent draft a workflow from them.
- **Human review**: add a review step where a decision belongs to you. The run waits in its conversation with the incoming work, and you approve, with a note if you like, or reject. This still works after restarting Cleo.
- **Fork and rerun**: select a step of a finished run, change its instructions and rerun from there. Unaffected results are reused, and the two versions are shown side by side against checks you write before the run. Only read-only steps are rerun.
- **Step lessons**: leave a note for a step. Later runs of the same step in the same project and workflow receive it. Lessons are listed on the Workflows page, where they can be traced to their source or removed.
- The fixed limits on graph size, instruction length, loop rounds and list items are removed.

See the [workflow guide](https://github.com/StDoses72/Cleo-AI-agent/blob/v0.17.0/docs/workflows.en.md).

## Memory and history

Agents now look up the memory and history that Codex and Claude Code keep themselves, when they need it, including conversations held outside Cleo. A new session is told which sources exist and decides when to search them.

- Cleo no longer extracts project preferences, consolidates memory in the background or adds preferences to your messages. The Memory page and its settings are removed.
- Existing data is left in place, and the native memory of each harness is never rewritten.
- New conversations are kept by reference to the harness's own record instead of a second copy of the text. If that record is deleted, the messages show as unavailable.

See [reading native memory and history](https://github.com/StDoses72/Cleo-AI-agent/blob/v0.17.0/docs/MEMORY_READING.md).

## Demos inside replies

When trying something beats describing it, an agent can put a small interactive demo in its reply: a layout, an interaction, a simulation. It runs in place, stays with the conversation, and is sandboxed: no network, no files and no access to Cleo.

## Claude Code and Codex know they run in Cleo

Sessions that Cleo hosts are now told how Cleo differs from a terminal: how a reply is rendered, how to link a local file so it can be opened, how questions and messages sent mid-turn arrive, and what the undo snapshot and the Changes tab cover. The text is added after each harness's own system prompt, so Claude Code keeps its own prompt and your Codex developer instructions are kept. They also reply in your interface language unless you write in another.

A workflow step is told that nobody is watching its session, so it does not stop to ask a question or wait for plan approval.

## A simpler interface

- A swarm lives in its conversation. There is no separate panel to open.
- The newer panes share one set of buttons, pop-up menus, fields and disclosures.
- Settings pages no longer repeat their name in a breadcrumb, and controls that did the same thing twice are gone: a second way to set the default model, the list of past delegations, and the run-record entry in the conversation menu.
- Computer use is listed in Settings only where it can run.

## Runtimes and installation

- Cleo reclaims superseded runtimes after a healthy start, and removes installed release archives and temporary downloads once they are no longer needed.
- **macOS**: dependencies are now prepared per user. Stay online the first time you open Cleo after installing, so it can download and verify them for your account. Retired copies under `/Library` are removed after one request for administrator approval; if you decline, use Settings → Storage and maintenance to retry.

See [program versions and recovery](https://github.com/StDoses72/Cleo-AI-agent/blob/v0.17.0/docs/program-versions.en.md).

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.17.0/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.17.0/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.17.0/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.17.0/Cleo-linux-x64.deb)
