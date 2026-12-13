from __future__ import annotations

import asyncio
import json
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from cleo.config.settings import ActiveProfiles
from cleo.desktop.background_memory import BackgroundMemory
from cleo.desktop.configuration import (
    read_background_memory_settings,
    save_background_memory_settings,
)
from cleo.desktop.service import DesktopService
from cleo.memory.paths import memory_state_path, session_directory
from cleo.memory.state import (
    get_session_source,
    mark_consolidation_failed,
    mark_consolidation_started,
    touch_session_source,
)
from cleo.sessions.store import SessionStore


def source(name="one", digest="first"):
    return {"space": "non_productivity", "project": "general", "session_id": name,
            "source_hash": digest, "status": "pending"}


def controller(*, sources=None, review=None, enabled=True, threshold=5):
    settings = {"enabled": enabled, "dreamEnabled": True,
                "intervalMinutes": 30, "pendingThreshold": threshold}
    entries = sources if sources is not None else [source()]
    now, busy = [0.0], [False]
    runner = BackgroundMemory(settings=lambda: settings, sources=lambda: entries,
                              review=review or AsyncMock(), busy=lambda: busy[0],
                              clock=lambda: now[0])
    return runner, settings, entries, now, busy


def test_settings_default_off_and_persist_validated_schedule(tmp_path):
    path = tmp_path / "cleo.json"
    path.write_text(json.dumps({"active_profiles": {"agent": "chat"}}), encoding="utf-8")
    assert read_background_memory_settings(path) == {
        "enabled": False, "dreamEnabled": True, "intervalMinutes": 30, "pendingThreshold": 5,
    }
    saved = save_background_memory_settings(path, True, 12, 3)
    assert saved["enabled"] and saved["intervalMinutes"] == 12 and saved["pendingThreshold"] == 3
    active = ActiveProfiles.model_validate(json.loads(path.read_text())["active_profiles"])
    assert active.background_memory_enabled
    assert active.background_memory_interval_minutes == 12
    before = path.read_bytes()
    for interval, threshold in [(0, 1), (1441, 1), (True, 1), (1, 0), (1, 1001), (1, 1.5)]:
        with pytest.raises(ValueError):
            save_background_memory_settings(path, True, interval, threshold)
        assert path.read_bytes() == before
    with pytest.raises(ValueError):
        save_background_memory_settings(path, "true")
    assert save_background_memory_settings(path, False)["intervalMinutes"] == 12


def test_disabled_state_does_not_scan_sources():
    runner, _, _, _, _ = controller(enabled=False)
    runner._sources = lambda: pytest.fail("disabled background work must not scan sources")
    runner.start_if_due()
    assert runner.state()["pendingCount"] == 0


def test_disk_settings_are_validated_before_scheduling(tmp_path):
    path = tmp_path / "cleo.json"
    raw = {"active_profiles": {"agent": "chat", "background_memory_enabled": "false"}}
    path.write_text(json.dumps(raw), encoding="utf-8")
    assert read_background_memory_settings(path)["enabled"] is False
    raw["active_profiles"]["background_memory_interval_minutes"] = 0
    path.write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(ValueError):
        read_background_memory_settings(path)


def test_interval_and_backlog_trigger_once_per_source_hash():
    async def check():
        review = AsyncMock()
        runner, _, entries, now, _ = controller(review=review)
        runner.start_if_due()
        assert not runner.state()["running"]
        now[0] = 1800
        runner.start_if_due()
        runner.start_if_due()
        await runner._task
        review.assert_awaited_once_with(entries[0])
        now[0] += 1800
        runner.start_if_due()
        assert not runner.state()["running"]
        entries[0] = source(digest="changed")
        runner.start_if_due()
        await runner._task
        assert review.await_count == 2
        batch, _, _, _, _ = controller(
            sources=[source(str(index)) for index in range(5)], review=review,
        )
        batch.start_if_due()
        await batch._task
        assert review.await_count == 7
    asyncio.run(check())


