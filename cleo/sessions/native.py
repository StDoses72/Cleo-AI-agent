"""Body-free task journal and on-demand resolution against native session files."""

from __future__ import annotations

import hashlib
from collections import OrderedDict
from pathlib import Path
from typing import NamedTuple

from cleo.memory.native import messages
from cleo.memory.sources import MemorySources

# Cleo owns these operations, even when a native agent is attached to the task.
_CONTROL = {"session_created", "session_project_moved", "rewind", "workflow_run",
            "workflow_proposal", "steer", "question_request", "question_response"}
_KEYS = {"turn_id", "timeline_id", "tagged", "steer_ids", "steer_id", "attachments",
         "native_turn_id", "imported_from", "provider", "provider_event_type", "schema_version"}


def _digest(text: str) -> str:
    return hashlib.sha256(text.strip().encode()).hexdigest()


_EMPTY_DIGEST = _digest("")
_MISSING = "[Native message unavailable]"


def journal(events: list[dict], manifest: dict, updates: dict) -> list[dict]:
    """Keep control records and opaque message references, never raw provider payloads."""
    family = manifest["native_history"]
    session = updates.get("native_session_id") or manifest.get("native_session_id")
    records = []
    for event in events:
        kind = event["type"]
        data = event.get("data") or {}
        method = data.get("provider_event_type", "")
        if (kind in _CONTROL or data.get("workflow_local") or data.get("swarm_local")
                or (event["actor"] == "system" and str(method).startswith("cleo/"))):
            records.append(event)
            continue
        record = {k: v for k, v in event.items() if k not in ("data", "content", "message")}
        info = {k: v for k, v in data.items() if k in _KEYS}
        if kind in ("user_message", "assistant_message"):
            text = event.get("content") or ""
            info["native_message"] = {"family": family, "id": session,
                                      "digest": _digest(text), "length": len(text)}
        elif kind.startswith("session_"):
            if session:
                info["native_session_id"] = session
        elif kind in ("usage", "usage_update") or method == "thread/tokenUsage/updated":
            info["payload"] = data.get("payload", {})
        else:
            # Retain tool identities for idempotent native turn reconciliation.
            payload = data.get("payload") or {}
            if isinstance(payload, dict):
                item = payload.get("item") or {}
                key = payload.get("itemId") or (item.get("id") if isinstance(item, dict) else None)
                if key:
                    info["payload"] = {"itemId": key}
            record["type"] = "native_activity"
            info["event_kind"] = kind
        if info:
            record["data"] = info
        records.append(record)
    return records


class NativeMessageRef(NamedTuple):
    family: str
    session: str | None
    role: str
    digest: str
    data: dict


class NativeHistory:
    """A small process-only cache for live events that have not reached native storage."""

    def __init__(self, root: Path):
        self.sources = MemorySources(root)
        self.live = OrderedDict()

    def observe(self, session_id, events):
        for event in events:
            self.live[session_id, event["id"]] = event
        while len(self.live) > 2048:
            self.live.popitem(last=False)

    def replay(self, manifest, events, messages):
        by_digest = {(role, _digest(text)): text for role, text in messages}
        restored = []
        for event in events:
            ref = (event.get("data") or {}).get("native_message")
            if not ref or ref["id"] != manifest["native_session_id"] or ref["family"] != "acp":
                continue
            role = "user" if event["type"] == "user_message" else "assistant"
            if text := by_digest.get((role, ref["digest"])):
                restored.append({**event, "content": text})
        self.observe(manifest["id"], restored)

    def forget(self, session_id):
        for key in list(self.live):
            if key[0] == session_id:
                self.live.pop(key)

    def _texts(self, family, session, *, reverse=False):
        if family not in ("codex", "claude") or not session:
            return
        source = self.sources._source(family)
        try:
            for path, category in self.sources._paths(source, session_id=session):
                if category == "history":
                    yield from messages(path, family, reverse=reverse)
        except (OSError, ValueError):
            return

    def resolve(self, manifest: dict, events: list[dict], *, live=False,
                page_refs: dict[str, NativeMessageRef] | None = None) -> list[dict]:
        # Claude first reports its native id on completion. Bind it to this turn, even
        # after another harness has since taken over the same Cleo task.
        owners = {}
        for event in events:
            data = event.get("data") or {}
            if data.get("turn_id") and data.get("native_session_id"):
                owners[data["turn_id"]] = data["native_session_id"]
        groups = {}
        # In a windowed timeline the journal determines ordering. Text is needed
        # only for rows selected by the page query or titles of recorded changes.
        # An empty message can affect row existence and must be resolved normally.
        needed_titles = set()
        if page_refs is not None:
            user = None
            for event in events:
                current = self.live.get((manifest["id"], event["id"]), event)
                if current["type"] == "user_message":
                    user = current["id"]
                elif current["type"] in {"file_change", "turn_diff"}:
                    needed_titles.add(user)
        turn = None
        for index, event in enumerate(events):
            data = event.get("data") or {}
            # Steering adds a user bubble inside the existing turn. Its event ID
            # cannot own later chunks, especially before Claude reports its ID.
            if event["type"] == "user_message" and not data.get("steer_id"):
                turn = event["id"]
            ref = data.get("native_message")
            if live and (cached := self.live.get((manifest["id"], event["id"]))):
                events[index] = cached
            elif ref:
                session = (owners.get(data.get("turn_id") or turn) or ref["id"]
                           or manifest.get("native_session_id"))
                role = "user" if event["type"] == "user_message" else "assistant"
                if (page_refs is not None and event["id"] not in needed_titles
                        and ref["digest"] != _EMPTY_DIGEST
                        and ref["family"] in {"claude", "codex"}):
                    # Project a non-empty row now. The page reader replaces this text
                    # before measuring the byte budget or returning any messages.
                    identifier = data.get("timeline_id") if role == "assistant" else None
                    page_refs[identifier or event["id"]] = NativeMessageRef(
                        ref["family"], session, role, ref["digest"], data,
                    )
                    event["content"] = _MISSING
                    continue
                group = groups.setdefault((ref["family"], session), {})
                group.setdefault((role, ref["digest"]), []).append(event)
        self._fill(groups)
        return events

    def page_texts(self, refs, identifiers, *, reverse):
        """Join just the requested rows by (family, session, role, digest)."""
        groups, selected = {}, {}
        for identifier in identifiers:
            if identifier not in refs:
                continue
            ref = refs[identifier]
            selected[identifier] = {}
            group = groups.setdefault((ref.family, ref.session), {})
            group.setdefault((ref.role, ref.digest), []).append(selected[identifier])
        self._fill(groups, reverse=reverse)
        return {key: event["content"] for key, event in selected.items()}

    def _fill(self, groups, *, reverse=False):
        for (family, session), pending in groups.items():
            for _, role, text in self._texts(family, session, reverse=reverse):
                candidates = [text]
                if role == "user" and "\n\nCurrent user request:\n" in text:
                    candidates.append(text.partition("\n\nCurrent user request:\n")[2])
                for candidate in candidates:
                    for event in pending.pop((role, _digest(candidate)), []):
                        event["content"] = candidate
                if not pending:
                    break
            for missing in pending.values():
                for event in missing:
                    event["content"] = _MISSING
