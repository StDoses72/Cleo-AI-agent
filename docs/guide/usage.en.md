# Usage

[Documentation](../README.en.md) · [简体中文](usage.md)

| To see | Look at |
| --- | --- |
| How full the context is | The ring beside the send button: the latest request's input as a share of the context window, cache included |
| Subscription quota and reset time | Open the ring or **Usage** in the sidebar for the windows reported by Codex, Claude, or Antigravity |
| Tokens used over time | **Usage** at the bottom of the sidebar |

## The usage report

The report counts local records by date, model, and task, including swarm subtasks. Choose the last 7, 30, or 90 days and compare with the previous period of the same length.

**Reference cost** uses the cost reported by the client, or an estimate from local model prices, so that you can compare tasks. Your provider's bill is the actual amount.

## Track by task

One conversation often contains several goals. Turn on **Track usage by task** under **Settings → Swarm** to give each goal its own total.

For example, you build a ticket filter endpoint, then turn the table into a board, then fix a sign-in failure. The first two count towards one goal, and the sign-in failure is counted separately.

To judge whether the goal changed, Cleo sends the goal summary, recent user messages, and the current request through a [model connection](../reference/model-connections.en.md). The call uses that connection's quota and is included in the report.
