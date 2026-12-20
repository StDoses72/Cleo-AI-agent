"""Inline handoff brief: recent turns whole, tool work as outcomes, state read from events.

Selection only. No model writes any of it, and whatever is left out stays readable through
the snapshot's reader. Tool events are read the way the desktop timeline reads them, since
Codex, Claude and ACP each shape theirs differently.
"""

from __future__ import annotations

import re
from collections import Counter
from typing import Any

from cleo.harnesses.context import canonical, prefix, safe_value
from cleo.mcp.legacy_names import tool_name
from cleo.memory.tool_body import bounded_tool_text

# In 53 hand-counted tasks from saved sessions, 48 took at most eight turns (#261).
KEPT_TURNS = 8
MESSAGE_BYTES = 8_000
_WHOLE = 10**9
_FILE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit", "write_file", "edit_file"}
_INPUT_KEYS = (
    "command", "cmd", "file_path", "path", "abs_path", "url", "query", "pattern",
    "description", "skill", "prompt",
)
_DIFF_FILE = re.compile(r"^diff --git a/(.+?) b/(.+)$", re.M)
# Work that must not be done twice: it left the workspace or changed its history.
_ACTION = re.compile(
    r"\bgit\s+(commit|push|merge|rebase|tag|reset|revert|cherry-pick)\b"
    r"|\bgit\s+(worktree\s+(add|remove)|checkout\s+-[bB]|switch\s+-[cC])\b"
    r"|\bgh\s+\w+\s+(create|merge|close|edit|comment|review)\b"
)
_CREATED = re.compile(r"\bgh\s+(pr|issue|release)\s+create\b")
_LINK = re.compile(r"https://github\.com/[\w.-]+/[\w.-]+/(?:pull|issues|releases)/[\w./-]+")
_ENDED = {
    "session_completed": "completed", "session_failed": "failed",
    "session_cancelled": "cancelled",
}


def _size(value: Any) -> int:
    return len(canonical(value).encode())


def _text(value: Any) -> str:
    """Tool output as text; Claude sends a list of text blocks."""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(
            _text(part.get("text") if isinstance(part, dict) and "text" in part else part)
            for part in value
        )
    return "" if value is None else canonical(value)


def _source(event: dict) -> tuple[dict, dict]:
    data = event.get("data") if isinstance(event.get("data"), dict) else {}
    payload = data.get("payload") if isinstance(data.get("payload"), dict) else {}
    item = payload.get("item")
    return payload, item if isinstance(item, dict) else (payload or data)


def _target(source: dict) -> str:
    """What the tool was asked to do: a command, a path, a query."""
    command = source.get("command")
    if command:
        return " ".join(map(str, command)) if isinstance(command, list) else str(command)
    for name in ("input", "rawInput", "arguments"):
        value = source.get(name)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, dict) and value:
            for key in _INPUT_KEYS:
                if value.get(key):
                    chosen = value[key]
                    return " ".join(map(str, chosen)) if isinstance(chosen, list) else str(chosen)
            return canonical(safe_value(value))
    return next((str(source[key]) for key in ("query", "path", "url") if source.get(key)), "")


def _outcome(source: dict) -> tuple[str, bool]:
    code = source.get("exitCode")
    if isinstance(code, int) and not isinstance(code, bool):
        return ("ok", False) if code == 0 else (f"exit {code}", True)
    status = str(source.get("status") or "")
    if source.get("is_error") is True or status in {"failed", "error", "declined"}:
        return status or "error", True
    return "ok", False


def _relative(path: str, cwd: str) -> str:
    root = cwd.rstrip("/\\")
    if root and path.startswith(root) and path[len(root):][:1] in {"/", "\\"}:
        return path[len(root) + 1:]
    return path


def _absolute(path: str) -> bool:
    return path.startswith("/") or bool(re.match(r"[A-Za-z]:[\\/]", path))


