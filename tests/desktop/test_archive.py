"""Recoverable desktop archives, including native threads and persistent navigation."""

import asyncio
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from cleo.desktop.service import DesktopService
from cleo.harnesses.adapter import AgentAdapter
from cleo.runtime.state import Runtime
from tests.desktop.test_service import FakeAdapter, _service


@pytest.fixture
def desktop(tmp_path, monkeypatch):
    import cleo.config.settings as config

    service = _service(tmp_path)
    service.settings.RUNTIME_STATE_PATH = tmp_path / "runtime.json"
    monkeypatch.setattr(config, "settings", service.settings)
    service.runtime = Runtime()
    service._adapter_instance = FakeAdapter(service.store)
    return service


def add(service, key, *, project="workspace", parent=None, **changes):
    service.store.create_session(
        session_id=key, space="productivity", project=project, provider="codex",
        owner_type="user", parent_session_id=parent, native_session_id=f"native-{key}",
    )
    service.store.update_manifest(key, title=key, **changes)


def ids(workspace):
    return {item["id"] for item in workspace["threads"]}


def test_project_restart_and_restore_preserve_files_history_and_space(desktop, tmp_path):
    async def scenario():
        folder = tmp_path / "app"
        folder.mkdir()
        (folder / "work.txt").write_text("keep")
        await desktop.add_project(space="productivity", project_path=str(folder))
        add(desktop, "a", project="app", status="failed", error="original failure")
        add(desktop, "b", project="app")
        desktop._activate(desktop.store.load_manifest("a"))
        workspace = await desktop.archive_project(project_id_value="productivity:app")
        assert not ids(workspace)
        assert workspace["activeThreadId"] is None
        assert desktop.runtime.current_thread_id is None
        assert "a" not in desktop.runtime.recent_threads["productivity"]
        assert all(desktop.store.load_manifest(key)["status"] == "archived" for key in ("a", "b"))

        reopened = DesktopService(settings_model=desktop.settings, runtime=Runtime(),
                                  adapter=FakeAdapter(desktop.store))
        workspace = await reopened.load_workspace()
        projects = {item["id"] for item in workspace["projects"]}
        assert "productivity:app" not in projects
        assert all(p.startswith("productivity:") for p in projects)
        assert not ids(workspace)
        archive = await reopened.list_archived()
        assert archive == await desktop.list_archived()
        assert archive["projects"][0]["id"] == "productivity:app"
        assert datetime.fromisoformat(archive["projects"][0]["archivedAt"]).tzinfo
        assert not archive["threads"]
        restored = await reopened.unarchive_project(project_id_value="productivity:app")
        assert ids(restored) == {"a", "b"}
        assert reopened.store.load_manifest("a")["status"] == "failed"
        assert reopened.store.load_manifest("a")["error"] == "original failure"
        assert Runtime().project_path("productivity", "app") == str(folder.resolve())
        assert (folder / "work.txt").read_text() == "keep"
        assert await reopened.list_archived() == {"projects": [], "threads": []}

    asyncio.run(scenario())


def test_nested_tasks_follow_parent_but_a_fork_is_independent(desktop):
    async def scenario():
        add(desktop, "root")
        add(desktop, "worker", parent="root", routing_task_id="t")
        add(desktop, "node", parent="worker", workflow_session={"nodeId": "n"})
        add(desktop, "fork", parent="root")
        result = await desktop.archive_thread(thread_id="root")
        assert ids(result) == {"fork"}
        assert ids(await desktop.list_archived()) == {"root"}
        for key in ("root", "worker", "node"):
            assert desktop.store.load_manifest(key)["status"] == "archived"
        with pytest.raises(ValueError, match="恢复"):
            await desktop.load_thread(thread_id="node")
        assert ids(await desktop.unarchive_thread(thread_id="root")) == {
            "root", "worker", "node", "fork"}
        assert not ids(await desktop.list_archived())

    asyncio.run(scenario())


@pytest.mark.parametrize("busy", ["running", "approval", "question", "status", "workflow"])
def test_busy_descendant_blocks_whole_group_before_any_side_effect(desktop, busy):
    async def scenario():
        add(desktop, "root")
        add(desktop, "child", parent="root", routing_task_id="t")
        if busy == "running":
            desktop._runs.start("child", asyncio.current_task(), "live")
        elif busy == "approval":
            desktop._runs.add_approval("child", {"id": "approval"})
        elif busy == "question":
            desktop._productivity_sessions["child"] = object()
            desktop._adapter().pending_questions = lambda key: [{"id": "q"}]
        elif busy == "workflow":
            desktop.store.update_manifest("child", workflow_run_id="a" * 16)
            desktop._workflow_runs.load = lambda key: {"status": "waiting"} if key else None
        else:
            desktop.store.update_manifest("child", status="running")
        desktop._adapter().archive_session = AsyncMock()
        with pytest.raises(ValueError, match="审批"):
            await desktop.archive_thread(thread_id="root")
        with pytest.raises(ValueError, match="审批"):
            await desktop.archive_project(project_id_value="productivity:workspace")
        desktop._adapter().archive_session.assert_not_awaited()
        assert await desktop.list_archived() == {"projects": [], "threads": []}

    asyncio.run(scenario())


