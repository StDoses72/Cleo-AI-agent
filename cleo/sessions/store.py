"""Persistent session manifests, append-only events, and the global session index.

``SessionStore`` is the facade the rest of Cleo uses (it implements
``cleo.sessions.ports.SessionRepository``). The storage itself lives in:

- ``manifests.JsonManifestRepository``: one ``manifest.json`` per session;
- ``event_log.JsonlEventStore``: the append-only ``events.jsonl``;
- ``index.SqliteSessionIndex``: ``sessions.sqlite3``, rebuildable from the manifests;
- ``compact.CompactProjection``: ``compact.json``, memory source state and chunks;
- ``messages``: legacy chat history <-> events, and automatic titles.

The facade owns the rules that span them: event/manifest ordering and fsync, identity
checks, and when projections are refreshed.
"""

from __future__ import annotations

import logging
import os
import shutil
from collections.abc import Callable
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, RLock
from typing import Any
from weakref import WeakValueDictionary

from cleo.memory.paths import session_directory, validate_name, validate_space
from cleo.sessions.compact import CompactProjection
from cleo.sessions.event_log import (
    EVENT_SCHEMA_VERSION,
    JsonlEventStore,
    is_durable_handoff,
    last_user_message_at,
    new_event_id,
    now_iso,
)
from cleo.sessions.files import fsync_directory, fsync_file
from cleo.sessions.index import SqliteSessionIndex
from cleo.sessions.manifests import MANIFEST_SCHEMA_VERSION, JsonManifestRepository
from cleo.sessions.messages import (
    StoredMessage,
    history_from_events,
    message_events,
    title_from_events,
)
from cleo.sessions.native import NativeHistory, journal
from cleo.sessions.rewind import REWIND_EVENT

__all__ = ["EVENT_SCHEMA_VERSION", "MANIFEST_SCHEMA_VERSION", "SessionStore"]