def test_batch_is_serial_snapshot_and_failure_does_not_block_other_sources():
    async def check():
        entered, release = asyncio.Event(), asyncio.Event()
        seen = []
        entries = [source("first"), source("second")]

        async def review(item):
            seen.append(item["session_id"])
            if item["session_id"] == "first":
                entered.set()
                await release.wait()
                raise RuntimeError("provider offline")

        runner, _, _, _, _ = controller(sources=entries, review=review, threshold=1)
        runner.start_if_due()
        await entered.wait()
        entries.append(source("next batch"))
        runner.start_if_due()
        assert seen == ["first"]
        release.set()
        await runner._task
        assert seen == ["first", "second"]
        assert runner.state()["status"] == "failed"
        assert runner.state()["lastError"] == "provider offline"
        runner.start_if_due()
        await runner._task
        assert seen == ["first", "second", "next batch"]
    asyncio.run(check())


def test_recovered_snapshot_can_process_remaining_events_with_same_queued_hash():
    async def check():
        review = AsyncMock(side_effect=[{"status": "pending"}, {"status": "complete"}])
        runner, _, _, _, _ = controller(review=review, threshold=1)
        runner.start_if_due()
        await runner._task
        runner.start_if_due()
        await runner._task
        assert review.await_count == 2
    asyncio.run(check())


def test_foreground_and_dream_disabled_block_batches_and_cancel_can_resume():
    async def check():
        entered = asyncio.Event()
        cleaned = asyncio.Event()

        async def review(_source):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaned.set()

        runner, settings, _, _, busy = controller(review=review, threshold=1)
        settings["dreamEnabled"] = False
        runner.start_if_due()
        assert not runner.state()["running"]
        settings["dreamEnabled"], busy[0] = True, True
        runner.start_if_due()
        assert not runner.state()["running"]
        busy[0] = False
        runner.start_if_due()
        await entered.wait()
        await runner.cancel()
        assert cleaned.is_set() and runner.state()["status"] == "cancelled"
        review_again = AsyncMock()
        runner._review = review_again
        runner.start_if_due()
        await runner._task
        review_again.assert_awaited_once()
        await runner.cancel(close=True)
        runner._attempted.clear()
        runner.start_if_due()
        assert not runner.state()["running"]
    asyncio.run(check())


def test_cancelled_waiter_does_not_cancel_background_publication_twice():
    async def check():
        entered, cleanup_started, release, cleaned = (asyncio.Event() for _ in range(4))

        async def review(_source):
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cleanup_started.set()
                await release.wait()
                cleaned.set()
                raise

        runner, _, _, _, _ = controller(review=review, threshold=1)
        runner.start_if_due()
        await entered.wait()
        waiter = asyncio.create_task(runner.cancel())
        await cleanup_started.wait()
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        assert runner._task.cancelling() == 1
        assert runner.state()["running"] and not cleaned.is_set()
        release.set()
        await asyncio.gather(runner._task, return_exceptions=True)
        assert cleaned.is_set()
    asyncio.run(check())


def test_interrupted_timer_batch_resumes_without_waiting_another_interval():
    async def check():
        entered = asyncio.Event()

        async def review(_source):
            entered.set()
            await asyncio.Event().wait()

        runner, _, _, now, _ = controller(review=review)
        now[0] = 1800
        runner.start_if_due()
        await entered.wait()
        await runner.cancel()
        now[0] += 1
        runner._review = AsyncMock()
        runner.start_if_due()
        await runner._task
        runner._review.assert_awaited_once()
    asyncio.run(check())