def test_task_and_legacy_archive_can_be_restored_or_deleted(desktop):
    async def scenario():
        thread = await desktop.create_thread(
            space="productivity", project_id_value="productivity:general",
        )
        key = thread["id"]
        desktop.store.append_event(space="productivity", project="general", session_id=key,
                                   actor="user", event_type="user_message", content="keep me")
        assert not ids(await desktop.archive_thread(thread_id=key))
        assert ids(await desktop.list_archived()) == {key}
        assert ids(await desktop.unarchive_thread(thread_id=key)) == {key}
        desktop.store.update_manifest(key, status="archived", pre_archive_status=None)
        assert not ids(await desktop.load_workspace())
        assert ids(await desktop.unarchive_thread(thread_id=key)) == {key}
        assert desktop.store.load_manifest(key)["status"] == "closed"
        await desktop.archive_thread(thread_id=key)
        await desktop.delete_thread(thread_id=key)
        assert not ids(await desktop.list_archived())

    asyncio.run(scenario())


def test_codex_native_archive_without_live_route_and_restore_after_restart(desktop, tmp_path):
    from cleo.integrations.harnesses.codex import CodexProvider

    async def scenario():
        add(desktop, "cold")
        client = AsyncMock()
        client.__aenter__.return_value = client
        for archive in (True, False):
            provider = CodexProvider(default_model=None)
            provider._client = lambda: client
            adapter = AgentAdapter(tmp_path, session_store=desktop.store)
            adapter.register(provider)
            desktop._adapter_instance = adapter
            if archive:
                await desktop.archive_thread(thread_id="cold")
                client.thread_archive.assert_awaited_once_with("native-cold")
            else:
                await desktop.unarchive_thread(thread_id="cold")
                client.thread_unarchive.assert_awaited_once_with("native-cold")
        assert desktop.store.load_manifest("cold")["status"] == "created"

    asyncio.run(scenario())


def test_provider_failure_rolls_back_parent_and_local_only_restore(desktop, tmp_path):
    async def scenario():
        add(desktop, "root")
        add(desktop, "worker", parent="root", routing_task_id="t")
        provider = SimpleNamespace(name="codex", archive_native_session=AsyncMock(
            side_effect=[None, RuntimeError("busy elsewhere")]), unarchive_session=AsyncMock())
        adapter = AgentAdapter(tmp_path, session_store=desktop.store)
        adapter.register(provider)
        desktop._adapter_instance = adapter
        with pytest.raises(RuntimeError, match="busy elsewhere"):
            await desktop.archive_thread(thread_id="root")
        provider.unarchive_session.assert_awaited_once_with("native-root")
        assert not ids(await desktop.list_archived())
        adapter.unregister("codex")
        await desktop.archive_thread(thread_id="root")
        assert ids(await desktop.unarchive_thread(thread_id="root")) == {"root", "worker"}

    asyncio.run(scenario())


def test_slash_archive_uses_same_group_without_resuming_a_cold_session(desktop):
    async def scenario():
        add(desktop, "task")
        add(desktop, "worker", parent="task", routing_task_id="t")
        emitted = AsyncMock()
        await desktop.stream_turn(thread_id="task", prompt="/archive", attachments=[], emit=emitted)
        assert ids(await desktop.list_archived()) == {"task"}
        assert desktop.store.load_manifest("worker")["status"] == "archived"
        assert emitted.await_args.args[0]["type"] == "refresh"
        assert ids(await desktop.load_workspace()) == {"productivity-test"}

    asyncio.run(scenario())


def test_empty_project_can_be_removed_from_archive_without_touching_folder(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        folder = tmp_path / "empty"
        folder.mkdir()
        result = await service.add_project(space="productivity", project_path=str(folder))
        key = result["selectedProjectId"]
        await service.archive_project(project_id_value=key)
        assert (await service.list_archived())["projects"][0]["id"] == key
        await service.remove_project(project_id_value=key)
        assert (await service.list_archived())["projects"] == []
        assert folder.is_dir()

    asyncio.run(scenario())


def test_delete_archived_parent_does_not_surface_orphan_tasks_or_delete_forks(desktop):
    async def scenario():
        add(desktop, "task")
        add(desktop, "worker", parent="task", routing_task_id="t")
        add(desktop, "fork", parent="task")
        await desktop.archive_thread(thread_id="task")
        result = await desktop.delete_thread(thread_id="task")
        assert ids(result) == {"fork"}
        assert not ids(await desktop.list_archived())
        assert [row["id"] for row in desktop.store.list_sessions()] == ["fork"]

    asyncio.run(scenario())