def _changed(event: dict, source: dict) -> list[str]:
    """Paths a file event or a diff names, in the order they appear."""
    paths = [str(change["path"]) for change in source.get("changes") or []
             if isinstance(change, dict) and change.get("path")]
    for text in (event.get("content"), source.get("diff")):
        if isinstance(text, str):
            paths += [match.group(2) for match in _DIFF_FILE.finditer(text)]
    return paths


def _plan(event: dict, payload: dict, source: dict) -> list[str]:
    for holder in (payload, source):
        entries = holder.get("plan") if isinstance(holder.get("plan"), list) else holder.get(
            "entries")
        if isinstance(entries, list):
            return [
                f"[{entry.get('status') or 'pending'}] " + str(safe_value(str(
                    entry.get("step") or entry.get("label") or entry.get("content") or "")))
                for entry in entries if isinstance(entry, dict)
            ]
    text = event.get("content")
    return [str(safe_value(text))] if isinstance(text, str) and text.strip() else []


def read_turns(records: list[dict], events: list[dict], cwd: str) -> list[dict]:
    """Group the projected records into turns and attach what each turn's tools did.

    Input: records from ``project`` and the events they came from. Output: one entry per
    user request, in order, holding its messages, its ordered steps and how it ended.
    """
    by_ref = {record["ref"]: record for record in records}
    turns: list[dict] = []
    calls: dict[str, dict] = {}
    rooted = _absolute(cwd)

    def turn() -> dict:
        if not turns:
            turns.append(_new_turn(0))
        return turns[-1]

    def touched(path: str, ref: str) -> None:
        """A changed file, or with ``/`` at its end a folder a command ran in."""
        local = _relative(path, cwd)
        if rooted and _absolute(local):
            if local.rstrip("/\\") != cwd.rstrip("/\\"):
                turn()["outside"][local] = ref
        elif not path.endswith("/"):
            turn()["changed"].append(local)

    for event in events:
        kind = event.get("type")
        if kind in _ENDED:
            turn()["ended"] = _ENDED[kind]
            continue
        record = by_ref.get(event.get("id"))
        if record is None:
            continue
        kind = record["type"]
        data = event.get("data") if isinstance(event.get("data"), dict) else {}
        payload, source = _source(event)
        if kind == "user_message":
            if data.get("steer_id") and turns:
                turn()["user"].append(record)
            else:
                turns.append(_new_turn(sum(1 for item in turns if item["n"]) + 1))
                turns[-1]["user"].append(record)
        elif kind == "assistant_message":
            turn()["replies"].append(record)
            turn()["steps"].append(record)
        elif kind == "incomplete_answer":
            turn()["unfinished"].append(record)
        elif kind == "note":
            turn()["steps"].append(record)
        elif kind in {"tool_call", "tool_result"}:
            key = str(source.get("id") or payload.get("itemId") or source.get("toolCallId")
                      or source.get("tool_use_id") or data.get("toolCallId") or event["id"])
            call = calls.get(f"{len(turns)}:{key}")
            if call is None:
                call = {"type": "tool", "name": "", "target": "", "status": "no result",
                        "failed": False, "ref": event["id"], "event": None}
                calls[f"{len(turns)}:{key}"] = call
                turn()["steps"].append(call)
            name = (source.get("tool") or source.get("name") or source.get("title")
                    or ("command" if source.get("type") == "commandExecution"
                        else source.get("type")))
            call["name"] = call["name"] or tool_name(str(name or "tool"), source.get("server"))
            call["target"] = call["target"] or str(safe_value(_target(source)))
            if isinstance(source.get("cwd"), str) and source["cwd"]:
                touched(source["cwd"].rstrip("/\\") + "/", event["id"])
            if kind == "tool_result":
                call["status"], call["failed"] = _outcome(source)
                call["ref"], call["event"] = event["id"], event
                if call["name"] in _FILE_TOOLS and not call["failed"] and call["target"]:
                    touched(call["target"], event["id"])
        elif kind in {"file_change", "turn_diff"}:
            for path in _changed(event, source):
                touched(path, event["id"])
        elif kind == "plan_update":
            turn()["plan"] = _plan(event, payload, source)
        elif kind == "error":
            turn()["errors"].append(record)
        elif kind == "question_request":
            turn()["question"] = record
        elif kind == "question_response":
            turn()["question"] = None
    for item in turns:
        item["changed"] = list(dict.fromkeys(item["changed"]))
    return [item for item in turns
            if item["user"] or item["steps"] or item["unfinished"] or item["errors"]]