def make_service(tmp_path, factory):
    path = tmp_path / "cleo.json"
    path.write_text(json.dumps({"active_profiles": {"agent": "chat"}}), encoding="utf-8")
    save_background_memory_settings(path, True, 30, 1)
    settings = SimpleNamespace(MEMORY_DIR=tmp_path / "memory",
                               SESSION_INDEX_PATH=tmp_path / "sessions.sqlite3", PROFILE_DIR=path)
    store = SessionStore(settings.MEMORY_DIR, settings.SESSION_INDEX_PATH)
    store.create_session(session_id="one", space="non_productivity", project="general",
                         provider="cleo", owner_type="user")
    state_path = memory_state_path(settings.MEMORY_DIR, "non_productivity")
    touch_session_source(space="non_productivity", project="general", session_id="one",
                         source_hash="hash", last_event_seq=1, path=state_path)
    service = DesktopService(settings_model=settings, store=store,
                             runtime=SimpleNamespace(is_project_removed=lambda *_: False),
                             dream_agent_factory=factory)
    return service, state_path


def test_service_uses_non_forced_dream_and_preserves_failure_for_manual_review(tmp_path):
    async def check():
        invoke = AsyncMock(side_effect=RuntimeError("no model configured"))
        service, path = make_service(tmp_path, lambda: SimpleNamespace(invoke=invoke))
        assert (await service.run_background_memory_review())["running"]
        await service._background_memory._task
        invoke.assert_awaited_once_with(space="non_productivity", project="general",
                                       session_id="one", force=False)
        assert get_session_source("non_productivity", "general", "one", path=path)[
            "status"] == "failed"
        assert (await service.run_background_memory_review())["lastError"] == "no model configured"
        assert invoke.await_count == 1
    asyncio.run(check())


def test_service_disable_waits_for_cancel_and_leaves_source_pending(tmp_path):
    async def check():
        entered, cleaned = asyncio.Event(), asyncio.Event()

        async def invoke(**_kwargs):
            mark_consolidation_started("non_productivity", "general", "one", "hash", path=path)
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                # Match DreamAgent's cancellation receipt after owning the source.
                mark_consolidation_failed(
                    "non_productivity", "general", "one", "hash",
                    "Consolidation cancelled; 0/1 blocks checkpointed.", path=path,
                )
                raise
            finally:
                cleaned.set()

        service, path = make_service(tmp_path, lambda: SimpleNamespace(invoke=invoke))
        await service.run_background_memory_review()
        await entered.wait()
        result = await service.save_background_memory_settings(enabled=False)
        assert cleaned.is_set() and not result["enabled"] and not result["running"]
        assert get_session_source("non_productivity", "general", "one", path=path)[
            "status"] == "pending"
    asyncio.run(check())


def test_old_background_failure_does_not_fail_a_new_source_revision(tmp_path):
    async def check():
        async def invoke(**_kwargs):
            touch_session_source(space="non_productivity", project="general", session_id="one",
                                 source_hash="new revision", last_event_seq=2, path=path)
            raise RuntimeError("old source request failed")

        service, path = make_service(tmp_path, lambda: SimpleNamespace(invoke=invoke))
        await service.run_background_memory_review()
        await service._background_memory._task
        latest = get_session_source("non_productivity", "general", "one", path=path)
        assert latest["source_hash"] == "new revision" and latest["status"] == "pending"
    asyncio.run(check())


def test_pending_count_excludes_child_removed_and_missing_sessions(tmp_path):
    service, path = make_service(tmp_path, lambda: SimpleNamespace(invoke=AsyncMock()))
    for name, owner in [("child", "agent"), ("removed", "user")]:
        service.store.create_session(session_id=name, space="non_productivity", project=name,
                                     provider="cleo", owner_type=owner)
    for name in ("child", "removed", "missing"):
        touch_session_source(space="non_productivity", project=name, session_id=name,
                             source_hash="hash", last_event_seq=1, path=path)
    service.runtime.is_project_removed = lambda _space, project: project == "removed"
    assert asyncio.run(service.get_background_memory_state())["pendingCount"] == 1


def test_scheduler_uses_last_valid_config_snapshot(tmp_path):
    service, _ = make_service(tmp_path, lambda: SimpleNamespace(invoke=AsyncMock()))
    service._config = SimpleNamespace(snapshot=SimpleNamespace(settings=SimpleNamespace(
        active_profiles=ActiveProfiles(agent="chat"),
    )))
    service.settings.PROFILE_DIR.write_text("invalid JSON", encoding="utf-8")
    assert asyncio.run(service.get_background_memory_state())["enabled"] is False


