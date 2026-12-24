"""Exercise native foreground turns and real persisted graphs with offline providers."""

import asyncio
import json
from unittest.mock import AsyncMock

import pytest

from cleo.config.settings import CodexHarnessSettings, ProductivitySettings
from cleo.desktop.projection import timeline_from_events
from cleo.harnesses.adapter import AgentAdapter
from cleo.harnesses.approvals import PermissionBroker
from cleo.harnesses.capabilities import Capability
from cleo.harnesses.models import AgentEvent
from cleo.harnesses.provider import ProviderTurn
from cleo.routing.execution import create_service
from cleo.routing.scope import parent_binding_path
from cleo.routing.tools import tool_functions
from tests.desktop.test_task_questions import QuestionProvider, _service


@pytest.mark.parametrize(("automatic", "stop"), [
    (False, "foreground"), (False, "background"), (False, "neither"),
    (True, "foreground"), (True, "background"), (True, "neither"),
    (True, "during_dispatch"), (True, "worker_first"),
])
def test_original_conversation_and_worker_steer_and_stop_independently(
    tmp_path, monkeypatch, automatic, stop,
):
    desk, root, workspace = _service(tmp_path)
    desk.settings.PROFILE_DIR = tmp_path / "config" / "profiles"
    desk.settings.productivity = ProductivitySettings(providers={"codex": CodexHarnessSettings()})
    key = "c" * 32
    root.delegation_parent_key = lambda _: key
    started, chatting, finish, answer = (asyncio.Event() for _ in range(4))
    release_parent, detached = asyncio.Event(), asyncio.Event()
    worker = QuestionProvider()
    worker.capabilities = root.capabilities = frozenset({Capability.NATIVE_STEER})
    worker.steer, root.steer = AsyncMock(return_value=None), AsyncMock(return_value=None)
    check_approval = automatic and stop == "neither"
    approval_seen = asyncio.Event()
    broker = PermissionBroker("codex")
    if check_approval:
        worker.capabilities |= {Capability.USER_APPROVALS}
        broker.enabled = True
        worker.resolve_approval = lambda _, key, decision: broker.resolve(key, decision)
    tasks = [{"id": "check", "prompt": "verify the change", "role": "verifier"}]
    wakes = []

    def build(path, settings, session_store, **kwargs):
        adapter = AgentAdapter(path, session_store=session_store)
        adapter.register(worker)
        return adapter

    monkeypatch.setattr("cleo.integrations.harnesses.factory.build_agent_adapter", build)

    def routing(parent):
        return create_service(parent, settings_model=desk.settings)

    async def worker_prompt(sid, text, on_event):
        await on_event(AgentEvent(provider="codex", type="runtime_turn_started",
                                  data={"native_turn_id": "worker-turn"}))
        started.set()
        if check_approval:
            broker.callback = on_event
            assert await broker.ask(broker.request(command="example")) == "decline"
        await finish.wait()
        return ProviderTurn("worker-native", "worker-turn", "completed", response="verified")

    async def parent_prompt(sid, text, on_event):
        if text.startswith("Cleo automated completion event"):
            wakes.append(text)
            assert "verified" in text
            return ProviderTurn("main-native", "review", "completed", response="reviewed")
        if text == "delegate":
            def binding():
                path = parent_binding_path(desk.store.memory_root, key)
                return json.loads(path.read_text())
            tools = {f.__name__: f for f in tool_functions(binding, routing)}
            result = await tools["swarm_start"](tasks)
            assert result["status"] == "queued", result
            # The coordinator still owns its turn when the worker becomes available.
            await release_parent.wait()
            status = await tools["swarm_status"](result["swarm_id"])
            if stop == "worker_first":
                assert status["tasks"][0]["output"] == "verified"
            else:
                assert status["tasks"][0]["status"] == "running"
            return ProviderTurn("main-native", "dispatch", "completed", response="delegated")
        await on_event(AgentEvent(provider="codex", type="runtime_turn_started",
                                  data={"native_turn_id": "chat-turn"}))
        chatting.set()
        await answer.wait()
        return ProviderTurn("main-native", "chat-turn", "completed", response="chat answer")

    root.prompt, worker.prompt = parent_prompt, worker_prompt

    async def scenario():
        session = await desk._adapter().create_session(
            "codex", project_path=str(workspace), project="project")
        await desk._adopt_productivity_session(session)
        parent = session.id
        events = {"chat": [], "team": []}

        async def send(token, text):
            async def emit(event):
                events[token].append(event)
                if event.get("backgroundRunId") == "team":
                    detached.set()
                if event["type"] == "approval-request":
                    approval_seen.set()
            await desk.stream_turn(thread_id=parent, prompt=text, attachments=[],
                                   emit=emit, run_id=token)

        team = asyncio.create_task(send(
            "team", "delegate" if automatic else "/swarm " + json.dumps({"tasks": tasks})))
        await asyncio.wait([team, asyncio.create_task(started.wait())],
                           return_when=asyncio.FIRST_COMPLETED, timeout=5)
        if team.done():
            await team
        assert started.is_set(), events
        if automatic:
            assert not detached.is_set()
            snapshot = await desk.load_thread(thread_id=parent, activate=False)
            assert snapshot["activeRunId"] == "team"
            assert desk.store.load_manifest(parent)["undo_checkpoint_shared"]
            if check_approval:
                await asyncio.wait_for(approval_seen.wait(), 3)
            if stop == "worker_first":
                finish.set()
                while (await desk.list_swarms(thread_id=parent))[0]["status"] == "running":
                    await asyncio.sleep(.01)
                release_parent.set()
                await team
                assert not desk._runs.any_running()
                items = timeline_from_events(desk.store.read_events(parent))
                assert sum(item.get("content") == "reviewed" for item in items) == 1
                assert len(wakes) == 1
                assert not any(e["type"] == "swarm-background" for e in events["team"])
                assert any(e["type"] == "swarm-resumed" for e in events["team"])
                return
            if stop == "during_dispatch":
                await desk.cancel_run(thread_id=parent, run_id="team")
                await team
                assert not desk._runs.any_running()
                assert not desk.store.load_manifest(parent).get("swarm_background_run_id")
                run, = await desk.list_swarms(thread_id=parent)
                assert run["status"] == "cancelled"
                return
            release_parent.set()
        await asyncio.wait_for(detached.wait(), 5)
        snapshot = await desk.load_thread(thread_id=parent, activate=False)
        assert snapshot["backgroundRunId"] == "team" and not snapshot["activeRunId"]
        run, = await desk.list_swarms(thread_id=parent)
        child = run["tasks"][0]["threadId"]
        if check_approval:
            request, = desk._runs.pending_approvals(parent)
            assert request["originThreadId"] == child
            await desk.resolve_approval(thread_id=parent, approval_id=request["id"],
                                        decision="decline")
            assert len([e for e in events["team"] if e["type"] == "approval-request"]) == 1
        view = await desk.load_thread(thread_id=child, activate=False)
        assert view["activeRunId"] and view["steerReady"]
        chat = asyncio.create_task(send("chat", "how is it going?"))
        await asyncio.wait_for(chatting.wait(), 5)
        assert not team.done()
        assert desk._runs.workspace_in_use(desk._workspace_root(desk.store.load_manifest(parent)))
        assert desk.store.load_manifest(parent)["undo_checkpoint_shared"]
        for target, token, text in [(parent, "chat", "parent only"),
                                    (child, view["activeRunId"], "worker only")]:
            await desk.steer_run(thread_id=target, run_id=token, request_id=target, text=text)
        for _ in range(100):
            if root.steer.await_count and worker.steer.await_count:
                break
            await asyncio.sleep(.01)
        assert root.steer.await_args.args[1:] == ("parent only", "chat-turn")
        assert worker.steer.await_args.args[1:] == ("worker only", "worker-turn")
        if stop == "foreground":
            await desk.cancel_run(thread_id=parent, run_id="chat")
            assert not team.done()
        elif stop == "background":
            await desk.cancel_run(thread_id=parent, run_id="team")
            assert not chat.done() and desk._runs.run_id(parent) == "chat"
        finish.set()
        if automatic and stop == "neither":
            while (await desk.list_swarms(thread_id=parent))[0]["status"] == "running":
                await asyncio.sleep(.01)
            assert not wakes
        answer.set()
        await chat
        await team
        assert not desk._runs.any_running()
        assert not desk.store.load_manifest(parent).get("swarm_background_run_id")
        run, = await desk.list_swarms(thread_id=parent)
        assert run["status"] == ("cancelled" if stop == "background" else "completed")
        if stop == "neither":
            items = timeline_from_events(desk.store.read_events(parent))
            messages = {i["content"]: i["turnId"] for i in items if i["type"] == "message"}
            if automatic:
                assert len(wakes) == 1 and run["id"] in wakes[0]
                assert any(item["type"] == "notice" and item["turnId"] == messages["reviewed"]
                           for item in items)
                assert "verified" not in messages and "automated completion" not in str(messages)
                assert messages["reviewed"] != messages["chat answer"]
            else:
                assert messages["verified"] == run["anchorItemId"]
            assert messages["chat answer"] == messages["how is it going?"]
        else:
            assert not wakes

    asyncio.run(asyncio.wait_for(scenario(), 12))