def _new_turn(number: int) -> dict:
    return {"n": number, "user": [], "replies": [], "unfinished": [], "steps": [], "changed": [],
            "outside": {}, "plan": [], "errors": [], "question": None, "ended": None}


def _output(call: dict) -> str:
    event = call["event"]
    if event is None:
        return ""
    _, source = _source(event)
    return _text(source.get("output") or source.get("aggregatedOutput") or source.get("content")
                 or event.get("content"))


def _line(call: dict, *, ref: bool = True) -> str:
    text = f"{call['name']}: {prefix(call['target'], 240)} -> {call['status']}"
    return f"{text} (ref {call['ref']})" if ref else text


def working_state(turns: list[dict]) -> dict:
    """What the work has produced and where it stands, read from events only."""
    state: dict[str, Any] = {}
    if not turns:
        return state
    last = turns[-1]
    ended = last["ended"] or "not recorded"
    if last["unfinished"] or not last["replies"]:
        ended += ", without a final reply"
    state["last_turn"] = f"turn {last['n']} {ended}"
    changed = list(dict.fromkeys(path for item in turns for path in item["changed"]))
    if changed:
        state["changed_files"] = changed[-40:]
        if len(changed) > 40:
            state["changed_files_not_listed"] = len(changed) - 40
    outside = {path: ref for item in turns for path, ref in item["outside"].items()}
    if outside:
        # Git run in cwd shows none of these, so each comes with the record that names it.
        state["outside_cwd"] = [{"path": path, "ref": ref} for path, ref in outside.items()][-12:]
    plan = next((item["plan"] for item in reversed(turns) if item["plan"]), [])
    if plan:
        state["plan"] = [prefix(step, 240) for step in plan[:20]]
    if last["question"] is not None:
        state["unanswered_question"] = {
            "ref": last["question"]["ref"], "text": prefix(last["question"]["text"], 800),
        }
    created = []
    for item in turns:
        for call in item["steps"]:
            if (call.get("type") == "tool" and not call["failed"]
                    and _CREATED.search(call["target"])):
                created += _LINK.findall(_output(call))
    if created:
        state["created"] = list(dict.fromkeys(created))[-12:]
    return state


def _steps(turn: dict, room: int) -> list[str]:
    """The turn's notes and tool calls in order; the newest are kept when room runs out."""
    final = turn["replies"][-1] if turn["replies"] else None
    ordered = [step for step in turn["steps"] if step is not final]
    lines: list[str] = []
    excerpts = 3
    for position in range(len(ordered) - 1, -1, -1):
        step = ordered[position]
        if step.get("type") != "tool":
            line = "note: " + prefix(step["text"], 600)
        else:
            line = _line(step)
            if step["failed"] and excerpts:
                excerpts -= 1
                output = str(safe_value(bounded_tool_text(_output(step), 1200)))
                line += "\n" + prefix(output, 2400)
        if _size([*lines, line]) > room:
            left = ordered[: position + 1]
            counts = Counter(s["name"] if s.get("type") == "tool" else "note" for s in left)
            summary = ", ".join(f"{count} {name}" for name, count in counts.most_common(8))
            lines.append(f"{len(left)} earlier steps not listed: {summary}")
            break
        lines.append(line)
    return lines[::-1]