def test_hot_reload_disabling_background_cancels_current_source(tmp_path):
    async def check():
        entered = asyncio.Event()

        async def invoke(**_kwargs):
            mark_consolidation_started("non_productivity", "general", "one", "hash", path=path)
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                mark_consolidation_failed(
                    "non_productivity", "general", "one", "hash",
                    "Consolidation cancelled; 0/1 blocks checkpointed.", path=path,
                )
                raise

        service, path = make_service(tmp_path, lambda: SimpleNamespace(invoke=invoke))
        await service.run_background_memory_review()
        await entered.wait()
        service._settings_changed(
            None, SimpleNamespace(active_profiles=ActiveProfiles(agent="chat")),
        )
        await asyncio.gather(service._background_memory._task, return_exceptions=True)
        assert not (await service.get_background_memory_state())["running"]
        assert get_session_source("non_productivity", "general", "one", path=path)[
            "status"] == "pending"
    asyncio.run(check())


@pytest.mark.parametrize("method,params", [
    ("delete_thread", {"thread_id": "one"}),
    ("remove_project", {"project_id_value": "chat:general"}),
    ("reset_workspace", {}),
    ("review_memory_source", {"space": "non_productivity", "project": "general",
                              "session_id": "one", "action": "consolidate"}),
])
def test_memory_mutations_wait_for_publication_and_block_scheduler(tmp_path, method, params):
    async def check():
        entered, cleanup, published, mutation, done = (asyncio.Event() for _ in range(5))

        async def invoke(**_kwargs):
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cleanup.set()
                await published.wait()
                raise

        async def mutate(**_kwargs):
            mutation.set()
            await done.wait()
            return {"completed": True}

        service, _ = make_service(tmp_path, lambda: SimpleNamespace(invoke=invoke))
        setattr(service, f"_{method}", mutate)
        await service.run_background_memory_review()
        await entered.wait()
        operation = asyncio.create_task(getattr(service, method)(**params))
        await cleanup.wait()
        assert not mutation.is_set()
        published.set()
        await mutation.wait()
        assert not (await service.run_background_memory_review())["running"]
        assert service._memory_operations == 1
        done.set()
        assert await operation == {"completed": True}
        assert service._memory_operations == 0
    asyncio.run(check())


def manual_review(service):
    return service.review_memory_source(space="non_productivity", project="general",
                                        session_id="one", action="consolidate")


def checkpoint_fixture(service):
    checkpoint = session_directory(
        service.settings.MEMORY_DIR, "non_productivity", "general", "one",
    ) / "dream.json"
    checkpoint.write_text('{"pending":{"results":{"completed-block":{"edits":[]}}}}')
    return checkpoint


def test_manual_disabled_rejects_before_model_construction(tmp_path):
    async def check():
        factory = Mock()
        service, path = make_service(tmp_path, factory)
        await service.save_dream_settings(selection="mode:disabled")
        with pytest.raises(ValueError, match="disabled"):
            await manual_review(service)
        factory.assert_not_called()
        assert not service._manual_memory_tasks and service._memory_operations == 0
        assert get_session_source("non_productivity", "general", "one", path=path)[
            "status"] == "pending"
    asyncio.run(check())


def test_disable_during_manual_factory_keeps_retryable_source_and_checkpoint(tmp_path):
    async def check():
        entered, release = threading.Event(), threading.Event()
        invoke = AsyncMock()

        def factory():
            entered.set()
            assert release.wait(10)
            return SimpleNamespace(invoke=invoke)

        service, path = make_service(tmp_path, factory)
        checkpoint = checkpoint_fixture(service)
        before = checkpoint.read_bytes()
        task = asyncio.create_task(manual_review(service))
        try:
            assert await asyncio.to_thread(entered.wait, 10)
            assert get_session_source("non_productivity", "general", "one", path=path)[
                "status"] == "running"
            await service.save_dream_settings(selection="mode:disabled")
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        invoke.assert_not_awaited()
        assert checkpoint.read_bytes() == before
        assert get_session_source("non_productivity", "general", "one", path=path)[
            "status"] == "pending"
        assert not service._manual_memory_tasks
    asyncio.run(asyncio.wait_for(check(), 15))