@pytest.mark.parametrize("case", ["failed", "recovered", "changed", "cancelled", "switched"])
def test_batch_completion_is_consumed_once_and_never_routes_to_another_goal(
    tmp_path, monkeypatch, case,
):
    from cleo.desktop.timeline import TimelineIndex
    from cleo.routing.execution import RoutingService
    from cleo.routing.swarm import desktop_slot, execute_queued, queued_graph, run_swarm

    desk, root, workspace = _service(tmp_path)
    desk.settings.PROFILE_DIR = tmp_path / "config" / "profiles"
    desk.settings.productivity = ProductivitySettings(providers={"codex": CodexHarnessSettings()})
    state = desk.store.memory_root / ".routing"
    prompts = []

    async def worker(service, prompt, **kwargs):
        if case == "failed" and prompt == "second":
            return {"status": "failed", "failure_category": "network"}
        return {"status": "completed", "response": f"answer from {prompt}"}

    monkeypatch.setattr(RoutingService, "run_worker", worker)

    async def scenario():
        session = await desk._adapter().create_session(
            "codex", project_path=str(workspace), project="project")
        await desk._adopt_productivity_session(session)
        parent = session.id
        manifest = desk.store.load_manifest(parent)
        initial_time = manifest["last_query_at"]
        service = create_service(parent, settings_model=desk.settings)
        try:
            with desktop_slot(state, parent) as key:
                await run_swarm(service, [{"id": label, "prompt": label}
                                          for label in ("first", "second")],
                                anchor_item_id="turn-host", dispatch_id=key)
                await execute_queued(service, queued_graph(state, parent, key))
        finally:
            await service.adapter.aclose()

        async def review(sid, text, on_event):
            prompts.append(text)
            tools = {f.__name__: f for f in tool_functions(
                lambda: {"session_id": parent}, lambda p: create_service(
                    p, settings_model=desk.settings))}
            assert (await tools["swarm_start"]([{"id": "loop", "prompt": "again"}]))[
                "status"] == "busy"
            assert (await tools["swarm_retry"](key))["status"] == "busy"
            return ProviderTurn("main-native", "review", "completed", response="done")

        root.prompt = review
        marker = {"id": key, "provider": "codex", "native": manifest.get("native_session_id")}
        updates = {"changed": {"usage_task_id": "other"}, "cancelled": {"status": "cancelled"},
                   "switched": {"provider": "another"}}.get(case, {})
        desk.store.update_manifest(parent, pending_swarm_wake=marker, **updates)
        events = []

        async def emit(event):
            events.append(event)

        if case == "recovered":
            desk._recover_wakeup(parent)
            await asyncio.gather(*list(desk._background))
        else:
            await desk._wake_swarm(parent, "from-background", emit)
        assert not desk.store.load_manifest(parent).get("pending_swarm_wake")
        if updates:
            assert not prompts
            return
        assert len(prompts) == 1 and "answer from first" in prompts[0]
        if case == "failed":
            assert "network" in prompts[0]
            assert [e["type"] for e in events].count("swarm-resumed") == 1
            notice, = [e["item"] for e in events if e["type"] == "turn-started"]
            assert notice["type"] == "notice" and notice.get("cursor")
        else:
            assert "answer from second" in prompts[0]
        latest = desk.store.load_manifest(parent)
        assert latest["last_query_at"] == initial_time
        assert not latest.get("swarm_waking")
        assert not TimelineIndex(desk.store, latest).editable_turns()
        # Even if a stale copy of the marker returns, do not run a second model turn.
        desk.store.update_manifest(parent, pending_swarm_wake={
            **marker, "native": latest.get("native_session_id"),
        })
        await desk._wake_swarm(parent, "duplicate", emit)
        assert len(prompts) == 1

    asyncio.run(asyncio.wait_for(scenario(), 10))
