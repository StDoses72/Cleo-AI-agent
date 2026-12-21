from pathlib import Path

import pytest

import cleo.sessions.manifests as manifests_module
from cleo.memory.paths import compact_path, events_path, manifest_path
from cleo.memory.state import get_session_source, mark_consolidated
from cleo.memory.store import search_conversation_history
from cleo.sessions.messages import StoredMessage
from cleo.sessions.store import SessionStore


@pytest.mark.parametrize("reopen", [False, True])
@pytest.mark.parametrize("retry_same_event", [False, True])
def test_append_recovers_after_event_write_outlives_manifest(
    tmp_path, monkeypatch, reopen, retry_same_event,
) -> None:
    store = SessionStore(tmp_path / "memory")
    scope = {"session_id": "recover", "space": "productivity", "project": "cleo"}
    store.create_session(**scope, provider="fake", owner_type="user")
    event = {"type": "user_message", "actor": "user", "content": "hello", "id": "first"}

    def fail_manifest(*_args):
        raise OSError("manifest write failed")

    with monkeypatch.context() as patch:
        patch.setattr(manifests_module, "atomic_write_json", fail_manifest)
        with pytest.raises(OSError, match="manifest write failed"):
            store.append_events(**scope, events=[event])

    persisted = store.read_events("recover")
    assert [item["seq"] for item in persisted] == [1, 2]
    assert store.load_manifest("recover")["last_event_seq"] == 1
    if reopen:
        store = SessionStore(tmp_path / "memory")
    retried = event if retry_same_event else {**event, "id": "second"}
    appended = store.append_events(**scope, events=[retried])
    events = store.read_events("recover")

    assert events[:len(persisted)] == persisted
    assert [item["seq"] for item in events] == ([1, 2] if retry_same_event else [1, 2, 3])
    assert len(appended) == (0 if retry_same_event else 1)
    assert store.load_manifest("recover")["last_event_seq"] == events[-1]["seq"]
    store.refresh_compact("recover")
    assert store.load_manifest("recover")["last_compacted_seq"] == events[-1]["seq"]


@pytest.mark.parametrize("operation", ["move", "compact"])
def test_projections_recover_sequence_from_event_log(tmp_path, monkeypatch, operation) -> None:
    store = SessionStore(tmp_path / "memory")
    scope = {"session_id": "recover", "space": "non_productivity", "project": "general"}
    store.create_session(**scope, provider="cleo", owner_type="user")

    def fail_manifest(*_args):
        raise OSError("manifest write failed")

    with monkeypatch.context() as patch:
        patch.setattr(manifests_module, "atomic_write_json", fail_manifest)
        with pytest.raises(OSError, match="manifest write failed"):
            store.append_event(
                **scope, event_type="user_message", actor="user", content="hello",
            )
    if operation == "move":
        store.move_session("recover", "research")
    else:
        store.refresh_compact("recover")
    events = store.read_events("recover")
    manifest = store.load_manifest("recover")
    assert [event["seq"] for event in events] == list(range(1, len(events) + 1))
    assert manifest["last_event_seq"] == manifest["last_compacted_seq"] == events[-1]["seq"]
    source = get_session_source(
        manifest["space"], manifest["project"], "recover",
        path=tmp_path / "memory/non_productivity/memory_state.json",
    )
    assert source["last_event_seq"] == events[-1]["seq"]


def test_session_store_appends_events_and_updates_manifest(tmp_path: Path) -> None:
    memory_root = tmp_path / "memory"
    store = SessionStore(memory_root)
    session_id = "session-a"
    first_messages = [
        StoredMessage(type="human", content="Design the session store", id="human-1"),
        StoredMessage(type="ai", content="Use append-only JSONL", id="ai-1"),
    ]
    store.sync_langchain_messages(
        session_id=session_id,
        space="non_productivity",
        project="cleo",
        messages=first_messages,
    )
    first_events = store.read_events(session_id)

    store.sync_langchain_messages(
        session_id=session_id,
        space="non_productivity",
        project="cleo",
        messages=[
            *first_messages,
            StoredMessage(type="human", content="Add a manifest", id="human-2"),
            StoredMessage(type="ai", content="The manifest is an atomic projection", id="ai-2"),
        ],
        status="completed",
    )
    all_events = store.read_events(session_id)
    manifest = store.load_manifest(session_id)

    assert all_events[: len(first_events)] == first_events
    assert [event["seq"] for event in all_events] == list(range(1, len(all_events) + 1))
    assert manifest["space"] == "non_productivity"
    assert manifest["project"] == "cleo"
    assert manifest["status"] == "completed"
    assert manifest["title"] == "Design the session store"
    assert manifest["last_event_seq"] == len(all_events)
    assert manifest["last_compacted_seq"] == len(all_events)
    assert store.load_langchain_messages(session_id)[-1].content == (
        "The manifest is an atomic projection"
    )
    assert events_path(memory_root, "non_productivity", "cleo", session_id).is_file()
    assert manifest_path(memory_root, "non_productivity", "cleo", session_id).is_file()
    assert compact_path(memory_root, "non_productivity", "cleo", session_id).is_file()
    for database in (
        memory_root / "sessions.sqlite3",
        memory_root / "non_productivity" / "memory.sqlite3",
    ):
        moved = database.with_suffix(".moved")
        database.replace(moved)
        moved.replace(database)

    renamed = store.rename_session(session_id, "Session storage design")
    assert renamed["title"] == "Session storage design"
    assert store.list_sessions(project="cleo")[0]["title"] == "Session storage design"


