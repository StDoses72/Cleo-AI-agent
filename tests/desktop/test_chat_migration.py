"""The desktop adopts legacy sessions before it serves the first request."""

import asyncio
import json
import shutil

import pytest

from cleo.desktop.service import DesktopService
from cleo.memory.paths import session_directory
from cleo.sessions.store import SessionStore
from tests.desktop.test_service import FakeRuntime, _service


def restart(service):
    settings = service.settings
    return DesktopService(settings_model=settings, runtime=FakeRuntime(),
                          store=SessionStore(settings.MEMORY_DIR), adapter=service._adapter())


def legacy(store, key="legacy", *, project="notes", status="completed"):
    store.create_session(session_id=key, space="non_productivity", project=project,
                         provider="cleo", owner_type="user", native_session_id="old-cli",
                         cwd="/old-root", parent_session_id="old-parent")
    store.append_events(
        session_id=key, space="non_productivity", project=project, events=[
            {"id": "q", "type": "user_message", "actor": "user", "content": "question"},
            {"id": "a", "type": "assistant_message", "actor": "assistant", "content": "reply"},
            {"id": "later", "type": "user_message", "actor": "user", "content": "hidden"},
            {"type": "rewind", "actor": "user", "data": {"turn_id": "later"}},
        ], manifest_updates={
            "title": "My notes", "status": status, "routing_task_id": "old",
            "runtime_options": {"chat_profile": {"model": "gone", "backend": "api"}},
        },
    )
    store.refresh_compact(key)
    source = session_directory(store.memory_root, "non_productivity", project, key)
    (source / "attachment.txt").write_bytes(b"local content")
    return source


def test_migration_preserves_original_files_and_rebuilds_task_history(tmp_path):
    service = _service(tmp_path)
    source = legacy(service.store)
    original = service.store.load_manifest("legacy")
    events = service.store.read_events("legacy")
    files = {file.name: file.read_bytes() for file in source.iterdir() if file.is_file()}
    legacy(service.store, "archived", project="general", status="archived")
    legacy(service.store, "interrupted", status="running")
    service = restart(service)
    backup = tmp_path / "backups/chat-migration" / source.relative_to(service.store.memory_root)
    assert not source.exists()
    assert {file.name: file.read_bytes() for file in backup.iterdir() if file.is_file()} == files
    task = service.store.load_manifest("legacy")
    for field in ("id", "title", "created_at", "updated_at", "last_query_at", "status"):
        assert task[field] == original[field]
    assert task["cwd"] == str(tmp_path / "workspace/workspaces/general")
    assert task["provider"] == "codex"
    assert not task.get("native_session_id") and not task.get("runtime_options")
    assert not task.get("parent_session_id") and not task.get("routing_task_id")
    assert service.store.read_events("legacy") == [
        dict(event, space="productivity", project="general") for event in events
    ]
    target = session_directory(service.store.memory_root, "productivity", "general", "legacy")
    assert (target / "attachment.txt").read_bytes() == b"local content"
    assert service.store.load_manifest("interrupted")["status"] == "interrupted"
    assert not service.store.list_sessions(space="non_productivity")
    service.store.rebuild_index()
    service = restart(service)
    assert service.store.load_manifest("legacy") == task
    assert len(service.store.list_sessions()) == 3

    async def check():
        workspace = await service.load_workspace()
        assert set(workspace["backend"]["commands"]) == {"productivity"}
        assert workspace["backend"]["recoverableChatBackups"] == 0
        assert {item["space"] for item in workspace["projects"]} == {"productivity"}
        assert {item["id"] for item in workspace["threads"]} == {"legacy", "interrupted"}
        assert [item["id"] for item in (await service.list_archived())["threads"]] == ["archived"]
        await service.unarchive_thread(thread_id="archived")
        thread = await service.load_thread(thread_id="legacy")
        assert thread["projectId"] == "productivity:general" and thread["parentId"] is None
        assert [item["content"] for item in thread["items"] if item["type"] == "message"] == [
            "question", "reply",
        ]
        assert await service.prepare_thread(thread_id="legacy") == {"preparing": False}
        with pytest.raises(ValueError):
            await service.create_thread(space="chat", project_id_value="chat:general")
        with pytest.raises(ValueError):
            await service.add_project(space="chat", project_path=str(tmp_path))

    asyncio.run(check())


