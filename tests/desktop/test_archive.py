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


def test_codex_no_rollout_is_local_only_across_project_restart(desktop, tmp_path):
    from openai_codex.errors import JsonRpcError

    from cleo.integrations.harnesses.codex import CodexProvider

    async def scenario():
        add(desktop, "empty")
        add(desktop, "used")
        client = AsyncMock()
        client.__aenter__.return_value = client

        async def archive(native_id):
            if native_id == "native-empty":
                raise JsonRpcError(-32600, f"no rollout found for thread id {native_id}")

        client.thread_archive.side_effect = archive
        provider = CodexProvider(default_model=None)
        provider._client = lambda: client
        adapter = AgentAdapter(tmp_path, session_store=desktop.store)
        adapter.register(provider)
        desktop._adapter_instance = adapter
        project = "productivity:workspace"
        assert not ids(await desktop.archive_project(project_id_value=project))
        assert desktop.store.load_manifest("empty")["native_archived"] is False
        assert desktop.store.load_manifest("used")["native_archived"] is True
        reopened = DesktopService(settings_model=desktop.settings, runtime=Runtime(),
                                  store=desktop.store, adapter=adapter)
        assert ids(await reopened.unarchive_project(project_id_value=project)) == {"empty", "used"}
        client.thread_unarchive.assert_awaited_once_with("native-used")
        client.thread_archive.side_effect = JsonRpcError(
            -32600, "no rollout found for thread id native-other",
        )
        with pytest.raises(JsonRpcError):
            await reopened.archive_thread(thread_id="empty")
        assert reopened.store.load_manifest("empty")["status"] == "created"

    asyncio.run(scenario())


def test_live_codex_without_rollout_releases_route():
    from openai_codex.errors import JsonRpcError

    from cleo.integrations.harnesses.codex import CodexProvider

    async def scenario():
        provider = CodexProvider(default_model=None)
        client = AsyncMock()
        client.thread_archive.side_effect = JsonRpcError(
            -32600, "no rollout found for thread id unused",
        )
        provider._sessions["live"] = SimpleNamespace(
            lock=asyncio.Lock(), active_turn=None, thread=SimpleNamespace(id="unused"),
            client=client,
        )
        assert await provider.archive_session("live") is False
        assert "live" not in provider._sessions
        client.close.assert_awaited_once()

    asyncio.run(scenario())


def test_project_undo_only_restores_members_of_that_archive_after_restart(desktop):
    async def scenario():
        add(desktop, "previous")
        add(desktop, "visible")
        add(desktop, "other-project-child", parent="visible", project="general",
            routing_task_id="job")
        await desktop.archive_thread(thread_id="previous")
        previous = desktop.store.load_manifest("previous")
        await desktop.archive_project(project_id_value="productivity:workspace")
        reopened = DesktopService(settings_model=desktop.settings, runtime=Runtime(),
                                  adapter=FakeAdapter(desktop.store))
        restored = await reopened.unarchive_project(project_id_value="productivity:workspace")
        assert ids(restored) == {"visible", "other-project-child"}
        assert ids(await reopened.list_archived()) == {"previous"}
        assert reopened.store.load_manifest("previous") == previous

    asyncio.run(scenario())


def test_project_reservation_blocks_creation_and_move_until_archive_finishes(desktop, tmp_path):
    async def scenario():
        add(desktop, "root")
        add(desktop, "neighbor", project="general")
        entered = asyncio.Event()
        resume = asyncio.Event()

        async def pause(key):
            entered.set()
            await resume.wait()

        desktop._adapter().archive_session = pause
        project = "productivity:workspace"
        pending = asyncio.create_task(desktop.archive_project(project_id_value=project))
        await asyncio.wait_for(entered.wait(), timeout=5)
        try:
            with pytest.raises(ValueError, match="请稍后重试"):
                await desktop.create_thread(space="productivity", project_id_value=project)
            with pytest.raises(ValueError, match="请稍后重试"):
                await desktop.move_thread(thread_id="neighbor", project_id_value=project)
            desktop._productivity_sessions["neighbor"] = SimpleNamespace(project_path=str(tmp_path))
            with pytest.raises(ValueError, match="请稍后重试"):
                await desktop.stream_turn(
                    thread_id="neighbor", prompt="/cd workspace", attachments=[], emit=AsyncMock(),
                )
            assert {row["id"] for row in desktop.store.list_sessions()} == {"neighbor", "root"}
            assert desktop._adapter().created_with is None
            assert desktop.store.load_manifest("neighbor")["project"] == "general"
        finally:
            resume.set()
            await pending
        await desktop.unarchive_project(project_id_value=project)
        await desktop.create_thread(space="productivity", project_id_value=project)

    asyncio.run(scenario())


