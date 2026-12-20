"""What every conversation consumed over a period: the task ledgers, cut by local day.

The report adds up the same parts a task's ledger shows (the conversation, its workers and the
evaluator calls made for it), restricted to the days of a period. It reads logs and local price
evidence only: nothing is written, no model is called and no price is refreshed.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Lock

from cleo.memory.paths import events_path
from cleo.runtime.task_costs import TaskPrices
from cleo.runtime.task_ledger import _annotate, _evaluation_part, _sum
from cleo.runtime.task_scopes import LEGACY_TASK, normalize_boundaries
from cleo.runtime.task_tracking import main_model
from cleo.runtime.task_usage import UsageTally, usage_tallies

RANGES = (7, 30, 90)
SOURCES = ("codex", "claude", "api", "other")
TOP_TASKS = 6

# A line that names none of these cannot change a sum: it is neither a turn, a usage reading,
# a model reply, nor a task boundary or title. Logs run to tens of megabytes of tool output;
# one search per line finds the few that matter faster than parsing them all, in little memory.
_MATTERS = re.compile(
    b'"(?:user_message|tokenUsage|usage|ai|response_metadata|task_boundary|task_title)"')
# The task of a worker's events until its own log names one: its delegating conversation's.
_INHERITED = "\x00inherited"
_HARNESS_SOURCES = {"codex_sdk": "codex", "claude_sdk": "claude"}
_BACKEND_SOURCES = {"api": "api", "codex": "codex", "claude_code": "claude", "claude": "claude"}
_EVALUATED = {"completed", "failed", "cancelled"}


class UsageReportCache:
    """Each conversation's log as last cut, reused until the conversation changes."""

    def __init__(self):
        self.lock = Lock()
        # {session id: ((last event seq, updated at, zone), manifest, ledger or None)}
        self.sessions = {}
        # {record file name: ((mtime, size), the fields of the record a report reads)}
        self.records = {}


@dataclass
class _Ledger:
    """One log cut by task, model and local day; nothing in it depends on the period asked."""

    # {(task, model, provider, day): UsageTally}
    tallies: dict
    # [(task, day, created at, evaluator part, source)]
    evaluations: list
    titles: dict
    legacy: object | None
    bounded: bool


def usage_events(path):
    """Purpose: The events of a log that usage accounting reads, without parsing the rest.

    Input: an ``events.jsonl`` path. Output: those events in order; empty for a missing log.
    A line that is not a JSON object (a tail still being written) is left out.
    """
    events = []
    try:
        with Path(path).open("rb") as source:
            for line in source:
                if _MATTERS.search(line) is None:
                    continue
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if isinstance(event, dict):
                    events.append(event)
    except FileNotFoundError:
        return []
    return events


def _read_events(store, manifest):
    return usage_events(events_path(Path(store.memory_root), manifest["space"],
                                    manifest["project"], manifest["id"]))


def _day_reader(tz):
    """Purpose: Place recorded instants on local calendar days. Output: ``day(text)`` or None."""
    known = {}

    def day(value):
        if not isinstance(value, str):
            return None
        # A local day cannot change within a minute, so one parse serves the whole minute.
        key = (value[:16], value[-6:])
        if key in known:
            return known[key]
        try:
            instant = datetime.fromisoformat(value)
        except ValueError:
            result = None
        else:
            if instant.tzinfo is None:
                instant = instant.replace(tzinfo=UTC)
            result = (instant.astimezone(tz) if tz is not None else instant.astimezone()).date()
        known[key] = result
        return result

    return day


def _evaluator_source(evaluation):
    """Purpose: Where an evaluator call ran, from what its record names. Output: a source."""
    backend, provider = evaluation.get("backend"), evaluation.get("provider")
    if backend in _BACKEND_SOURCES:
        return _BACKEND_SOURCES[backend]
    if provider in ("codex", "claude_code", "claude"):
        return _BACKEND_SOURCES[provider]
    return "api" if backend is None and provider else "other"


def _source(manifest, provider_types, chat_backend):
    """Purpose: Where a conversation's calls ran. Output: a signed-in harness, an API, or other."""
    provider = manifest.get("provider")
    if manifest.get("legacy_chat") and not manifest.get("native_session_id"):
        return _BACKEND_SOURCES.get(manifest["legacy_chat"].get("backend"), "other")
    if provider == "cleo":
        snapshot = (manifest.get("runtime_options") or {}).get("chat_profile")
        if snapshot:
            backend = snapshot.get("backend") or "api"
        else:
            backend = chat_backend(manifest) if chat_backend else None
        return _BACKEND_SOURCES.get(backend, "other")
    kind = (provider_types or {}).get(provider)
    if kind is None and provider in ("codex", "claude"):
        return provider
    return _HARNESS_SOURCES.get(kind, "other")


