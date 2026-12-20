"""The desktop adopts legacy sessions before it serves the first request."""

import asyncio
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


def test_backup_failure_leaves_original_in_place(tmp_path, monkeypatch):
    service = _service(tmp_path)
    source = legacy(service.store)

    def fail(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(shutil, "copytree", fail)
    with pytest.raises(OSError, match="disk full"):
        restart(service)
    assert source.is_dir()
    assert service.store.load_manifest("legacy")["space"] == "non_productivity"
    assert not service.store.list_sessions(space="productivity")


def test_interrupted_publication_recovers_without_duplicate_or_lost_history(tmp_path, monkeypatch):
    service = _service(tmp_path)
    source = legacy(service.store)
    before = (source / "events.jsonl").read_bytes()
    with monkeypatch.context() as patch:
        def fail(*args, **kwargs):
            raise OSError("interrupted")

        patch.setattr(SessionStore, "refresh_compact", fail)
        with pytest.raises(OSError, match="interrupted"):
            restart(service)
    assert (source / "events.jsonl").read_bytes() == before
    service = restart(service)
    assert not source.exists()
    assert [row["id"] for row in service.store.list_sessions()] == ["legacy"]
    assert service.store.load_manifest("legacy")["space"] == "productivity"