def test_archive_rejects_already_inflight_creation(desktop):
    async def scenario():
        entered = asyncio.Event()
        resume = asyncio.Event()
        create = desktop._adapter().create_session

        async def pause(*args, **kwargs):
            entered.set()
            await resume.wait()
            return await create(*args, **kwargs)

        desktop._adapter().create_session = pause
        project = "productivity:general"
        pending = asyncio.create_task(
            desktop.create_thread(space="productivity", project_id_value=project),
        )
        await asyncio.wait_for(entered.wait(), timeout=5)
        try:
            with pytest.raises(ValueError, match="请稍后重试"):
                await desktop.archive_project(project_id_value=project)
        finally:
            resume.set()
            await pending
        assert not ids(await desktop.archive_project(project_id_value=project))

    asyncio.run(scenario())


def test_legacy_archive_adopts_nested_delegates_and_deletes_mixed_status_group(desktop):
    async def scenario():
        add(desktop, "parent", status="archived")
        add(desktop, "child", parent="parent", routing_task_id="job", status="completed")
        add(desktop, "node", parent="child", workflow_session={"nodeId": "n"}, status="failed")
        add(desktop, "fork", parent="parent")
        reopened = DesktopService(settings_model=desktop.settings, runtime=Runtime(),
                                  adapter=FakeAdapter(desktop.store))
        assert ids(await reopened.load_workspace()) == {"fork"}
        assert ids(await reopened.list_archived()) == {"parent"}
        for key in ("child", "node"):
            manifest = reopened.store.load_manifest(key)
            assert manifest["status"] == "archived"
            assert manifest["native_archived"] is False
        assert ids(await reopened.unarchive_thread(thread_id="parent")) == {
            "parent", "child", "node", "fork",
        }
        assert reopened.store.load_manifest("child")["status"] == "completed"
        assert reopened.store.load_manifest("node")["status"] == "failed"
        reopened.store.update_manifest("parent", status="archived")
        await reopened.delete_thread(thread_id="parent")
        assert [row["id"] for row in reopened.store.list_sessions()] == ["fork"]

    asyncio.run(scenario())


def test_project_rollback_preserves_local_only_archive_and_releases_reservation(desktop, tmp_path):
    async def scenario():
        add(desktop, "empty")
        provider = SimpleNamespace(
            name="codex", archive_native_session=AsyncMock(return_value=False),
            unarchive_session=AsyncMock(),
        )
        adapter = AgentAdapter(tmp_path, session_store=desktop.store)
        adapter.register(provider)
        desktop._adapter_instance = adapter
        project = "productivity:workspace"
        await desktop.archive_project(project_id_value=project)
        owner = desktop.store.load_manifest("empty")["archive_owner"]
        persist = desktop.runtime.set_project_archive

        def fail(*args):
            raise OSError("failed to save project")

        desktop.runtime.set_project_archive = fail
        with pytest.raises(OSError, match="failed to save project"):
            await desktop.unarchive_project(project_id_value=project)
        desktop.runtime.set_project_archive = persist
        assert desktop.store.load_manifest("empty")["archive_owner"] == owner
        assert ids(await desktop.unarchive_project(project_id_value=project)) == {"empty"}
        provider.archive_native_session.assert_awaited_once_with("native-empty")
        provider.unarchive_session.assert_not_awaited()
        desktop._adapter_instance = FakeAdapter(desktop.store)
        await desktop.create_thread(space="productivity", project_id_value=project)

    asyncio.run(scenario())


def test_restored_cold_codex_draft_reopens_with_cwd(desktop, tmp_path):
    from cleo.integrations.harnesses.codex import CodexProvider
    from tests.integrations.test_codex_empty_resume import DraftClient

    async def scenario():
        calls = []
        provider = CodexProvider("model")
        provider._client_with_approvals = lambda _broker, **_: DraftClient(calls)
        provider.archive_native_session = AsyncMock(return_value=False)
        adapter = AgentAdapter(tmp_path, session_store=desktop.store)
        adapter.register(provider)
        desktop._adapter_instance = adapter
        task = await adapter.create_session(
            "codex", project="workspace", project_path=str(tmp_path),
        )
        await adapter.close(task.id)
        await desktop.archive_thread(thread_id=task.id)
        await desktop.unarchive_thread(thread_id=task.id)
        emit = AsyncMock()
        await desktop.stream_turn(thread_id=task.id, prompt="/cwd", attachments=[], emit=emit)
        assert emit.await_args_list[0].args[0]["item"]["detail"] == str(tmp_path)
        assert calls.count("start") == 2
        assert desktop.store.load_manifest(task.id)["native_session_id"] != task.native_session_id
        await adapter.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("cancel", [False, True])
