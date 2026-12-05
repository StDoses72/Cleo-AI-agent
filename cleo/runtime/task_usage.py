"""Actual task consumption across persisted main/child calls, independent of context size."""

import json
import math
from contextvars import ContextVar
from pathlib import Path

usage_observer = ContextVar("task_usage_observer", default=None)


def counter(value):
    """Purpose: Accept only reported nonnegative integer counters. Output: count or None."""
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def cost_number(value):
    """Purpose: Validate reported money. Input: telemetry. Output: amount or unknown."""
    return value if (isinstance(value, (int, float)) and not isinstance(value, bool)
                     and math.isfinite(value) and value >= 0) else None


def normalize_call_usage(usage):
    """Purpose: Include Claude cache in input totals. Output: normalized reported counters."""
    result = dict(usage)
    if counter(result.get("input_tokens")) is not None:
        result["input_tokens"] += sum(counter(result.get(field)) or 0 for field in (
            "cache_creation_input_tokens", "cache_read_input_tokens"))
    return result


class UsageTally:
    """What one selection of a log's events adds up to, kept in additive parts.

    Tallies of disjoint selections of one log merge into the tally of their union, so a log
    read once can be cut by task, model or day and summed over any period afterwards.
    """

    __slots__ = ("turns", "unknown", "reported_turns", "calls", "total", "input", "output",
                 "cached", "written", "cost", "cost_reports", "cost_complete", "partial",
                 "reported", "last")

    def __init__(self):
        self.turns = self.unknown = self.calls = 0
        self.total = self.input = self.output = self.cached = self.written = 0
        # Turns with a native cumulative reading: its notifications are one call per turn.
        self.reported_turns = set()
        self.cost, self.cost_reports, self.cost_complete = 0.0, 0, True
        self.partial = self.reported = False
        # ``created_at`` of the latest counted row, as the log wrote it (UTC ISO text).
        self.last = None

    def merge(self, other):
        """Purpose: Add another selection of the same log. Output: this tally."""
        self.turns += other.turns
        self.unknown += other.unknown
        self.calls += other.calls
        self.reported_turns |= other.reported_turns
        self.total += other.total
        self.input += other.input
        self.output += other.output
        self.cached += other.cached
        self.written += other.written
        self.cost += other.cost
        self.cost_reports += other.cost_reports
        self.cost_complete &= other.cost_complete
        self.partial |= other.partial
        self.reported |= other.reported
        if other.last is not None and (self.last is None or other.last > self.last):
            self.last = other.last
        return self

    def result(self):
        """Purpose: Close the selection. Output: counters, unknown where nothing was reported."""
        # Native notifications are not independent inference calls.
        calls = self.calls + len(self.reported_turns)
        missing = max(self.unknown, self.turns - calls, 0) + int(self.partial)
        return {"total": self.total if self.reported else None,
                "input": self.input if self.reported and not self.partial else None,
                "output": self.output if self.reported and not self.partial else None,
                "reportedCalls": calls, "missingCalls": missing,
                "cacheRead": self.cached if self.reported else None,
                "cacheWrite": self.written if self.reported else None,
                "reportedCostUsd": self.cost if self.cost_reports and self.cost_complete
                else None,
                "complete": missing == 0}


def usage_tallies(events, group):
    """Purpose: Aggregate native or API telemetry once per group, in one pass over a log.

    Input: Full append-only events and ``group(event)``: the selection an event counts in, or
    None for none. Output: ``{group: UsageTally}``, including rewound/failed work.
    Codex totals are cumulative within a native thread; Claude/API totals are per call.
    Native telemetry takes precedence over its LangChain bridge representation.
    An event outside every group still establishes the cumulative baseline for later deltas.
    """
    native, messages = [], []
    seen = set()
    tallies = {}
    turn = 0

    def tally(key):
        found = tallies.get(key)
        if found is None:
            found = tallies[key] = UsageTally()
        return found

    for event in events:
        selected = group(event)
        if event.get("type") == "user_message":
            if selected is not None:
                tally(selected).turns += 1
            turn += 1
        data = event.get("data") or {}
        payload = data.get("payload", data)
        if not isinstance(payload, dict):
            continue
        token = payload.get("tokenUsage")
        if isinstance(token, dict) and isinstance(token.get("total"), dict):
            native.append(("cumulative", payload.get("threadId", "default"), token["total"],
                           selected, event.get("created_at")))
            if selected is not None:
                tally(selected).reported_turns.add(turn)
        elif (event.get("type") == "usage" or data.get("provider_event_type") == "usage") and (
            isinstance(payload.get("usage"), dict)
            or cost_number(payload.get("total_cost_usd")) is not None
        ):
            key = payload.get("call_id") or event.get("id")
            if key not in seen:
                seen.add(key)
                # Claude's ordinary input counter excludes cache creation/read tokens.
                usage = normalize_call_usage(payload.get("usage") or {})
                usage["reported_cost_usd"] = cost_number(payload.get("total_cost_usd"))
                native.append(("call", key, usage, selected, event.get("created_at")))
        serialized = event.get("message") or {}
        if serialized.get("type") != "ai":
            continue
        message = serialized.get("data") or {}
        key = message.get("id") or event.get("source_message_id") or event.get("id")
        if key in seen:
            continue
        seen.add(key)
        usage = message.get("usage_metadata") or (
            message.get("response_metadata") or {}).get("token_usage")
        metadata = message.get("response_metadata") or {}
        if (metadata.get("cleo_native_usage")
                or isinstance(usage, dict) and "context_window" in usage):
            continue
        if isinstance(usage, dict):
            messages.append(("call", key, usage, selected, event.get("created_at")))
        elif selected is not None:
            tally(selected).unknown += 1
    previous = {}
    for basis, key, usage, selected, created_at in native + messages:
        counted = tally(selected) if selected is not None else None
        if counted is not None:
            reported_cost = cost_number(usage.get("reported_cost_usd"))
            if reported_cost is None:
                counted.cost_complete = False
            else:
                counted.cost += reported_cost
                counted.cost_reports += 1
        incoming = counter(usage.get("inputTokens", usage.get(
            "input_tokens", usage.get("prompt_tokens"))))
        outgoing = counter(usage.get("outputTokens", usage.get(
            "output_tokens", usage.get("completion_tokens"))))
        reported = counter(usage.get("totalTokens", usage.get("total_tokens")))
        if reported is None and incoming is not None and outgoing is not None:
            reported = incoming + outgoing
        if reported is None:
            if counted is not None:
                counted.partial = True
            continue
        read = counter(usage.get("cachedInputTokens", usage.get("cache_read_input_tokens")))
        if read is None:
            read = counter((usage.get("input_token_details") or {}).get("cache_read"))
        write = counter(usage.get("cache_creation_input_tokens"))
        values = (reported, incoming or 0, outgoing or 0, read or 0, write or 0)
        if basis == "cumulative":
            old = previous.get(key, (0, 0, 0, 0, 0))
            # A reset starts a new segment; repeated notifications contribute zero.
            delta = tuple(value - prior if value >= prior else value
                          for value, prior in zip(values, old, strict=True))
            previous[key] = values
        else:
            delta = values
        if counted is None:
            continue
        counted.reported = True
        if basis == "call":
            counted.calls += 1
        counted.total += delta[0]
        counted.input += delta[1]
        counted.output += delta[2]
        counted.cached += delta[3]
        counted.written += delta[4]
        counted.partial |= incoming is None or outgoing is None
        if isinstance(created_at, str) and (counted.last is None or created_at > counted.last):
            counted.last = created_at
    return tallies