def test_session_store_event_id_cache_invalidates_after_another_writer(
    tmp_path: Path,
) -> None:
    memory_root = tmp_path / "memory"
    first_store = SessionStore(memory_root)
    first_store.create_session(
        session_id="session-cache",
        space="non_productivity",
        project="cleo",
        provider="cleo",
        owner_type="user",
    )
    first_store.append_event(
        space="non_productivity",
        project="cleo",
        session_id="session-cache",
        event_type="user_message",
        actor="user",
        content="prime the cache",
        event_id="evt-first",
    )

    second_store = SessionStore(memory_root)
    second_store.append_event(
        space="non_productivity",
        project="cleo",
        session_id="session-cache",
        event_type="assistant_message",
        actor="cleo",
        content="written by another store instance",
        event_id="evt-external",
    )
    appended = first_store.append_events(
        space="non_productivity",
        project="cleo",
        session_id="session-cache",
        events=[
            {
                "type": "assistant_message",
                "actor": "cleo",
                "content": "must not be duplicated",
                "id": "evt-external",
            }
        ],
    )

    assert appended == []
    assert [
        event["id"] for event in first_store.read_events("session-cache")
    ].count("evt-external") == 1


def test_session_store_event_id_cache_survives_failed_append(
    tmp_path: Path,
    monkeypatch,
) -> None:
    memory_root = tmp_path / "memory"
    store = SessionStore(memory_root)
    store.create_session(
        session_id="session-retry",
        space="non_productivity",
        project="cleo",
        provider="cleo",
        owner_type="user",
    )
    event_file = events_path(
        memory_root,
        "non_productivity",
        "cleo",
        "session-retry",
    )
    original_open = Path.open
    should_fail = True

    def flaky_open(path, *args, **kwargs):
        nonlocal should_fail
        if path == event_file and args and args[0] == "a" and should_fail:
            should_fail = False
            raise OSError("simulated append failure")
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", flaky_open)
    with pytest.raises(OSError, match="simulated append failure"):
        store.append_event(
            space="non_productivity",
            project="cleo",
            session_id="session-retry",
            event_type="user_message",
            actor="user",
            content="retry me",
            event_id="evt-retry",
        )

    retried = store.append_event(
        space="non_productivity",
        project="cleo",
        session_id="session-retry",
        event_type="user_message",
        actor="user",
        content="retry me",
        event_id="evt-retry",
    )

    assert retried["id"] == "evt-retry"
    assert [event["id"] for event in store.read_events("session-retry")].count(
        "evt-retry"
    ) == 1


def test_session_store_moves_pending_thread_between_projects(tmp_path: Path) -> None:
    memory_root = tmp_path / "memory"
    store = SessionStore(memory_root)
    session_id = "session-move"
    store.sync_langchain_messages(
        session_id=session_id,
        space="non_productivity",
        project="general",
        messages=[
            StoredMessage(type="human", content="Put this discussion in research", id="human-move"),
            StoredMessage(type="ai", content="We can move it before consolidation.", id="ai-move"),
        ],
    )

    moved = store.move_session(session_id, "research")
    moved_events = store.read_events(session_id)

    assert moved["project"] == "research"
    assert moved["title"] == "Put this discussion in research"
    assert not manifest_path(
        memory_root,
        "non_productivity",
        "general",
        session_id,
    ).exists()
    assert manifest_path(
        memory_root,
        "non_productivity",
        "research",
        session_id,
    ).is_file()
    assert {event["project"] for event in moved_events} == {"research"}
    assert moved_events[-1]["type"] == "session_project_moved"
    assert store.list_sessions(project="general") == []
    assert [row["id"] for row in store.list_sessions(project="research")] == [
        session_id
    ]
    assert get_session_source(
        "non_productivity",
        "general",
        session_id,
        path=memory_root / "non_productivity" / "memory_state.json",
    ) is None
    assert get_session_source(
        "non_productivity",
        "research",
        session_id,
        path=memory_root / "non_productivity" / "memory_state.json",
    ) is not None
    assert search_conversation_history(
        space="non_productivity",
        project="general",
        query="research",
        path=memory_root / "non_productivity" / "memory.sqlite3",
        memory_root=memory_root,
    ) == []
    assert len(
        search_conversation_history(
            space="non_productivity",
            project="research",
            query="research",
            path=memory_root / "non_productivity" / "memory.sqlite3",
            memory_root=memory_root,
        )
    ) == 1