def _ledger(store, manifest, day):
    """Purpose: Cut one log by task, model and day, as its task ledger attributes it.

    Input: Store, manifest and a day reader. Output: additive tallies, the evaluator calls its
    boundaries record and its task titles. A worker's events stay bound to ``_INHERITED``
    until the report places the worker under its conversation.
    """
    events = _read_events(store, manifest)
    root = not manifest.get("parent_session_id")
    bounded = any(event.get("type") == "task_boundary" for event in events)
    legacy = None
    if root and bounded:
        events, legacy = normalize_boundaries(manifest["id"], events)
    # As the task's own ledger binds them: a conversation with boundaries names no model for
    # what came before the first one; a worker, or a conversation without any, its selected one.
    model = main_model(manifest) or (manifest.get("legacy_chat") or {}).get("model")
    annotated = _annotate(events, LEGACY_TASK if root else _INHERITED,
                          None if root and bounded else model, manifest.get("provider"))
    tallies = usage_tallies(annotated, lambda event: None if event.get(
        "type") == "task_boundary" else (event["_task"], event["_model"], event["_provider"],
                                         day(event.get("created_at"))))
    titles, abstracts, evaluations = {}, {}, []
    for event in events:
        data = event.get("data") or {}
        if event.get("type") == "task_boundary":
            if data.get("abstract"):
                abstracts[data["task_id"]] = data["abstract"]
            evaluation = data.get("evaluation") or {}
            if evaluation.get("called"):
                evaluations.append((data["task_id"], day(event.get("created_at")),
                                    event.get("created_at"),
                                    _evaluation_part(evaluation, "任务边界判断"),
                                    _evaluator_source(evaluation)))
        elif event.get("type") == "task_title" and isinstance(data.get("title"), str):
            titles[data.get("task_id")] = data["title"]
    return _Ledger(tallies, evaluations, {**abstracts, **titles}, legacy, bounded)


def _records(store, cache):
    """Purpose: Read the delegation records an evaluator call or a worker's start comes from.

    Output: ``{record id: fields}``; a record is parsed again only after its file changes.
    """
    known = {}
    result = {}
    for path in (Path(store.memory_root) / ".routing" / "tasks").glob("task_*.json"):
        try:
            status = path.stat()
            stamp = (status.st_mtime_ns, status.st_size)
            entry = cache.records.get(path.name)
            if entry is None or entry[0] != stamp:
                record = json.loads(path.read_text(encoding="utf-8"))
                evaluation = record.get("evaluator")
                entry = (stamp, {
                    "task_id": record.get("task_id") or path.stem,
                    "parent_session_id": record.get("parent_session_id"),
                    "usage_task_id": record.get("usage_task_id"),
                    "created_at": record.get("created_at"),
                    "evaluator": evaluation if isinstance(evaluation, dict) else {},
                })
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        known[path.name] = entry
        result[entry[1]["task_id"]] = entry[1]
    cache.records = known
    return result


def _totals(tasks):
    """Purpose: A period's headline figures. Input: its priced tasks. Output: totals."""
    parts = [part for task in tasks.values() for part in task["parts"]]
    costs = [row["referenceUsd"] for task in tasks.values() for row in task["rows"]
             if row["total"] is not None]
    return {"tokens": _sum(parts)["total"],
            "referenceUsd": sum(costs) if costs and all(cost is not None for cost in costs)
            else None,
            "tasks": len(tasks)}


def _priced(parts, prices):
    """Purpose: Price each task's models as its ledger does. Input: ``{task: parts}``.

    Output: ``{task: {"parts", "rows"}}``, one row per source and model with its reference
    USD: the harness's own report first, then standard rates, unknown where neither applies.
    """
    tasks = {}
    for key, members in parts.items():
        groups = defaultdict(list)
        for part in members:
            groups[(part["source"], part["model"])].append(part)
        rows = []
        for (source, model), group in groups.items():
            row = {"source": source, "model": model, **_sum(group)}
            row["referenceUsd"] = prices.reference(row)["referenceUsd"]
            row["last"] = max((part["last"] for part in group if part["last"]), default=None)
            rows.append(row)
        tasks[key] = {"parts": members, "rows": rows}
    return tasks