def test_archive_refreshes_even_when_replacement_does_not_open(desktop, cancel):
    async def scenario():
        add(desktop, "root")
        add(desktop, "child", parent="root", routing_task_id="job")
        entered = asyncio.Event()

        async def fail(**kwargs):
            entered.set()
            if cancel:
                await asyncio.Future()
            raise RuntimeError("cannot create replacement")

        desktop.create_thread = fail
        emit = AsyncMock()
        turn = asyncio.create_task(desktop.stream_turn(
            thread_id="root", prompt="/archive", attachments=[], emit=emit,
        ))
        await asyncio.wait_for(entered.wait(), timeout=5)
        if cancel:
            turn.cancel()
            await turn
        else:
            with pytest.raises(RuntimeError, match="cannot create replacement"):
                await turn
        for key in ("root", "child"):
            assert desktop.store.load_manifest(key)["status"] == "archived"
        assert any(call.args[0]["type"] == "refresh" and not call.args[0]["activeThreadId"]
                   for call in emit.await_args_list)
        assert not ids(await desktop.load_workspace())
        assert ids(await desktop.list_archived()) == {"root"}

    asyncio.run(scenario())


def test_child_project_restore_waits_for_archived_parent(desktop):
    async def scenario():
        add(desktop, "parent")
        add(desktop, "child", project="general", parent="parent", routing_task_id="job")
        add(desktop, "node", project="general", parent="child", workflow_session={"nodeId": "n"})
        add(desktop, "independent", project="general")
        await desktop.archive_project(project_id_value="productivity:general")
        await desktop.archive_project(project_id_value="productivity:workspace")
        restored = await desktop.unarchive_project(project_id_value="productivity:general")
        assert ids(restored) == {"independent"}
        with pytest.raises(ValueError):
            await desktop.load_thread(thread_id="child")
        reopened = DesktopService(settings_model=desktop.settings, runtime=Runtime(),
                                  adapter=FakeAdapter(desktop.store))
        assert ids(await reopened.load_workspace()) == {"independent"}
        restored = await reopened.unarchive_project(project_id_value="productivity:workspace")
        assert ids(restored) == {"parent", "child", "node", "independent"}

    asyncio.run(scenario())


@pytest.mark.parametrize("action", ["prepare", "switch", "open", "resume-native"])
def test_reserved_project_blocks_harness_opening(desktop, action, tmp_path):
    async def scenario():
        add(desktop, "target", cwd=str(tmp_path))
        adapter = desktop._adapter()
        adapter.prepare_session = adapter.resume_session = adapter.switch_session = AsyncMock(
            side_effect=AssertionError("opened a reserved project"))
        with desktop._archive._reserve_project("productivity", "workspace"):
            with pytest.raises(ValueError, match="请稍后重试"):
                if action == "prepare":
                    await desktop.prepare_draft(project_id_value="productivity:workspace")
                elif action == "switch":
                    await desktop.switch_harness(thread_id="target", provider="codex")
                elif action == "open":
                    manifest = desktop.store.load_manifest("target")
                    await desktop._ensure_productivity_session(manifest)
                else:
                    add(desktop, "other", project="general")
                    session = SimpleNamespace(project_path=str(tmp_path))
                    desktop._productivity_sessions["other"] = session
                    await desktop.stream_turn(
                        thread_id="other", prompt="/resume-native native-target",
                        attachments=[], emit=AsyncMock(),
                    )

    asyncio.run(scenario())


def test_child_waits_for_its_project_after_parent_thread_restore(desktop):
    async def scenario():
        add(desktop, "parent")
        add(desktop, "child", project="general", parent="parent", routing_task_id="job")
        await desktop.archive_thread(thread_id="parent")
        await desktop.archive_project(project_id_value="productivity:general")
        assert ids(await desktop.unarchive_thread(thread_id="parent")) == {"parent"}
        restored = await desktop.unarchive_project(project_id_value="productivity:general")
        assert ids(restored) == {"parent", "child"}

    asyncio.run(scenario())