def test_session_store_refuses_to_move_consolidated_thread(tmp_path: Path) -> None:
    memory_root = tmp_path / "memory"
    store = SessionStore(memory_root)
    session_id = "session-consolidated"
    store.sync_langchain_messages(
        session_id=session_id,
        space="non_productivity",
        project="general",
        messages=[
            StoredMessage(type="human", content="Remember this decision", id="human-remember"),
        ],
    )
    manifest = store.load_manifest(session_id)
    mark_consolidated(
        "non_productivity",
        "general",
        session_id,
        str(manifest["source_hash"]),
        durable_memory_count=0,
        no_durable_memory_reason="Nothing durable was extracted.",
        path=memory_root / "non_productivity" / "memory_state.json",
    )

    with pytest.raises(ValueError, match="already been consolidated"):
        store.move_session(session_id, "research")


def test_session_store_deletes_thread_and_derived_conversation_state(tmp_path: Path) -> None:
    memory_root = tmp_path / "memory"
    store = SessionStore(memory_root)
    session_id = "session-delete"
    store.sync_langchain_messages(
        session_id=session_id,
        space="non_productivity",
        project="general",
        messages=[
            StoredMessage(type="human", content="Delete this local history", id="human-delete"),
        ],
    )

    deleted = store.delete_session(session_id)

    assert deleted["id"] == session_id
    assert store.list_sessions() == []
    assert not manifest_path(
        memory_root,
        "non_productivity",
        "general",
        session_id,
    ).exists()
    assert get_session_source(
        "non_productivity",
        "general",
        session_id,
        path=memory_root / "non_productivity" / "memory_state.json",
    ) is None
    assert search_conversation_history(
        space="non_productivity",
        project="general",
        query="local history",
        path=memory_root / "non_productivity" / "memory.sqlite3",
        memory_root=memory_root,
    ) == []
    with pytest.raises(FileNotFoundError):
        store.load_manifest(session_id)


def test_rewind_marker_is_fsynced_before_returning(tmp_path, monkeypatch):
    import os

    store = SessionStore(tmp_path / "memory")
    store.create_session(session_id="rewind-durable", space="non_productivity", project="general",
                         provider="cleo", owner_type="user")
    store.append_event(session_id="rewind-durable", space="non_productivity", project="general",
                       event_type="user_message", actor="user", event_id="turn", content="edit")
    event_path = (tmp_path / "memory/non_productivity/projects/general"
                  / "sessions/rewind-durable/events.jsonl")
    synced = []
    original = os.fsync

    def fsync(fd):
        synced.append(os.fstat(fd).st_ino)
        original(fd)

    monkeypatch.setattr(os, "fsync", fsync)
    store.append_event(session_id="rewind-durable", space="non_productivity", project="general",
                       event_type="rewind", actor="user", data={"turn_id": "turn"})
    assert event_path.stat().st_ino in synced
    assert SessionStore(tmp_path / "memory").read_events("rewind-durable")[-1]["type"] == "rewind"


def test_legacy_chat_history_preserves_nested_provider_fields(tmp_path):
    store = SessionStore(tmp_path)
    raw = {
        "type": "ai", "data": {
            "type": "ai", "id": "old-ai", "content": [{"type": "text", "text": "first"}],
            "tool_calls": [{"id": "call-1", "name": "read", "args": {"file": "notes"}}],
            "usage_metadata": {"input_tokens": 18, "output_tokens": 4, "total_tokens": 22},
            "additional_kwargs": {"custom_field": "retained"},
        },
    }
    scope = {"session_id": "legacy", "project": "general", "space": "non_productivity"}
    store.create_session(**scope, provider="cleo", owner_type="user")
    store.append_events(**scope, events=[{
        "type": "assistant_message", "actor": "assistant", "message": raw,
        "source_message_id": "old-ai", "content": raw["data"]["content"],
    }])
    history = store.load_langchain_messages("legacy")
    assert history[0].model_dump(exclude_unset=True) == raw["data"]
    store.sync_langchain_messages(**scope, messages=history)
    assert [e["message"] for e in store.read_events("legacy") if "message" in e] == [raw]
