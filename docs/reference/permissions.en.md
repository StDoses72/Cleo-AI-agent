# Permissions

[Documentation](../README.en.md) · [简体中文](permissions.md)

Choose a task's permissions below the message box before you send. The choice is saved with the task and can be changed at any time.

## Codex and Claude Code

| Level | Behavior | Codex | Claude Code |
| --- | --- | --- | --- |
| Request approval | You decide on operations beyond the granted access | `user` + `workspace-write` | `default` |
| Review for me | The client reviews those operations automatically | `auto_review` + `workspace-write` | `auto` |
| Full access | Ordinary file, command, and tool operations are allowed | `deny_all` + `full-access` | `bypassPermissions` |

The configuration template sets Codex to `workspace-write` and `deny_all`: it can change project files, and requests beyond that are refused. The **Details** tab sets each part separately:

- **Codex**: `sandbox` sets the scope of operations: `read-only`, `workspace-write`, or `full-access`. `approval_mode` sets what happens to requests beyond it: `user` asks you, `auto_review` lets Codex review, `deny_all` refuses.
- **Claude Code** also supports `acceptEdits` (allow edits automatically), `dontAsk` (refuse requests that are not already allowed), and `plan` (plan mode).

## Other clients

ACP clients, GLM, and the Copilot SDK work per request:

| Option | Behavior |
| --- | --- |
| Manual approval (`user`) | Every permission request appears in Cleo; the default |
| Automatically allow requests (`auto_allow`) | Chooses allow |
| Deny approval requests (`deny_all`) | Chooses deny |

Read-only tools that a client permits by itself run directly. The Antigravity SDK offers **Request approval** and **Full access**.

## Answer a request

Requests appear above the message box. Allow once, allow for the session, or deny; the client provides the exact options. The conversation stays in its project with an approval indicator on its row.

## Swarms

| Role | Job | Can start a nested swarm |
| --- | --- | :-: |
| Main conversation | Takes the goal, coordinates, and summarizes | ✓ |
| Planner | Splits the work and combines results | ✓ |
| Worker | Completes its task | |
| Verifier | Checks the output and fixes problems within scope | |

Subtasks inherit the main conversation's permissions, mapped to the matching level when they use another client. If the main conversation is read-only, so are its subtasks. Approval requests return to the conversation that started the swarm.

## Workflows

Each step is read-only or uses the levels above, with **Review for me** as the default. See [Workflows](../guide/workflows.en.md#step-settings).

## Computer use

Visiting sites and controlling the computer are allowed separately. See [Computer use](../guide/computer-use.en.md).