def event_usage(events, *, include=None):
    """Purpose: Aggregate native or API telemetry once, including rewound/failed work.

    Input: Full append-only events and an optional contribution filter. Output: counters.
    Filtered-out cumulative events still establish the baseline for later task deltas.
    """
    tallies = usage_tallies(
        events, lambda event: True if include is None or include(event) else None)
    return tallies.get(True, UsageTally()).result()


def task_usage(store, session_id):
    """Purpose: Sum a task, descendants and independent evaluator calls without inference.

    Input: SessionStore and task root. Output: reported token totals with unknown coverage.
    Explicit boundaries select the active goal, including corrections/cancellations.
    Legacy sessions retain their historical aggregate until their first recorded boundary.
    """
    root = store.load_manifest(session_id)
    events = store.read_events(session_id)
    if any(event.get("type") == "task_boundary" for event in events):
        from cleo.runtime.task_ledger import scoped_usage

        return scoped_usage(store, root, events)
    manifests = {session_id: root}
    for row in store.list_sessions():
        try:
            manifest = store.load_manifest(row["id"])
            manifests[manifest["id"]] = manifest
        except (ValueError, OSError):
            continue
    included = {session_id}
    for _ in range(len(manifests)):
        children = {key for key, item in manifests.items()
                    if item.get("parent_session_id") in included}
        if children <= included:
            break
        included |= children
    parts = []
    for key in sorted(included):
        item = manifests[key]
        usage = event_usage(events if key == session_id else store.read_events(key))
        options = item.get("runtime_options") or {}
        parts.append({**usage, "role": "main" if key == session_id else "worker",
                      "model": options.get("model") or (options.get("chat_profile") or {}).get(
                          "model"),
                      "provider": item.get("provider")})
    for path in (Path(store.memory_root) / ".routing" / "tasks").glob("task_*.json"):
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
            evaluation = record.get("evaluator") or {}
            if (record.get("parent_session_id") not in included
                    or evaluation.get("status") not in {"completed", "failed", "cancelled"}
                    or not evaluation.get("called", bool(evaluation.get("model")))):
                continue
            usage = evaluation.get("usage") or {}
            total = counter(usage.get("total_tokens"))
            parts.append({"role": "evaluator", "model": evaluation.get("model"),
                          "provider": evaluation.get("backend"), "total": total,
                          "input": counter(usage.get("input_tokens")),
                          "output": counter(usage.get("output_tokens")),
                          "reportedCalls": int(total is not None),
                          "missingCalls": int(total is None), "complete": total is not None})
        except (OSError, ValueError, TypeError):
            continue
    contributors = [item for item in parts
                    if item["reportedCalls"] or item["missingCalls"] or item["total"] is not None]
    return {"total": sum(item["total"] or 0 for item in parts)
            if any(item["total"] is not None for item in parts) else None,
            "input": sum(item["input"] or 0 for item in parts)
            if contributors and all(item["input"] is not None for item in contributors) else None,
            "output": sum(item["output"] or 0 for item in parts)
            if contributors and all(item["output"] is not None for item in contributors) else None,
            "reportedCalls": sum(item["reportedCalls"] for item in parts),
            "missingCalls": sum(item["missingCalls"] for item in parts),
            "complete": all(item["complete"] for item in parts), "breakdown": parts}
