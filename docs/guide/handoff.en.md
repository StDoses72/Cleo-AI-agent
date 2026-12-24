# Handoffs

[Documentation](../README.en.md) · [简体中文](handoff.md)

One conversation can move between clients. The project directory, task title, and timeline stay the same, and the new client starts with your next message.

## Example: from API to interface

Suppose you are building a ticket system.

1. Create a task, choose Codex, and send:

   > Add an endpoint that filters the ticket list by status, with a test for empty results. Connect it to a simple table for now.

2. Check the result under **Changes**. Open the model menu, go back to the client list, choose Claude Code and a model, and check the permissions.
3. Send the next request:

   > Keep the endpoint and the filter logic. Replace the table with a board that has a column per status, and show the owner and update time on each card.

4. Read the reply in the same timeline and compare the diffs of both turns.

The switch takes effect when you send the message. To cancel it, select the current client and model again. If a turn is still running, the handoff waits for it to finish.

## What the new client sees

- **Files**: the same working directory, including uncommitted changes.
- **A brief**: the requests, replies, and tool results of the last eight turns, with an index of earlier requests. Short conversations are included in full.
- **A snapshot**: the new client can read the complete record at the time of the handoff with `handoff_read` and `handoff_search`.

To refer to a discussion in another task, ask the agent to search the [history](history.en.md).

## While a turn is running

| To | Do this |
| --- | --- |
| Add to the reply in progress | Send the message, then select **Steer** in the queue, or press ⌘Enter / Ctrl+Enter |
| Continue after this turn | Just send. The message is queued and goes out by itself |
| Start again from an earlier request | Edit that message in a Codex or Claude Code task. The conversation returns to that point and resends; files stay as they are |
| Undo the file changes of the last turn | Select **Undo last turn** under **Changes** |
| Stop | Press Esc |

During a run, paste, drop or select images, add your instructions and choose **Steer** or press ⌘Enter / Ctrl+Enter. You can also press Enter to queue a message and steer it from the queue later. PNG, JPEG, GIF and WebP are supported. Queue other file types normally.

Codex and Claude Code receive the images and text together in the current turn. If images exceed the Claude limit, Cleo sends the local paths with your instructions and shows a note on the receipt. Keep the files available and make sure the assistant can read them. When the button says **Send next turn**, the assistant gets the instructions and local file paths after the current reply. If submission fails, restore the message with its attachments. Temporary images may need to be attached again after quitting Cleo.

Every message since the latest handoff can be edited.

## Resume an interrupted handoff

When you see **Submission not confirmed** or **Handoff first turn incomplete**, look at the timeline and the working tree to see what the last message already completed, then send the next one.