@pytest.mark.parametrize("operation", ["disable", "hot_reload", "shutdown"])
def test_manual_cancellation_drains_publication_and_preserves_progress(
    tmp_path, monkeypatch, operation,
):
    async def check():
        entered, cleaning, release = (asyncio.Event() for _ in range(3))

        async def invoke(**_kwargs):
            mark_consolidation_started("non_productivity", "general", "one", "hash",
                                       phase="chunk 2/3", path=path)
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cleaning.set()
                await release.wait()
                mark_consolidation_failed(
                    "non_productivity", "general", "one", "hash",
                    "Consolidation cancelled; 1/3 blocks checkpointed.", path=path,
                )
                raise

        service, path = make_service(tmp_path, lambda: SimpleNamespace(invoke=invoke))
        checkpoint = checkpoint_fixture(service)
        before = checkpoint.read_bytes()
        monkeypatch.setattr("cleo.integrations.computer.close_connections", AsyncMock())
        stop = AsyncMock()
        monkeypatch.setattr("cleo.computer.host.controller", lambda: SimpleNamespace(stop=stop))
        task = asyncio.create_task(manual_review(service))
        await entered.wait()
        if operation == "hot_reload":
            service._settings_changed(None, SimpleNamespace(active_profiles=ActiveProfiles(
                agent="chat", dream_enabled=False,
            )))
            cancellation = asyncio.create_task(service._cancel_manual_memory())
        else:
            cancellation = asyncio.create_task(service.shutdown() if operation == "shutdown"
                                               else service.save_dream_settings(
                                                   selection="mode:disabled"))
        await cleaning.wait()
        assert not cancellation.done() and service._memory_operations == 1
        assert not (await service.run_background_memory_review())["running"]
        if operation == "shutdown":
            with pytest.raises(ValueError, match="shutdown"):
                await manual_review(service)
        release.set()
        await cancellation
        with pytest.raises(asyncio.CancelledError):
            await task
        assert checkpoint.read_bytes() == before
        assert get_session_source("non_productivity", "general", "one", path=path)[
            "status"] == "pending"
        assert not service._manual_memory_tasks and service._memory_operations == 0
        if operation == "shutdown":
            stop.assert_awaited_once_with("exit")
        else:
            await service.save_dream_settings(selection="mode:follow")
            resumed = AsyncMock(return_value={"status": "complete"})
            service._dream_agent_factory = lambda: SimpleNamespace(invoke=resumed)
            service.load_workspace = AsyncMock(return_value={"loaded": True})
            assert await manual_review(service) == {"loaded": True}
            resumed.assert_awaited_once()
    asyncio.run(asyncio.wait_for(check(), 15))


def failed_source(name="one", digest="first", failures=1):
    return {**source(name, digest), "status": "failed", "failure_count": failures,
            "last_error": "provider offline"}


def test_failed_source_retries_with_backoff_until_exhausted():
    async def check():
        review = AsyncMock(side_effect=RuntimeError("provider offline"))
        runner, _, entries, now, _ = controller(sources=[failed_source()], review=review)
        assert runner.state()["pendingCount"] == 1
        now[0] = 1800  # A failure persisted by an earlier process is due at the next interval.
        runner.start_if_due()
        await runner._task
        assert review.await_count == 1
        entries[0] = failed_source(failures=2)
        runner.start_if_due()
        assert not runner.state()["running"] and runner.state()["pendingCount"] == 0
        now[0] = 1800 + 3599  # Two failures wait two intervals since the last attempt.
        runner.start_if_due()
        assert not runner.state()["running"]
        now[0] = 1800 + 3600
        assert runner.state()["pendingCount"] == 1
        runner.start_if_due()
        await runner._task
        assert review.await_count == 2
        entries[0] = failed_source(failures=3)
        now[0] = 10 ** 6
        runner.start_if_due()
        assert not runner.state()["running"] and runner.state()["pendingCount"] == 0
        entries[0] = source(digest="changed")  # New events requeue the source as pending.
        runner.start_if_due()
        await runner._task
        assert review.await_count == 3
    asyncio.run(check())