def usage_report(store, *, days, now=None, tz=None, provider_types=None, chat_backend=None,
                 conversation_title=None, cache=None):
    """Purpose: Sum what conversations consumed over the last ``days`` days and the days before.

    Input: Session store; a period of 7, 30 or 90 local calendar days ending today; optionally
    the instant and zone to count days in (the system's by default), each task harness's type
    by name, a reader of a chat conversation's backend, a reader of a conversation's shown
    title, and a cache kept between reports. Output: the renderer's ``UsageReport``.
    Only conversations written to since the earlier period began are read, each log once per
    change. Unknown usage stays out of every sum and is counted in ``missingCalls``; reference
    USD is unknown wherever reported tokens cannot be priced.
    """
    if isinstance(days, bool) or days not in RANGES:
        raise ValueError(f"A usage report covers {', '.join(map(str, RANGES))} days")
    cache = cache if cache is not None else UsageReportCache()
    with cache.lock:
        return _report(store, days, now, tz, provider_types, chat_backend, conversation_title,
                       cache)


def _report(store, days, now, tz, provider_types, chat_backend, conversation_title, cache):
    now = now or datetime.now(UTC)
    if now.tzinfo is None:
        now = now.astimezone()
    today = (now.astimezone(tz) if tz is not None else now.astimezone()).date()
    start = today - timedelta(days=days - 1)
    before = start - timedelta(days=days)
    zone = "local" if tz is None else str(tz)
    day = _day_reader(tz)
    rows = {str(row["id"]): row for row in store.list_sessions()}
    cache.sessions = {key: entry for key, entry in cache.sessions.items() if key in rows}
    records = _records(store, cache)

    def loaded(session_id):
        """The manifest and cut log of a listed conversation, read again only after a change."""
        row = rows.get(session_id)
        if row is None:
            return None, None
        stamp = (row.get("last_event_seq"), row.get("updated_at"), zone)
        entry = cache.sessions.get(session_id)
        if entry is None or entry[0] != stamp:
            try:
                manifest = store.load_manifest(session_id)
            except (FileNotFoundError, OSError, ValueError):
                return None, None
            try:
                ledger = _ledger(store, manifest, day)
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                # A log that cannot be attributed is left out, as its own ledger cannot be read.
                ledger = None
            entry = cache.sessions[session_id] = (stamp, manifest, ledger)
        return entry[1], entry[2]

    placed = {}

    def place(session_id):
        """The conversation a session works for, and the task its unbound events belong to."""
        if session_id in placed:
            return placed[session_id]
        placed[session_id] = (session_id, LEGACY_TASK)
        manifest, _ = loaded(session_id)
        parent = manifest.get("parent_session_id") if manifest else None
        if parent and loaded(parent)[0] is not None:
            root, parent_task = place(parent)
            task = manifest.get("usage_task_id") or parent_task
            legacy = getattr(loaded(root)[1], "legacy", None)
            if legacy and (parent == root or parent_task == legacy.task_id):
                # A retry can be spawned after another goal starts: its delegation's start,
                # not the new process's, owns the usage (as in the task's own ledger).
                record_id = manifest.get("routing_task_id")
                started = ((records.get(record_id) or {}).get("created_at") if record_id
                           else manifest.get("created_at"))
                task = legacy.resolve(task, started)
            placed[session_id] = (root, task)
        return placed[session_id]

    def bound(root, task):
        """A conversation that records no boundary is one task: its whole history."""
        ledger = loaded(root)[1]
        return (root, task if ledger is not None and ledger.bounded else LEGACY_TASK)

    periods = {"current": defaultdict(list), "previous": defaultdict(list)}
    daily = defaultdict(lambda: dict.fromkeys(SOURCES, 0))

    def period(when):
        if when is None or when < before or when > today:
            return None
        return "current" if when >= start else "previous"

    earliest = None
    for session_id, row in rows.items():
        created = day(row.get("created_at"))
        if created is not None and (earliest is None or created < earliest):
            earliest = created
        updated = day(row.get("updated_at"))
        if updated is not None and updated < before:
            continue
        manifest, ledger = loaded(session_id)
        if manifest is None or ledger is None:
            continue
        root, inherited = place(session_id)
        source = _source(manifest, provider_types, chat_backend)
        merged = {}
        for (task, model, provider, when), tally in ledger.tallies.items():
            name = period(when)
            if name is None:
                continue
            key = bound(root, inherited if task == _INHERITED else task)
            merged.setdefault((name, key, model, provider), UsageTally()).merge(tally)
            if tally.reported:
                daily[when][source] += tally.total
        for (name, key, model, _provider), tally in merged.items():
            usage = tally.result()
            if usage["total"] is not None or usage["missingCalls"]:
                # Usage the log binds to no model is shown under the conversation's selected one.
                periods[name][key].append({**usage, "model": model or main_model(manifest),
                                           "source": source, "last": tally.last})
        for task, when, created_at, part, evaluator in ledger.evaluations:
            name = period(when)
            if name is None:
                continue
            key = bound(root, inherited if task == _INHERITED else task)
            periods[name][key].append({**part, "source": evaluator, "last": created_at})
            if part["total"] is not None:
                daily[when][evaluator] += part["total"]

    for record in records.values():
        evaluation = record["evaluator"]
        when = day(record["created_at"] or evaluation.get("started_at"))
        name = period(when)
        parent = record["parent_session_id"]
        if (name is None or not isinstance(parent, str) or loaded(parent)[0] is None
                or evaluation.get("status") not in _EVALUATED
                or not evaluation.get("called", bool(evaluation.get("model")))):
            continue
        root, parent_task = place(parent)
        task = record["usage_task_id"] or LEGACY_TASK
        legacy = getattr(loaded(root)[1], "legacy", None)
        if legacy and (parent == root or parent_task == legacy.task_id):
            task = legacy.resolve(task, record["created_at"])
        part = _evaluation_part(evaluation)
        evaluator = _evaluator_source(evaluation)
        periods[name][bound(root, task)].append({
            **part, "source": evaluator, "last": record["created_at"]})
        if part["total"] is not None:
            daily[when][evaluator] += part["total"]

    prices = TaskPrices(store.memory_root)
    current = _priced(periods["current"], prices)
    previous = _priced(periods["previous"], prices)

    models = defaultdict(list)
    for task in current.values():
        for row in task["rows"]:
            if row["total"] is not None:
                models[(row["source"], row["model"])].append(row)
    model_rows = [{
        "source": source, "model": model,
        "tokens": sum(row["total"] for row in group),
        "calls": sum(row["reportedCalls"] for row in group),
        "referenceUsd": sum(row["referenceUsd"] for row in group)
        if all(row["referenceUsd"] is not None for row in group) else None,
    } for (source, model), group in models.items()]
    model_rows.sort(key=lambda row: (-row["tokens"], row["source"], row["model"] or ""))

    task_rows = []
    for (root, task), entry in current.items():
        manifest, ledger = loaded(root)
        reported = [row for row in entry["rows"] if row["total"] is not None]
        main = max(reported or entry["rows"], key=lambda row: row["total"] or 0)
        # A task is named by its label, then its abstract, then the conversation it ran in.
        title = (ledger.titles.get(task) if ledger else None) or (
            conversation_title(manifest) if conversation_title else manifest.get("title")) or ""
        project = str(manifest.get("project") or "")
        task_rows.append({
            # A worker whose conversation was deleted has no conversation to open.
            "threadId": None if manifest.get("parent_session_id") else root,
            "title": title,
            # The general project of a space has no name in the interface.
            "project": "" if project.strip().lower() == "general" else project,
            "source": main["source"], "model": main["model"],
            "tokens": _sum(entry["parts"])["total"],
            "referenceUsd": sum(row["referenceUsd"] for row in reported)
            if reported and all(row["referenceUsd"] is not None for row in reported) else None,
            "lastUsedAt": max((row["last"] for row in entry["rows"] if row["last"]),
                              default=None),
        })
    task_rows.sort(key=lambda row: (row["tokens"] is None, -(row["tokens"] or 0),
                                    row["title"], row["threadId"] or ""))

    def calendar(first, last):
        return [{"date": when.isoformat(), "tokens": dict(daily[when])}
                for when in (first + timedelta(days=offset)
                             for offset in range((last - first).days + 1))]

    # The earlier period is shown day for day, but not for days before any conversation existed
    # (an imported conversation is made later than the usage it brings, so that counts too).
    known = [when for when, row in daily.items() if any(row.values())]
    history = max(before, min([start, *known, *([earliest] if earliest else [])]))
    return {
        "range": days,
        "totals": _totals(current),
        "previous": _totals(previous),
        "missingCalls": sum(part["missingCalls"] for task in current.values()
                            for part in task["parts"]),
        "days": calendar(start, today),
        "previousDays": calendar(history, start - timedelta(days=1)),
        "models": model_rows,
        "tasks": task_rows[:TOP_TASKS],
    }