def _render(turn: dict, cap: int, *, detail: bool, room: int) -> dict:
    """One turn for the brief: messages up to ``cap`` bytes each, tool work per ``detail``."""
    item: dict[str, Any] = {"turn": turn["n"]}
    clipped = []

    def message(record: dict, name: str) -> str:
        text = prefix(record["text"], cap)
        if text != record["text"]:
            clipped.append(f"{name} {record['ref']}")
        return text

    if turn["user"]:
        item["user"] = message(turn["user"][0], "user")
        item["ref"] = turn["user"][0]["ref"]
        added = [message(record, "user") for record in turn["user"][1:]]
        if added:
            item["user_added"] = added
    tools = [step for step in turn["steps"] if step.get("type") == "tool"]
    if detail:
        steps = _steps(turn, room)
        if steps:
            item["steps"] = steps
    elif tools:
        counts = Counter(call["name"] for call in tools)
        item["tools"] = ", ".join(f"{count} {name}" for name, count in counts.most_common(8))
        actions = [_line(call, ref=False) for call in tools if _ACTION.search(call["target"])]
        if actions:
            item["actions"] = actions[-12:]
        failed = [_line(call) for call in tools if call["failed"]]
        if failed:
            item["failed"] = failed[-5:]
    if turn["changed"]:
        item["changed"] = turn["changed"][-30:]
    if turn["errors"]:
        item["errors"] = [prefix(record["text"], min(cap, 800)) for record in turn["errors"][-3:]]
    if turn["replies"]:
        item["reply"] = message(turn["replies"][-1], "reply")
        item["reply_ref"] = turn["replies"][-1]["ref"]
    if turn["unfinished"]:
        item["unfinished_reply"] = message(turn["unfinished"][-1], "unfinished_reply")
    if turn["ended"] not in {None, "completed"}:
        item["ended"] = turn["ended"]
    if clipped:
        item["clipped"] = clipped
    return item


def select_turns(
    turns: list[dict], budget: int, ceiling: int,
) -> tuple[list[dict], list[dict], int]:
    """Keep the last ``KEPT_TURNS`` turns complete, then older ones while the budget lasts.

    The kept turns come first and the budget second: they are given whole even when they
    pass ``budget``, and are shortened only when they alone would pass ``ceiling``. Input:
    turns from ``read_turns`` and the two limits in bytes. Output: the turns given, an
    index of older turns (number, start of the request, references to the request and its
    reply), and how many older turns are not even indexed.
    """

    def unfinished(turn: dict) -> bool:
        return turn is turns[-1] or (not turn["replies"] and bool(turn["steps"]))

    def listed(candidates: list[dict]) -> list[dict]:
        return [{"turn": turn["n"], "user": prefix(turn["user"][0]["text"], 200),
                 "ref": turn["user"][0]["ref"],
                 **({"reply_ref": turn["replies"][-1]["ref"]} if turn["replies"] else {})}
                for turn in candidates if turn["user"]]

    floor = turns[-KEPT_TURNS:]
    shown = [_render(turn, _WHOLE, detail=unfinished(turn), room=_WHOLE) for turn in floor]
    complete = _size(shown) <= ceiling
    if not complete:
        for cap in (MESSAGE_BYTES, 4_000, 2_000, 1_000, 400):
            room = min(ceiling // 4, 12_000) * cap // MESSAGE_BYTES
            shown = [_render(turn, cap, detail=unfinished(turn), room=room) for turn in floor]
            if _size(shown) <= ceiling:
                break
        else:
            while shown and _size(shown) > ceiling:
                floor, shown = floor[1:], shown[1:]
    older = turns[: len(turns) - len(floor)]
    while complete and older:
        item = _render(older[-1], _WHOLE, detail=False, room=0)
        # Requests that stay out are still listed, so an eighth of the budget is theirs.
        listing = min(_size(listed(older[:-1])), budget // 8)
        if _size([item, *shown]) + listing > budget:
            break
        shown.insert(0, item)
        older = older[:-1]
    requests = listed(older)
    index: list[dict] = []
    spent = _size(shown)
    # Kept turns that already pass the budget still leave room to list what came before.
    allowed = min(ceiling, max(budget, spent + budget // 8))
    for entry in reversed(requests):
        if spent + _size([entry, *index]) > allowed:
            break
        index.insert(0, entry)
    return shown, index, len(requests) - len(index)