def test_backlog_trigger_does_not_loop_on_the_same_failed_source():
    async def check():
        review = AsyncMock(side_effect=RuntimeError("provider offline"))
        runner, _, entries, _, _ = controller(sources=[failed_source()], review=review,
                                              threshold=1)
        runner.start_if_due()
        await runner._task
        entries[0] = failed_source(failures=2)
        for _ in range(3):
            runner.start_if_due()
            assert not runner.state()["running"]
        assert review.await_count == 1
    asyncio.run(check())


def test_saving_schedule_rearms_one_attempt_for_failed_and_pending_sources():
    async def check():
        review = AsyncMock(side_effect=[RuntimeError("provider offline"), None, None, None])
        runner, _, entries, now, _ = controller(
            sources=[failed_source("failed"), source("pending")], review=review,
        )
        now[0] = 1800
        runner.start_if_due()
        await runner._task
        entries[0] = failed_source("failed", failures=2)
        now[0] = 3000  # Failed waits until 5400; pending stays suppressed at this hash.
        runner.start_if_due()
        assert not runner.state()["running"]
        runner.reset_schedule()
        runner.start_if_due()
        assert not runner.state()["running"]  # The interval restarts.
        now[0] = 4800
        runner.start_if_due()
        await runner._task
        assert review.await_count == 4
        assert [call.args[0]["session_id"] for call in review.await_args_list
                ] == ["failed", "pending", "failed", "pending"]
    asyncio.run(check())


def test_service_retries_persisted_failed_source_and_skips_exhausted_ones(tmp_path):
    async def check():
        invoke = AsyncMock(return_value={"status": "complete"})
        service, path = make_service(tmp_path, lambda: SimpleNamespace(invoke=invoke))
        mark_consolidation_started("non_productivity", "general", "one", "hash", path=path)
        mark_consolidation_failed("non_productivity", "general", "one", "hash",
                                  "provider offline", path=path)
        assert [item["session_id"] for item in service._background_memory_sources()] == ["one"]
        assert (await service.get_background_memory_state())["pendingCount"] == 1
        assert (await service.run_background_memory_review())["running"]
        await service._background_memory._task
        invoke.assert_awaited_once_with(space="non_productivity", project="general",
                                       session_id="one", force=False)
        for _ in range(2):
            mark_consolidation_failed("non_productivity", "general", "one", "hash",
                                      "provider offline", path=path)
        assert get_session_source("non_productivity", "general", "one", path=path)[
            "failure_count"] == 3
        assert service._background_memory_sources() == []
        assert (await service.get_background_memory_state())["pendingCount"] == 0
        # The manual review path still accepts an exhausted failed source.
        service.load_workspace = AsyncMock(return_value={})
        await service.review_memory_source(space="non_productivity", project="general",
                                           session_id="one", action="consolidate")
        assert invoke.await_count == 2
    asyncio.run(check())


def test_failures_before_running_spend_one_attempt_each_until_exhausted(tmp_path):
    async def check():
        def factory():
            raise RuntimeError("no model configured")

        service, path = make_service(tmp_path, factory)
        for attempt in range(1, 4):
            service._background_memory.reset_schedule()
            assert (await service.run_background_memory_review())["running"]
            await service._background_memory._task
            current = get_session_source("non_productivity", "general", "one", path=path)
            assert current["status"] == "failed" and current["failure_count"] == attempt
            assert current["last_error"] == "no model configured"
        service._background_memory.reset_schedule()
        state = await service.run_background_memory_review()
        assert not state["running"] and state["pendingCount"] == 0
        assert get_session_source("non_productivity", "general", "one", path=path)[
            "failure_count"] == 3
    asyncio.run(check())


