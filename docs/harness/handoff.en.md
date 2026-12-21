# Switch clients in the same task

[Documentation](../README.en.md) · [中文](handoff.md) · [Development clients](task-clients.en.md)

When work moves to a new phase, hand the current Cleo task to another coding client. The project directory, task title and conversation stay in place. The next client uses its own account, model and permissions.

## Example — from an API to a board

Suppose you are building an issue tracker. Start with Codex and hand the interface to Claude Code, or use two clients you already have.

1. Create a task in the project, select Codex and a model, and send the first request.

   > Add a status filter to the issues endpoint. Test an empty result and wire a simple table to the endpoint. List changed files and test results.

2. Inspect the endpoint, tests and table in **Changes**. Open the model control below the composer, return to the client list and select Claude Code and a model. Check permissions. The composer shows the choice for the next turn.
3. Send the next instruction.

   > Keep the API and filtering logic. Turn the table into a board with one column per status. Show the assignee and last update on each card. Run the existing tests and add a check for an empty column.

4. Read the reply in the same timeline. Compare changes across the two turns, check the API contract and review the test results.

To cancel a pending choice before sending, select the current client and model again. If a turn is running, the switch waits for it to finish. For a long request, send the goal and essential constraints first.

## What carries over

- **Working directory.** The files stay where they are. The new client can check the branch, pending changes and tests within its own permissions.
- **Brief.** Cleo selects requests, replies and tool outcomes from available records. Short conversations can fit in full. Longer ones prioritize the last eight turns and include an index of earlier requests. Large records can be shortened.
- **Lookup.** Clients with Cleo MCP support can read the handoff snapshot through `handoff_read` and `handoff_search`. For other tasks, see [native history](../MEMORY_READING.en.md).
- **Session identity.** Cleo keeps the task ID. Each client manages its own native session. Check the next client's account and permissions before sending.

## Which action fits?

| Goal | Action |
| --- | --- |
| Add a constraint to a reply in progress | Select Steer on a queued message. Clients with native steering can act during the current turn |
| Wait for the current turn | Leave the message queued. After a stop or failure you can edit, remove or send it manually |
| Restart from an earlier prompt | In Codex or Claude Code, edit a user message after the last handoff. The conversation rewinds and sends the edit. File changes stay in place |
| Have several agents work in parallel | Start [`/swarm`](../swarm.en.md). Continue in the main conversation and open workers from the card |
| Repeat a sequence of implementation and review steps | Save a [workflow](../workflows.en.md) and choose a client and model for each step |

## Interrupted handoff

If delivery is uncertain or the first turn is incomplete, review the timeline, file changes and any external actions before sending again. If a commit or pull request already exists, ask the client to check it. For missing messages, check the [native directories and recovery limits](../MEMORY_READING.en.md).