def test_backup_failure_leaves_original_in_place(tmp_path, monkeypatch, caplog):
    service = _service(tmp_path)
    source = legacy(service.store)

    def fail(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(shutil, "copytree", fail)
    restart(service)
    assert "disk full" in caplog.text
    assert source.is_dir()
    assert service.store.load_manifest("legacy")["space"] == "non_productivity"
    assert not service.store.list_sessions(space="productivity")


@pytest.mark.parametrize("damage", ["none", "empty", "partial", "invalid", "id", "seq", "content"])
def test_interrupted_publication_recovers_without_duplicate_or_lost_history(
    tmp_path, monkeypatch, damage,
):
    service = _service(tmp_path)
    source = legacy(service.store)
    before = (source / "events.jsonl").read_bytes()
    with monkeypatch.context() as patch:
        def fail(*args, **kwargs):
            raise OSError("interrupted")

        patch.setattr(SessionStore, "refresh_compact", fail)
        restart(service)
    assert (source / "events.jsonl").read_bytes() == before
    target = session_directory(service.store.memory_root, "productivity", "general", "legacy")
    log = target / "events.jsonl"
    expected = [dict(json.loads(line), space="productivity", project="general")
                for line in before.splitlines()]
    if damage == "empty":
        log.write_bytes(b"")
    elif damage == "invalid":
        log.write_bytes(log.read_bytes()[:-4])
    elif damage != "none":
        records = [event.copy() for event in expected]
        if damage == "partial":
            records = records[:2]
        elif damage == "seq":
            records[-1]["seq"] += 1
        else:
            records[1][damage] = "other"
        log.write_text("".join(json.dumps(entry) + "\n" for entry in records))
    service = restart(service)
    assert service.store.read_events("legacy") == expected
    assert not source.exists()
    assert [row["id"] for row in service.store.list_sessions()] == ["legacy"]
    assert service.store.load_manifest("legacy")["space"] == "productivity"


def test_changed_chat_gets_versioned_backup_and_one_failure_does_not_block_others(
    tmp_path, monkeypatch, caplog,
):
    service = _service(tmp_path)
    source = legacy(service.store)
    legacy(service.store, "other")
    publish = SessionStore._publish_chat_task

    def interrupt(self, backup, target, task, events, **kwargs):
        if task["id"] == "legacy":
            raise OSError("interrupted after backup")
        publish(self, backup, target, task, events, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(SessionStore, "_publish_chat_task", interrupt)
        service = restart(service)
    assert "interrupted after backup" in caplog.text
    assert service.store.load_manifest("other")["space"] == "productivity"
    assert service.store.load_manifest("legacy")["space"] == "non_productivity"
    before = (source / "events.jsonl").read_bytes()
    service.store.append_event(
        space="non_productivity", project="notes", session_id="legacy",
        event_type="user_message", actor="user", content="after interruption",
    )
    after = (source / "events.jsonl").read_bytes()
    service = restart(service)
    assert not source.exists()
    relative = source.relative_to(service.store.memory_root) / "events.jsonl"
    assert (tmp_path / "backups/chat-migration" / relative).read_bytes() == before
    assert (tmp_path / "backups/chat-migration-v2" / relative).read_bytes() == after
    assert service.store.read_events("legacy")[-1]["content"] == "after interruption"
    service.store.delete_session("legacy")
    restored = asyncio.run(service.restore_chat_backups())
    assert restored["backend"]["recoverableChatBackups"] == 0
    assert service.store.read_events("legacy")[-1]["content"] == "after interruption"


def test_migration_backup_recovers_truncated_history_even_after_source_cleanup(tmp_path):
    service = _service(tmp_path)
    source = legacy(service.store)
    service = restart(service)
    assert not source.exists()
    target = session_directory(service.store.memory_root, "productivity", "general", "legacy")
    log = target / "events.jsonl"
    log.write_bytes(b"".join(log.read_bytes().splitlines(keepends=True)[:2]))
    service = restart(service)
    assert asyncio.run(service.load_workspace())["backend"]["recoverableChatBackups"] == 1
    restored = asyncio.run(service.restore_chat_backups())
    assert restored["backend"]["recoverableChatBackups"] == 0
    assert service.store.read_events("restored-legacy")[2]["content"] == "reply"


def test_migration_flush_failure_preserves_source_for_retry(tmp_path, monkeypatch):
    service = _service(tmp_path)
    source = legacy(service.store)
    from cleo.sessions.files import fsync_file

    def interrupt(path):
        if path.name == "events.jsonl" and path.parent.name == "task":
            raise OSError("flush failed")
        fsync_file(path)

    with monkeypatch.context() as patch:
        patch.setattr("cleo.sessions.store.fsync_file", interrupt)
        restart(service)
    assert source.exists()
    assert not session_directory(service.store.memory_root, "productivity", "general",
                                 "legacy").exists()
    service = restart(service)
    assert not source.exists()
    assert service.store.read_events("legacy")[2]["content"] == "reply"


def interrupted_publication(service, monkeypatch):
    source = legacy(service.store)
    target = session_directory(service.store.memory_root, "productivity", "general", "legacy")

    def fail(*args, **kwargs):
        raise OSError("interrupted before indexing")

    with monkeypatch.context() as patch:
        patch.setattr(service.store._index, "upsert", fail)
        service.store.migrate_chats(provider="codex", workspace=service._general_workspace)
    assert source.exists() and target.exists()
    return source, target


@pytest.mark.parametrize("task_appends", [1, 2])
def test_divergent_histories_recover_both_branches(tmp_path, monkeypatch, task_appends):
    service = _service(tmp_path)
    source, target = interrupted_publication(service, monkeypatch)
    service.store.append_event(space="non_productivity", project="notes", session_id="legacy",
                               actor="user", event_type="user_message", content="chat branch")
    if task_appends > 1:
        (source / "attachment.txt").write_text("chat branch")
    service.store.rebuild_index()
    for _ in range(task_appends):
        service.store.append_event(space="productivity", project="general", session_id="legacy",
                                   actor="user", event_type="user_message", content="task branch")
    if task_appends > 1:
        (target / "attachment.txt").write_text("task branch")
    service = restart(restart(service))
    assert asyncio.run(service.load_workspace())["backend"]["recoverableChatBackups"] == 1
    restored = asyncio.run(service.restore_chat_backups())
    assert restored["backend"]["recoverableChatBackups"] == 0
    service.store.rebuild_index()
    service = restart(service)
    branches = {}
    for row in service.store.list_sessions(space="productivity"):
        events = service.store.read_events(row["id"])
        folder = target.with_name(row["id"])
        attachment = events[-1]["content"] if task_appends > 1 else "local content"
        assert (folder / "attachment.txt").read_text() == attachment
        branches[events[-1]["content"]] = len(events)
    assert branches == {"task branch": 5 + task_appends, "chat branch": 6}
    assert asyncio.run(service.load_workspace())["backend"]["recoverableChatBackups"] == 0


def test_retry_republishes_changed_and_new_attachments(tmp_path, monkeypatch):
    service = _service(tmp_path)
    source, target = interrupted_publication(service, monkeypatch)
    (source / "attachment.txt").write_bytes(b"fresh content")
    (source / "files").mkdir()
    (source / "files" / "another.txt").write_bytes(b"also new")
    restart(service)
    assert not source.exists()
    assert (target / "attachment.txt").read_bytes() == b"fresh content"
    assert (target / "files" / "another.txt").read_bytes() == b"also new"


def test_task_only_attachment_and_source_update_survive_retry(tmp_path, monkeypatch):
    service = _service(tmp_path)
    source, target = interrupted_publication(service, monkeypatch)
    (target / "only-on-task.txt").write_text("keep this")
    (source / "attachment.txt").write_bytes(b"edited")
    service = restart(service)
    assert asyncio.run(service.load_workspace())["backend"]["recoverableChatBackups"] == 1
    assert asyncio.run(service.restore_chat_backups())["backend"]["recoverableChatBackups"] == 0
    folders = [target.with_name(row["id"]) for row in service.store.list_sessions()]
    assert len(folders) == 2
    assert {p.read_bytes() for folder in folders for p in folder.glob("*.txt")} == {
        b"keep this", b"local content", b"edited",
    }


def test_retry_handles_attachment_removal_and_metadata_change(tmp_path, monkeypatch):
    service = _service(tmp_path)
    source, target = interrupted_publication(service, monkeypatch)
    (source / "attachment.txt").unlink()
    service.store.rename_session("legacy", "renamed after interruption")
    service = restart(service)
    assert not (target / "attachment.txt").exists()
    assert service.store.load_manifest("legacy")["title"] == "renamed after interruption"
    assert asyncio.run(service.load_workspace())["backend"]["recoverableChatBackups"] == 0


def test_recovery_retries_index_failure_without_duplicate_or_lost_files(tmp_path, monkeypatch):
    service = _service(tmp_path)
    source, target = interrupted_publication(service, monkeypatch)
    (target / "attachment.txt").write_text("task change")
    (source / "attachment.txt").write_text("chat change")
    service = restart(service)

    def fail(*args, **kwargs):
        raise OSError("restore interrupted before indexing")

    with monkeypatch.context() as patch:
        patch.setattr(service.store._index, "upsert", fail)
        with pytest.raises(OSError, match="restore interrupted"):
            asyncio.run(service.restore_chat_backups())
    service = restart(service)
    workspace = asyncio.run(service.restore_chat_backups())
    assert workspace["backend"]["recoverableChatBackups"] == 0
    assert len(workspace["threads"]) == 2
    assert {(target.with_name(row["id"]) / "attachment.txt").read_text()
            for row in workspace["threads"]} == {"task change", "chat change"}


def test_task_changed_during_republication_is_not_discarded(tmp_path, monkeypatch):
    service = _service(tmp_path)
    source, target = interrupted_publication(service, monkeypatch)
    (source / "attachment.txt").write_text("chat change")
    publish = SessionStore._publish_chat_task

    def delayed(*args, **kwargs):
        (target / "attachment.txt").write_text("late task edit")
        publish(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(SessionStore, "_publish_chat_task", delayed)
        restart(service)
    assert source.exists()
    assert (target / "attachment.txt").read_text() == "late task edit"
    assert asyncio.run(restart(service).load_workspace())["backend"]["recoverableChatBackups"] == 1


def test_attachment_only_conflict_can_be_recovered_without_messages(tmp_path, monkeypatch):
    service = _service(tmp_path)
    service.store.create_session(session_id="draft", space="non_productivity", project="notes",
                                 provider="cleo", owner_type="user")
    source = session_directory(service.store.memory_root, "non_productivity", "notes", "draft")
    target = session_directory(service.store.memory_root, "productivity", "general", "draft")
    (source / "attachment.txt").write_text("initial")

    def fail(*args, **kwargs):
        raise OSError("interrupted after publication")

    with monkeypatch.context() as patch:
        patch.setattr(SessionStore, "refresh_compact", fail)
        restart(service)
    (source / "attachment.txt").write_text("chat change")
    (target / "attachment.txt").write_text("task change")
    service = restart(service)
    assert asyncio.run(service.load_workspace())["backend"]["recoverableChatBackups"] == 1
    workspace = asyncio.run(service.restore_chat_backups())
    assert workspace["backend"]["recoverableChatBackups"] == 0
    assert {(target.with_name(row["id"]) / "attachment.txt").read_text()
            for row in workspace["threads"]} == {"task change", "chat change"}