def test_new_source_revision_resets_the_automatic_retry_budget(tmp_path):
    path = memory_state_path(tmp_path / "memory", "non_productivity")
    touch_session_source(space="non_productivity", project="general", session_id="one",
                         source_hash="old", last_event_seq=1, path=path)
    for _ in range(3):
        mark_consolidation_failed("non_productivity", "general", "one", "old",
                                  "provider offline", path=path)
    exhausted = get_session_source("non_productivity", "general", "one", path=path)
    assert exhausted["failure_count"] == 3 and not BackgroundMemory.retryable(exhausted)
    revised = touch_session_source(space="non_productivity", project="general", session_id="one",
                                   source_hash="new", last_event_seq=2, path=path)
    assert revised["status"] == "pending" and revised["source_version"] == 2
    assert revised["failure_count"] == 0 and BackgroundMemory.retryable(revised)
    failed = mark_consolidation_failed("non_productivity", "general", "one", "new",
                                       "still offline", path=path)
    assert failed["failure_count"] == 1 and BackgroundMemory.retryable(failed)
    # A stale failure of the previous revision changes nothing.
    stale = mark_consolidation_failed("non_productivity", "general", "one", "old",
                                      "late error", path=path)
    assert stale["failure_count"] == 1 and stale["source_hash"] == "new"


@pytest.mark.parametrize("status", ["pending", "running", "failed"])
@pytest.mark.parametrize("marker", [
    {"workflow_session": {"runId": "past"}}, {"routing_task_id": "worker"},
])
def test_generated_tasks_remain_searchable_without_becoming_preferences(tmp_path, status, marker):
    from cleo.memory.reader import MemoryReader

    factory = Mock(side_effect=AssertionError("a generated task reached the extractor"))
    service, _ = make_service(tmp_path, factory)
    scope = {"space": "productivity", "project": "workspace", "session_id": "child"}
    service.store.create_session(**scope, provider="codex", owner_type="user",
                                 parent_session_id="parent")
    service.store.update_manifest("child", **marker)
    service.store.append_event(**scope, event_type="user_message", actor="agent",
                               content="GeneratedOnlyInWorkflow")
    service.store.refresh_compact("child")
    path = memory_state_path(service.settings.MEMORY_DIR, "productivity")
    source = get_session_source(**scope, path=path)
    if status == "running":
        mark_consolidation_started(**scope, source_hash=source["source_hash"], path=path)
    elif status == "failed":
        mark_consolidation_failed(**scope, source_hash=source["source_hash"], path=path,
                                  error="failure")
    snapshot = path.read_bytes()
    overview = asyncio.run(service.load_memory())["memoryOverview"]
    assert [item["session_id"] for item in overview["review_sources"]] == ["one"]
    assert overview["summary"]["pending_sources"] == 1
    assert overview["dream_agent"]["pending_count"] == 1
    assert overview["dream_agent"]["failed_count"] == overview["dream_agent"]["running_count"] == 0
    assert [item["session_id"] for item in service._background_memory_sources()] == ["one"]
    asyncio.run(service._review_background_memory_source(source))
    with pytest.raises(ValueError):
        asyncio.run(service.review_memory_source(**scope, action="consolidate"))
    with pytest.raises(ValueError):
        asyncio.run(service.get_memory_review_details(**scope))
    factory.assert_not_called()
    assert path.read_bytes() == snapshot
    reader = MemoryReader(service.settings.MEMORY_DIR, service.settings.SESSION_INDEX_PATH)
    result = reader.search_conversation_history("GeneratedOnlyInWorkflow")
    assert result["results"][0]["session_id"] == "child"