class SessionStore:
    """File-first session storage with a rebuildable global SQLite registry."""

    def __init__(self, memory_root: Path | str, index_path: Path | str | None = None) -> None:
        """Purpose: Open the storage under ``memory_root`` and make sure the index exists.

        Input: The memory root (``settings.MEMORY_DIR``) and an optional index path, by
        default ``memory_root/sessions.sqlite3``.
        """
        self.memory_root = Path(memory_root).expanduser().resolve()
        self.index_path = (
            Path(index_path).expanduser().resolve()
            if index_path is not None
            else self.memory_root / "sessions.sqlite3"
        )
        self._lock = RLock()
        self._manifests = JsonManifestRepository(self.memory_root)
        self._native = NativeHistory(self.memory_root)
        self._pending_items: WeakValueDictionary[tuple[str, str], Event] = WeakValueDictionary()
        self._events = JsonlEventStore(self.memory_root)
        self._index = SqliteSessionIndex(self.index_path, self._lock)
        self._compact = CompactProjection(self.memory_root)
        self._ensure_index()

    def create_session(
        self,
        *,
        session_id: str,
        space: str,
        project: str,
        provider: str,
        owner_type: str,
        native_session_id: str | None = None,
        owner_id: str | None = None,
        cwd: str | None = None,
        parent_session_id: str | None = None,
        tags: list[str] | None = None,
    ) -> dict[str, Any]:
        """Purpose: Create a session: manifest, index row and a ``session_created`` event.

        Output: The new manifest. Raises ValueError when the session already exists.
        """
        space = validate_space(space)
        project = validate_name(project, "project")
        session_id = validate_name(session_id, "session_id")
        provider = validate_name(provider, "provider")
        owner_type = validate_name(owner_type, "owner_type")
        path = self._manifests.path(space, project, session_id)
        with self._lock:
            self._ensure_index()
            if path.exists() or self._index.row(session_id) is not None:
                raise ValueError(f"session already exists: {session_id}")
            now = now_iso()
            manifest = {
                "schema_version": MANIFEST_SCHEMA_VERSION,
                "id": session_id,
                "space": space,
                "project": project,
                "provider": provider,
                "native_session_id": native_session_id,
                "owner_type": owner_type,
                "owner_id": owner_id,
                "status": "created",
                "title": None,
                "cwd": cwd,
                "parent_session_id": parent_session_id,
                "tags": sorted({str(tag).strip() for tag in (tags or []) if str(tag).strip()}),
                "last_event_seq": 0,
                "last_compacted_seq": 0,
                "source_hash": None,
                "source_version": 0,
                "created_at": now,
                "updated_at": now,
                # A task nobody has written to yet is listed as if written to when it was made.
                "last_query_at": now,
            }
            self._manifests.write(path, manifest)
            self._index.upsert(manifest, path)
            self.append_event(
                space=space,
                project=project,
                session_id=session_id,
                event_type="session_created",
                actor="system",
                data={
                    "provider": provider,
                    "owner_type": owner_type,
                    "native_session_id": native_session_id,
                    "owner_id": owner_id,
                    "cwd": cwd,
                    "parent_session_id": parent_session_id,
                    "tags": manifest["tags"],
                },
            )
            return self.load_manifest(session_id)

    def ensure_session(self, **kwargs: Any) -> dict[str, Any]:
        """Purpose: Return the manifest, creating the session with ``kwargs`` if missing."""
        session_id = validate_name(str(kwargs["session_id"]), "session_id")
        try:
            return self.load_manifest(session_id)
        except FileNotFoundError:
            return self.create_session(**kwargs)

    def load_manifest(self, session_id: str) -> dict[str, Any]:
        """Purpose: Load and validate a manifest, rebuilding the index once if it is missing.

        Output: The manifest. Raises FileNotFoundError for unknown or unreadable sessions.
        """
        session_id = validate_name(session_id, "session_id")
        with self._lock:
            self._ensure_index()
            row = self._index.row(session_id)
            if row is None:
                self.rebuild_index()
                row = self._index.row(session_id)
            if row is None:
                raise FileNotFoundError(session_id)
            return self._manifests.read(Path(row["manifest_path"]), session_id)

    def update_manifest(self, session_id: str, **changes: Any) -> dict[str, Any]:
        """Purpose: Merge ``changes`` into the manifest; identity fields are protected."""
        with self._lock:
            manifest = self.load_manifest(session_id)
            protected = {"schema_version", "id", "space", "project", "created_at"}
            if protected & changes.keys():
                raise ValueError("session identity fields cannot be updated")
            manifest.update(changes)
            manifest["updated_at"] = now_iso()
            path = self._manifests.path(manifest["space"], manifest["project"], manifest["id"])
            self._manifests.write(path, manifest)
            self._index.upsert(manifest, path)
            return manifest

    def mark_queried(self, session_id: str) -> dict[str, Any]:
        """Purpose: Record that the user sent the session a message now, for the sidebar order.

        Output: The manifest. ``last_query_at`` orders the sidebar (#248): opening a session,
        its replies and edits to its metadata leave it, so ``updated_at`` stays too.
        """
        with self._lock:
            manifest = self.load_manifest(session_id)
            manifest["last_query_at"] = now_iso()
            path = self._manifests.path(manifest["space"], manifest["project"], manifest["id"])
            self._manifests.write(path, manifest)
            self._index.upsert(manifest, path)
            return manifest

    def backfill_last_query(self) -> int:
        """Purpose: Give sessions from before #248 a ``last_query_at`` from their event logs.

        Output: How many manifests were written. The time is that of the last user message,
        else the creation time. Each log is read outside the lock, and a session that got its
        own time meanwhile keeps it. Runs once per session: later reads find the field set.
        """
        written = 0
        for row in self.list_sessions():
            if row.get("last_query_at"):
                continue
            try:
                manifest = self.load_manifest(row["id"])
            except FileNotFoundError:
                continue
            if manifest.get("last_query_at"):
                continue
            path = self._events.path(manifest["space"], manifest["project"], manifest["id"])
            stamp = last_user_message_at(path) or manifest["created_at"]
            with self._lock:
                try:
                    manifest = self.load_manifest(row["id"])
                except FileNotFoundError:
                    continue
                if manifest.get("last_query_at"):
                    continue
                manifest["last_query_at"] = stamp
                file = self._manifests.path(manifest["space"], manifest["project"], manifest["id"])
                self._manifests.write(file, manifest)
                self._index.upsert(manifest, file)
                written += 1
        return written

    def append_event(
        self,
        *,
        space: str,
        project: str,
        session_id: str,
        event_type: str,
        actor: str,
        content: Any = None,
        data: dict[str, Any] | None = None,
        message: dict[str, Any] | None = None,
        source_message_id: str | None = None,
        event_id: str | None = None,
        created_at: str | None = None,
    ) -> dict[str, Any]:
        """Purpose: Append one event (see ``append_events``). Output: The written event."""
        events = self.append_events(
            space=space,
            project=project,
            session_id=session_id,
            events=[
                {
                    "type": event_type,
                    "actor": actor,
                    "content": content,
                    "data": data or {},
                    "message": message,
                    "source_message_id": source_message_id,
                    "id": event_id,
                    "created_at": created_at,
                }
            ],
        )
        return events[0]

    def watch_item(self, session_id: str, item_id: str) -> Event:
        """Signal a local append for this event or timeline id. Only the reader owns the watch."""
        with self._lock:
            key = session_id, item_id
            pending = self._pending_items.get(key)
            if pending is None:
                self._pending_items[key] = pending = Event()
            return pending

    def append_events(
        self,
        *,
        space: str,
        project: str,
        session_id: str,
        events: list[dict[str, Any]],
        manifest_updates: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """Purpose: Append events idempotently by id, then update the manifest and index.

        Input: The session scope (must match the manifest), event requests (``type`` and
        ``actor`` required) and optional manifest fields to merge. Output: The events
        actually written; the first user message also titles an untitled session. Handoff
        and steer/rewind events are fsynced; handoffs also fsync the manifest.
        """
        space = validate_space(space)
        project = validate_name(project, "project")
        session_id = validate_name(session_id, "session_id")
        if not events:
            return []
        with self._lock:
            manifest = self.load_manifest(session_id)
            if (manifest["space"], manifest["project"]) != (space, project):
                raise ValueError("session event binding does not match its manifest")
            output_path = self._events.path(space, project, session_id)
            output_path.parent.mkdir(parents=True, exist_ok=True)
            known_ids, last_written_seq = self._events.committed(session_id, output_path)
            previous = self._events.revision(session_id, output_path)
            # The event log may be ahead of a manifest whose atomic write failed.
            appended, next_seq = self._events.prepare(
                events, session_id=session_id, space=space, project=project,
                known_ids=known_ids,
                last_seq=max(int(manifest.get("last_event_seq", 0)), last_written_seq),
            )
            durable_handoff = bool(appended) and is_durable_handoff(appended)
            if appended:
                native = manifest.get("native_history")
                records = (journal(appended, manifest, manifest_updates or {})
                           if native else appended)
                revision = self._events.append(
                    session_id, output_path, records, known_ids=known_ids, last_seq=next_seq,
                    fsync=durable_handoff or any(
                        e["type"] in {"steer", REWIND_EVENT} for e in appended
                    ),
                )
                if native:
                    self._native.observe(session_id, appended)
                if self._pending_items:
                    for event in appended:
                        for key in (event["id"], (event.get("data") or {}).get("timeline_id")):
                            if isinstance(key, str) and (
                                pending := self._pending_items.pop((session_id, key), None)
                            ):
                                pending.set()
                self._compact.note_append(session_id, previous.signature, revision.signature)
                if not manifest.get("title"):
                    title = title_from_events(appended)
                    if title:
                        manifest["title"] = title
            manifest["last_event_seq"] = next_seq
            if manifest_updates:
                manifest.update(manifest_updates)
            manifest["updated_at"] = now_iso()
            manifest_file = self._manifests.path(space, project, session_id)
            self._manifests.write(manifest_file, manifest)
            if durable_handoff:
                fsync_file(manifest_file)
                fsync_directory(manifest_file.parent)
            self._index.upsert(manifest, manifest_file)
            return appended

    def read_events(self, session_id: str) -> list[dict[str, Any]]:
        """Read the complete journal, resolving all native messages."""
        return self.read_timeline_events(session_id, page_refs=None)

    def read_timeline_events(self, session_id: str, *, page_refs) -> list[dict[str, Any]]:
        """Only the timeline may defer native text into page_refs for its current page."""
        manifest = self.load_manifest(session_id)
        events = self._events.read(
            self._events.path(manifest["space"], manifest["project"], session_id)
        )

        if manifest.get("native_history"):
            return self._native.resolve(manifest, events, live=True, page_refs=page_refs)
        return events

    def native_usage_events(self, manifest):
        """Telemetry lives in the journal and live events, not in resolved message text."""
        from cleo.runtime.task_scopes import LEGACY_TASK

        session_id = manifest["id"]
        events = self._events.read(
            self._events.path(manifest["space"], manifest["project"], session_id)
        )
        for i, event in enumerate(events):
            current = self._native.live.get((session_id, event["id"]), event)
            if (current["type"] == "task_boundary"
                    and current["data"].get("task_id") == LEGACY_TASK):
                # The old ledger can derive a missing abstract from a user message.
                return self._native.resolve(manifest, events, live=True)
            events[i] = current
        return events

    def native_page_texts(self, refs, identifiers, *, reverse):
        return self._native.page_texts(refs, identifiers, reverse=reverse)

    def observe_native_replay(self, session_id: str, messages: list[tuple[str, str]]) -> None:
        """Match optional session/load messages to this task without importing a transcript."""
        if not messages:
            return
        with self._lock:
            manifest = self.load_manifest(session_id)
            events = self._events.read(
                self._events.path(manifest["space"], manifest["project"], session_id)
            )
            self._native.replay(manifest, events, messages)

    def read_event_prefix(self, session_id: str, through_seq: int) -> list[dict[str, Any]]:
        """Read a frozen prefix without parsing a concurrently appended, possibly partial tail."""
        manifest = self.load_manifest(session_id)
        events = self._events.read_prefix(
            self._events.path(manifest["space"], manifest["project"], session_id), through_seq,
        )

        if manifest.get("native_history"):
            return self._native.resolve(manifest, events)
        return events

    def sync_langchain_messages(
        self,
        *,
        session_id: str,
        space: str,
        project: str,
        messages: list[StoredMessage],
        provider: str = "cleo",
        owner_type: str = "user",
        cwd: str | None = None,
        status: str = "active",
        materialize: bool = True,
    ) -> dict[str, Any] | None:
        """Purpose: Record a legacy chat history as events, idempotent by message id.

        Input: Session scope, the full history, creation metadata and the target status
        (a change appends a ``session_<status>`` event). Output: The compact payload.
        """
        manifest = self.ensure_session(
            session_id=session_id,
            space=space,
            project=project,
            provider=provider,
            owner_type=owner_type,
            cwd=cwd,
        )
        with self._lock:
            existing_source_ids = self._events.source_message_ids(
                session_id, self._events.path(space, project, session_id),
            )
        new_events = message_events(messages, existing_source_ids)
        if status != manifest.get("status"):
            new_events.append(
                {
                    "type": f"session_{status}",
                    "actor": "system",
                    "data": {"previous_status": manifest.get("status")},
                }
            )
        self.append_events(
            space=space,
            project=project,
            session_id=session_id,
            events=new_events,
            manifest_updates={"status": status},
        )
        return self.refresh_compact(session_id, materialize=materialize)

    def load_langchain_messages(self, session_id: str) -> list[StoredMessage]:
        """Purpose: Rebuild the legacy chat history from the events, skipping rewound turns."""
        return history_from_events(self.read_events(session_id))

    def set_status(
        self,
        session_id: str,
        status: str,
        *,
        error: str | None = None,
        refresh_compact: bool = True,
    ) -> dict[str, Any]:
        """Purpose: Change the status with a ``session_<status>`` event.

        Input: Status (an optional ``session_`` prefix is dropped), an optional error and
        whether to refresh the compact projection. Output: The updated manifest.
        """
        manifest = self.load_manifest(session_id)
        if manifest.get("status") == status and error is None:
            return manifest
        event_type = status if status.startswith("session_") else f"session_{status}"
        self.append_events(
            space=manifest["space"],
            project=manifest["project"],
            session_id=session_id,
            events=[
                {
                    "type": event_type,
                    "actor": "system",
                    "content": error,
                    "data": {"previous_status": manifest.get("status")},
                }
            ],
            manifest_updates={"status": status.removeprefix("session_"), "error": error},
        )
        if refresh_compact:
            self.refresh_compact(session_id)
        return self.load_manifest(session_id)

    def rename_session(self, session_id: str, title: str) -> dict[str, Any]:
        """Purpose: Rename a session (whitespace collapsed, at most 120 characters)."""
        normalized = " ".join(str(title).split())
        if not normalized:
            raise ValueError("title cannot be empty")
        return self.update_manifest(session_id, title=normalized[:120])

    def delete_session(self, session_id: str) -> dict[str, Any]:
        """Permanently delete one local session and its derived conversation state."""
        session_id = validate_name(session_id, "session_id")
        with self._lock:
            manifest = self.load_manifest(session_id)
            space = str(manifest["space"])
            project = str(manifest["project"])
            directory = session_directory(self.memory_root, space, project, session_id)
            self._compact.discard(space, project, session_id)
            shutil.rmtree(directory)
            self._index.delete(session_id)
            self._events.forget(session_id)
            self._native.forget(session_id)
            return manifest

    def migrate_chats(self, *, provider: str, workspace: Callable[[], str]) -> None:
        """Publish legacy histories under general without opening a harness.

        Scan the original folders, so a missing or stale index cannot hide a chat.
        Keep the original until its backup, replacement and index are all complete.
        A restart after publication can finish indexing without copying a second time.
        """
        with self._lock:
            paths = self.memory_root.glob("non_productivity/projects/*/sessions/*/manifest.json")
            for path in paths:
                try:
                    self._migrate_chat(path.parent, provider, workspace)
                except Exception:
                    logging.getLogger(__name__).exception(
                        "Could not migrate chat %s, will retry on next startup", path.parent,
                    )

    def _migrate_chat(self, source: Path, provider: str, workspace: Callable[[], str]) -> None:
        key, project = source.name, source.parent.parent.name
        if source.resolve() != source or any(
            (source / name).is_symlink() or not (source / name).is_file()
            for name in ("manifest.json", "events.jsonl")
        ):
            raise ValueError(f"Invalid chat directory: {source}")
        backup = self._chat_backup(source)
        original = self._manifests.read(backup / "manifest.json", key)
        if (original["id"], original["space"], original["project"]) != (
            key, "non_productivity", project,
        ):
            raise ValueError(f"Invalid chat identity: {source}")

        target = self._manifests.path("productivity", "general", key)
        origin = {"source_id": key, "project": project, "created_at": original["created_at"]}
        options = original.get("runtime_options")
        profile = options.get("chat_profile") if isinstance(options, dict) else None
        if isinstance(profile, dict):
            origin["backend"] = profile.get("backend", "api")
            origin["model"] = profile.get("model")

        events = self._events.read(backup / "events.jsonl")
        if not events or events[-1]["seq"] < original["last_event_seq"]:
            raise ValueError(f"Incomplete chat history: {backup}")
        for event in events:
            event.update(space="productivity", project="general")
        log = target.with_name("events.jsonl")
        replacement = None
        task = None
        if target.exists():
            task = self._manifests.read(target, key)
            if (task["id"], task["space"], task["project"], task.get("legacy_chat")) != (
                key, "productivity", "general", origin,
            ):
                raise ValueError(f"Conflicting migration target: {target}")
            replacement = self._migration_replacement(
                source, backup, target.parent, original, task, events,
            )
        if replacement is not None or task is None:
            task = self._chat_task(original, key, provider, workspace(), events, origin)
            root = self.memory_root.parent / "backups"
            task["legacy_chat_backup"] = backup.relative_to(root).parts[0]
            self._publish_chat_task(backup, target, task, events, replacement=replacement)
            if (self._events.read(log) != events
                    or not self._same_chat(backup, target.parent, attachments=True)):
                raise ValueError(f"Incomplete migration target: {target}")
        del events  # Compact refresh decodes the published log again.
        self._events.forget(key)
        self._native.forget(key)
        self._index.upsert(task, target)
        self.refresh_compact(key, preserve_updated_at=True, materialize=False)
        # Compact refresh replaces the manifest again. Persist that rename too.
        fsync_file(target)
        fsync_file(log)
        fsync_directory(target.parent)
        fsync_directory(target.parent.parent)
        if not self._same_chat(source, backup):
            raise ValueError(f"Chat changed during migration: {source}")
        self._compact.discard("non_productivity", project, key)
        shutil.rmtree(source)
        fsync_directory(source.parent)

    def _migration_replacement(self, source: Path, backup: Path, target: Path,
                               original: dict, task: dict, events: list) -> Path | None:
        """Return the durable copy to check before replacing a task, or keep it in place."""
        try:
            published = self._events.read(target / "events.jsonl")
        except (ValueError, TypeError):
            published = None
        version = task.get("legacy_chat_backup", "chat-migration")
        base = (self.memory_root.parent / "backups" / validate_name(version, "backup")
                / source.relative_to(self.memory_root))
        same_files = self._same_chat(backup, target, attachments=True)
        if published == events and same_files and base == backup:
            return None

        # A length comparison alone loses one side of two equal-length branches.
        # Compare against the snapshot used for the interrupted publication.
        continued = (task.get("native_session_id")
                     or task["last_event_seq"] > events[-1]["seq"]
                     or (published and len(published) > len(events)))
        if base != backup and published and not continued:
            before = self._events.read(base / "events.jsonl")
            for event in before:
                event.update(space="productivity", project="general")
            previous = self._manifests.read(base / "manifest.json", source.name)
            continued = (published != before or not self._same_chat(base, target, attachments=True)
                         or task.get("title") != previous.get("title"))
        if continued:
            # Keep the task's handle and native binding. A separate recovery ID prevents
            # the normal same-ID deduplication from suppressing the other branch.
            if (not published or published[:len(events)] != events or not same_files
                    or task.get("title") != original.get("title")):
                self._chat_backup(source, conflict=True)
            return None

        # Even a seemingly damaged publication may contain unique data.
        divergent = bool(published and published != events[:len(published)])
        return self._chat_backup(target, conflict=divergent or (base == backup and not same_files))

    @staticmethod
    def _chat_task(original: dict, key: str, provider: str, cwd: str,
                   events: list, origin: dict) -> dict:
        task = dict(original, id=key, space="productivity", project="general",
                    cwd=cwd, provider=provider, native_session_id=None,
                    owner_type="user", owner_id=None, parent_session_id=None,
                    source_version=0, source_hash=None, last_compacted_seq=0,
                    last_event_seq=events[-1]["seq"], legacy_chat=origin)
        for field in ("runtime_options", "routing_task_id", "swarm_agent_id", "swarm_role",
                      "workflow_session", "workflow_run_id", "native_history",
                      "undo_checkpoint", "pending_runtime_permissions",
                      "routing_permission_run_id", "swarm_selection"):
            task.pop(field, None)
        if task["status"] in ("running", "waiting_for_approval", "waiting_for_question"):
            task["status"] = "interrupted"
        return task

    def restore_chat_snapshot(self, source: Path, key: str, provider: str, cwd: str,
                              events: list[dict]) -> None:
        """Publish a recovery copy with all event fields and attachments in one rename."""
        with self._lock:
            target = self._manifests.path("productivity", "general", key)
            tag = f"restored-backup:{source.name}"
            if self._index.row(key) is not None:
                raise ValueError(f"session already exists: {key}")
            if target.exists():
                # Recovery itself can stop after the atomic rename, before indexing.
                task = self._manifests.read(target, key)
                if task["id"] != key or tag not in (task.get("tags") or []):
                    raise ValueError(f"session already exists: {key}")
            else:
                saved = self._manifests.read(source / "manifest.json", source.name)
                records = [dict(event, session_id=key, space="productivity", project="general")
                           for event in events]
                task = self._chat_task(saved, key, provider, cwd, records,
                                       {"source_id": source.name})
                task.update(status="completed", tags=[tag])
                self._publish_chat_task(source, target, task, records)
            self._index.upsert(task, target)
            self.refresh_compact(key, preserve_updated_at=True, materialize=False)

    @staticmethod
    def _chat_files(directory: Path, attachments: bool) -> set[str]:
        names = {entry.name for entry in directory.iterdir()}
        if not attachments:
            return names
        generated = {"events.jsonl", "manifest.json", "compact.json", "events.jsonl.tmp",
                     "manifest.json.tmp", "compact.json.tmp"}
        return {name for name in names - generated if not name.startswith(".desktop-timeline-")}

    @classmethod
    def _same_chat(cls, source: Path, backup: Path, *, attachments: bool = False) -> bool:
        if any(path.is_symlink() or not path.is_dir() for path in (source, backup)):
            return False
        names = cls._chat_files(source, attachments)
        if names != cls._chat_files(backup, attachments):
            return False
        for name in names:
            entry, saved = source / name, backup / name
            if entry.is_symlink() or saved.is_symlink():
                if not (entry.is_symlink() and saved.is_symlink()
                        and entry.readlink() == saved.readlink()):
                    return False
            elif entry.is_dir():
                if not cls._same_chat(entry, saved):
                    return False
            elif not (entry.is_file() and saved.is_file()):
                return False
            else:
                # File sizes and mtimes can survive an in-place attachment edit.
                with entry.open("rb") as left, saved.open("rb") as right:
                    while block := left.read(1024 * 1024):
                        if block != right.read(len(block)):
                            return False
                    if right.read(1):
                        return False
        return True

    def _chat_backup(self, source: Path, *, conflict: bool = False) -> Path:
        root = self.memory_root.parent / "backups"
        relative = source.relative_to(self.memory_root)
        version = 1
        while True:
            if conflict:
                # A distinct recovery ID keeps the ordinary same-ID deduplication
                # from suppressing this branch when the primary task is healthy.
                backup = root / "chat-conflicts" / f"recovered-{source.name}-v{version}"
                if not backup.exists() and self._index.row(backup.name) is not None:
                    version += 1
                    continue
            else:
                name = "chat-migration" if version == 1 else f"chat-migration-v{version}"
                backup = root / name / relative
            if not backup.exists():
                break
            if self._same_chat(source, backup):
                return backup
            version += 1

        backup.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=backup.parent) as temp:
            copy = Path(temp) / "original"
            shutil.copytree(source, copy, symlinks=True)
            if not self._same_chat(source, copy):
                raise ValueError(f"Incomplete chat backup: {source}")
            self._publish_directory(copy, backup)
        return backup

    def _publish_directory(self, staged: Path, destination: Path, *,
                           replacement: Path | None = None) -> None:
        for directory, _, files in os.walk(staged, topdown=False):
            for name in files:
                path = Path(directory) / name
                if not path.is_symlink():
                    fsync_file(path)
            fsync_directory(Path(directory))
        fsync_directory(staged.parent)
        if replacement is not None:
            # Staging may take time. Never displace edits made after the backup.
            if not self._same_chat(destination, replacement):
                raise ValueError(f"Task changed during migration: {destination}")
            destination.rename(staged.parent / "previous")
            fsync_directory(destination.parent)
            fsync_directory(staged.parent)
        staged.rename(destination)
        fsync_directory(staged.parent)
        # Parent directories for a new project or backup version may also be new.
        for parent in destination.parents:
            fsync_directory(parent)
            if parent == self.memory_root.parent:
                break

    def _publish_chat_task(self, source: Path, target: Path, task: dict, events: list,
                           *, replacement: Path | None = None) -> None:
        target.parent.parent.mkdir(parents=True, exist_ok=True)
        # Stage outside sessions/* so an index rebuild never sees half a task.
        with TemporaryDirectory(dir=target.parent.parent) as temp:
            staged = Path(temp) / "task"
            staged.mkdir()
            for name in self._chat_files(source, attachments=True):
                item = source / name
                if item.is_dir() and not item.is_symlink():
                    shutil.copytree(item, staged / item.name, symlinks=True)
                else:
                    shutil.copy2(item, staged / item.name, follow_symlinks=False)
            self._events.rewrite(staged / "events.jsonl", events)
            task["legacy_chat_event_bytes"] = (staged / "events.jsonl").stat().st_size
            self._manifests.write(staged / "manifest.json", task)
            self._publish_directory(staged, target.parent, replacement=replacement)

    def move_session(self, session_id: str, target_project: str) -> dict[str, Any]:
        """Purpose: Move a session to another project of the same space.

        Rewrites every event's ``project``, appends ``session_project_moved``, drops the
        source project's memory state and chunks, and refreshes the compact projection. A
        session already consolidated into its project cannot move (ValueError).
        """
        target_project = validate_name(target_project, "project")
        with self._lock:
            manifest = self.load_manifest(session_id)
            space = manifest["space"]
            source_project = str(manifest["project"])
            if source_project == target_project:
                return manifest
            if self._compact.is_consolidated(space, source_project, session_id):
                raise ValueError(
                    "thread has already been consolidated into its current project"
                )

            source_directory = session_directory(
                self.memory_root, space, source_project, session_id,
            )
            target_directory = session_directory(
                self.memory_root, space, target_project, session_id,
            )
            if target_directory.exists():
                raise ValueError(f"target session already exists: {target_directory}")

            events = self._events.read(self._events.path(space, source_project, session_id))
            moved_at = now_iso()
            for event in events:
                event["project"] = target_project
            last_written_seq = int(events[-1]["seq"]) if events else 0
            next_seq = max(int(manifest.get("last_event_seq", 0)), last_written_seq) + 1
            events.append(
                {
                    "schema_version": EVENT_SCHEMA_VERSION,
                    "id": new_event_id(),
                    "seq": next_seq,
                    "session_id": session_id,
                    "space": space,
                    "project": target_project,
                    "type": "session_project_moved",
                    "actor": "system",
                    "created_at": moved_at,
                    "data": {
                        "previous_project": source_project,
                        "project": target_project,
                    },
                }
            )

            target_directory.parent.mkdir(parents=True, exist_ok=True)
            source_directory.replace(target_directory)
            self._events.forget(session_id)
            self._native.forget(session_id)
            manifest["project"] = target_project
            manifest["last_event_seq"] = next_seq
            manifest["updated_at"] = moved_at
            target_manifest = self._manifests.path(space, target_project, session_id)
            self._events.rewrite(self._events.path(space, target_project, session_id), events)
            self._manifests.write(target_manifest, manifest)
            self._index.upsert(manifest, target_manifest)
            self._compact.discard(space, source_project, session_id)
            self.refresh_compact(session_id)
            return self.load_manifest(session_id)

    def refresh_compact(
        self, session_id: str, *, materialize: bool = True, preserve_updated_at: bool = False,
    ) -> dict[str, Any] | None:
        """Update compact and its index; rebuild only when the incremental cache is invalid.

        Output: The legacy logical payload, or None when only the commit is needed.
        Query-time repair preserves visible recency with preserve_updated_at=True.
        """
        with self._lock:
            manifest = self.load_manifest(session_id)
            if manifest.get("native_history"):
                return None
            revision = self._events.revision(session_id, self._events.path(
                manifest["space"], manifest["project"], session_id,
            ))
            refreshed = self._compact.refresh(
                manifest, self._events, revision, materialize=materialize,
            )
            if preserve_updated_at:
                manifest.update(refreshed["manifest"])
                path = self._manifests.path(manifest["space"], manifest["project"], session_id)
                self._manifests.write(path, manifest)
                self._index.upsert(manifest, path)
            else:
                self.update_manifest(session_id, **refreshed["manifest"])
            return refreshed["payload"]

    def find_by_native_session(
        self,
        *,
        provider: str,
        native_session_id: str,
        space: str = "productivity",
    ) -> dict[str, Any] | None:
        self._ensure_index()
        path = self._index.native_manifest_path(
            provider=provider, native_session_id=native_session_id, space=validate_space(space),
        )
        return None if path is None else self._manifests.read_raw(Path(path))

    def export_legacy_compact(self, session_id: str) -> dict[str, Any]:
        """Export v2 compact and legacy search rows before running an older application."""
        with self._lock:
            exported = self._compact.export_legacy(self.load_manifest(session_id), self._events)
            self.update_manifest(session_id, **exported["manifest"])
            return exported["payload"]

    def list_sessions(
        self,
        *,
        space: str | None = None,
        project: str | None = None,
        status: str | None = None,
    ) -> list[dict[str, Any]]:
        self._ensure_index()
        return self._index.rows(
            space=validate_space(space) if space is not None else None,
            project=validate_name(project, "project") if project is not None else None,
            status=status,
        )

    def _ensure_index(self) -> None:
        """Purpose: Open the index; when its file was missing, rebuild it from the manifests."""
        with self._lock:
            if self._index.ensure():
                self.rebuild_index()

    def rebuild_index(self) -> int:
        with self._lock:
            manifests = self._manifests.scan()
            self._index.replace_all(manifests)
        return len(manifests)
