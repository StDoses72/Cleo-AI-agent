# Context, account limits and task usage

[Documentation](README.en.md) · [中文](USAGE.md) · [Model connections](SUBSCRIPTION_CHAT.en.md)

| Question | Where to look | What it measures |
| --- | --- | --- |
| How much context am I using? | The ring beside Send | Input on the latest request, including cache reads and writes, divided by the context window. Switching models clears the reading |
| When does my allowance reset? | Account details in the usage panel | Codex or Claude usage windows and reset times. Cleo reuses readings for 60 seconds |
| How many tokens went into this work? | **Usage** at the bottom of the sidebar | Locally reported usage by day, model and task, including workers and evaluator calls |

## Split a conversation by goal

Suppose you add a ticket filter, turn the table into a board and later fix an unrelated sign-in bug. The first two requests can count toward one goal and the sign-in fix toward another.

Open **Settings → Swarm**, enable **Track usage by task** and save. This setting defaults to off. A conversation without recorded goal boundaries appears as one task in the report.

- The first tracked request starts a ledger. Enabling tracking partway through a conversation starts a new accounting period at that request and preserves earlier history.
- Follow-ups can trigger a separate model call using an [API, Codex or Claude Code connection](SUBSCRIPTION_CHAT.en.md). The evaluator receives a goal summary, recent user messages and the latest request. Its usage counts against the selected connection.
- Corrections and refinements usually continue the goal. A confirmed change starts a new ledger. An uncertain or failed classification keeps the current goal. The conversation and coding client stay in place.

## Read the report

Choose 7, 30 or 90 local calendar days ending today. The comparison covers the preceding period of equal length. Events count on their local date. When a client reports cumulative usage, Cleo adds only the increase since the previous reading, even across midnight.

Multiple notifications for a turn count as one call. Calls with no token counts appear in the missing-call count. Totals cover reported usage. Deleting a conversation and its log removes its usage from the report.

Reference USD uses client-reported cost first, then exact local rates when available. If any reported tokens cannot be priced, the total amount is unknown. Subscription users can compare work this way. Check the provider’s statement for actual charges.

## How Cleo builds the numbers

- The [boundary classifier](../cleo/runtime/task_tracking.py) records goals alongside the conversation. The coordinator can supply a title during normal work. The report uses the goal label, its abstract or the conversation name as available.
- The [ledger](../cleo/runtime/task_ledger.py) groups calls from the conversation, delegated workers and evaluator. The [report](../cleo/runtime/usage_report.py) reads local event logs and reuses cached rows until a log changes. Opening it uses the local [price data](../cleo/runtime/task_costs.py).
- The context window comes from native notifications, runtime metadata or the model catalog. `max_tokens` limits generated output. When window size is unknown the ring stays hidden. See [ADR 0011](adr/0011-one-context-measure-and-on-demand-account-usage.md) for the measurement rule.
- The optional local configuration preview uses `get_task_usage_preview` to read the active ledger for an existing tracked session. **Re-read** loads changes from the native client. The settings in this preview are shared with the desktop app.
- For choosing models and planning a sequence of workers, see [Swarm](swarm.en.md), [workflows](workflows.en.md) and [benchmark calibration](benchmark-routing.md).
