"""The desktop command, parent transcript, scheduler and Swarm board share one live store."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from cleo.config.settings import ClaudeHarnessSettings, CodexHarnessSettings, ProductivitySettings
from cleo.routing.execution import RoutingService
from tests.desktop.test_task_questions import _service


@pytest.fixture
def desk(monkeypatch, tmp_path):
    service, _, workspace = _service(tmp_path)
    service.settings.PROFILE_DIR = tmp_path / "config" / "profiles"
    service.settings.productivity = ProductivitySettings(providers={
        "codex": CodexHarnessSettings(), "claude": ClaudeHarnessSettings()})
    service.store.create_session(
        session_id="parent", space="productivity", project="project", provider="codex",
        cwd=str(workspace), owner_type="user")
    service.store.update_manifest("parent", runtime_options={"model": "my-model"})
    adapter = SimpleNamespace(providers=("codex", "claude"), aclose=AsyncMock())
    monkeypatch.setattr("cleo.integrations.harnesses.factory.build_agent_adapter",
                        lambda *args, **kwargs: adapter)
    script = SimpleNamespace(service=service, store=service.store, calls=[], replies=[],
                             adapter=adapter, started=asyncio.Event())

    async def worker(routing, prompt, *, on_start=None, **params):
        assert routing.manual_swarm
        assert routing.permission_run_id == service._runs.run_id("parent")
        thread_id = f"worker-{len(script.calls) + 1}"
        script.calls.append({"prompt": prompt, **params})
        if on_start:
            await on_start(thread_id)
        response = script.replies.pop(0)
        if response is script.started:
            script.started.set()
            await asyncio.Event().wait()
        if isinstance(response, dict):
            return response
        return {"status": "completed", "response": response, "thread_id": thread_id,
                "selected_candidate": {"provider": params.get("provider") or "codex"}}

    monkeypatch.setattr(RoutingService, "run_worker", worker)
    return script


async def turn(desk, command):
    events = []

    async def emit(event):
        events.append(event)

    await desk.service.stream_turn(thread_id="parent", prompt=command, attachments=[],
                                   emit=emit, run_id="live-turn")
    assert not desk.service._runs.is_running("parent")
    assert desk.store.load_manifest("parent").get("routing_permission_run_id") is None
    return events


def board(desk):
    run, = asyncio.run(desk.service.list_swarms(thread_id="parent"))
    return run


def test_goal_plans_in_readonly_and_verifies_the_actual_handoff(desk):
    def append(text, **data):
        desk.store.append_event(session_id="parent", space="productivity", project="project",
                                event_type="user_message", actor="agent", content=text, data=data)

    append("original request")
    append("hidden message", hidden=True)
    desk.replies = [
        'Here is the plan.\n```json\n{"tasks":[{"id":"check","part":"审查","prompt":"Inspect",'
        '"provider":"claude","model":"invented","effort":"made-up"},'
        '{"id":"verify","prompt":"Fix","after":["check"]}]}\n```',
        "inspection evidence", "changes made", "verified final answer"]
    events = asyncio.run(turn(desk, "/swarm @goal 完成修复"))
    assert [event["type"] for event in events] == ["queried", "turn-started", "upsert-item", "done"]
    assert events[1]["item"]["content"] == "/swarm 完成修复"
    assert events[2]["item"]["content"] == "verified final answer"
    plan, inspect, fix, verify = desk.calls
    assert plan["read_only"] and "original request" in plan["prompt"]
    assert "hidden message" not in plan["prompt"]
    assert inspect["provider"] == "claude" and inspect["model"] is inspect["effort"] is None
    assert "完成修复" in inspect["prompt"] and "inspection evidence" in fix["prompt"]
    assert "inspection evidence" in verify["prompt"] and "changes made" in verify["prompt"]
    run = board(desk)
    assert run["status"] == "completed"
    assert run["anchorItemId"] == events[1]["item"]["id"]
    assert [task["id"] for task in run["tasks"]] == ["check", "verify", "verify_"]
    assert run["tasks"][-1]["after"] == ["check", "verify"]
    assert "完成修复" not in str(run) and "Inspect" not in str(run)
    assert desk.store.load_manifest("parent")["status"] == "completed"
    messages = [item["content"] for item in desk.store.read_events("parent")
                if item["type"] == "assistant_message"]
    assert messages == ["verified final answer"]
    desk.adapter.aclose.assert_awaited_once()
    draft = asyncio.run(desk.service.workflow_from_swarm(thread_id="parent", swarm_id=run["id"]))
    assert draft["origin"] == "drafted"
    assert all(node["access"] == "read" for node in draft["nodes"])
    assert [node["instructions"] for node in draft["nodes"][:2]] == ["Inspect", "Fix"]
    assert "完成修复" not in str(draft) and "inspection evidence" not in str(draft)


@pytest.mark.parametrize("plan", [
    "no JSON",
    '{"tasks":[{"id":"a","prompt":"unsafe","after":["a"]}]}',
    '{"tasks":[{"id":"a","prompt":"unsafe","approval_mode":"bypassPermissions"}]}',
    {"status": "failed", "failure_category": "parent_permissions"},
    {"status": "failed", "response": '{"tasks":[{"id":"a","prompt":"unsafe"}]}'},
])
def test_invalid_or_unavailable_planner_runs_the_goal_then_verifies(desk, plan):
    desk.replies = [plan, "implementation", "answer"]
    events = asyncio.run(turn(desk, "/swarm fix issue"))
    assert events[-1]["type"] == "done"
    assert [row["id"] for row in board(desk)["tasks"]] == ["work", "verify"]
    assert "fix issue" in desk.calls[1]["prompt"] and "unsafe" not in desk.calls[1]["prompt"]
    assert "implementation" in desk.calls[2]["prompt"]


def test_native_stop_in_planner_never_launches_workers_or_reuses_a_stale_approval_run(desk):
    desk.store.update_manifest("parent", routing_permission_run_id="crashed-turn",
                               routing_permission_preset="full")
    desk.replies = [{"status": "failed", "failure_category": "user_cancelled"}]
    events = asyncio.run(turn(desk, "/swarm fix issue"))
    assert events[-1]["type"] == "error" and len(desk.calls) == 1
    assert not asyncio.run(desk.service.list_swarms(thread_id="parent"))
    assert desk.store.load_manifest("parent")["status"] == "cancelled"
    desk.adapter.aclose.assert_awaited_once()


def test_explicit_graph_preserves_runtime_and_retry_only_repeats_unfinished_work(desk):
    tasks = [{"id": "start", "part": "one", "prompt": "private prompt", "provider": "claude",
              "model": "chosen", "effort": "high"},
             {"id": "middle", "prompt": "build", "after": ["start"]},
             {"id": "end", "prompt": "report", "after": ["middle"]}]
    desk.replies = ["first output", {"status": "failed", "failure_category": "network"},
                    "second output", "last output"]
    events = asyncio.run(turn(desk, "/swarm " + json.dumps({"tasks": tasks, "concurrency": 7})))
    assert events[-1]["type"] == "error"
    assert events[-2]["item"]["content"] == "first output"
    assert "private prompt" not in str(events)
    assert desk.calls[0] == {"prompt": "private prompt", "part": "one", "provider": "claude",
                             "role": "worker", "agent_id": board(desk)["tasks"][0]["agentId"],
                             "selection": {"provider": "claude", "model": "chosen"},
                             "model": "chosen", "effort": "high"}
    run = board(desk)
    assert [item["status"] for item in run["tasks"]] == ["completed", "failed", "blocked"]
    with pytest.raises(ValueError):
        asyncio.run(desk.service.workflow_from_swarm(thread_id="parent", swarm_id=run["id"]))
    retried = asyncio.run(turn(desk, f"/swarm retry {run['id']}"))
    assert board(desk)["anchorItemId"] == run["anchorItemId"] == events[1]["item"]["id"]
    assert retried[1]["item"]["id"] != run["anchorItemId"]
    assert retried[-1]["type"] == "done" and retried[-2]["item"]["content"] == "last output"
    assert "first output" in desk.calls[2]["prompt"] and "second output" in desk.calls[3]["prompt"]
    assert [item["attempts"] for item in board(desk)["tasks"]] == [1, 2, 1]
    assert desk.adapter.aclose.await_count == 2


def test_user_stop_cancels_the_live_worker_and_blocks_new_work(desk):
    async def scenario():
        desk.replies = [desk.started]
        task = asyncio.create_task(turn(desk, '/swarm {"tasks":[{"id":"a","prompt":"run"},'
                                        '{"id":"b","prompt":"continue","after":["a"]}]}'))
        await asyncio.wait_for(desk.started.wait(), 3)
        run, = await desk.service.list_swarms(thread_id="parent")
        assert run["status"] == "running" and run["tasks"][0]["threadId"] == "worker-1"
        assert await desk.service.cancel_run(thread_id="parent", run_id="live-turn") == {
            "cancelled": True}
        assert (await task)[-1]["type"] == "error"

    asyncio.run(scenario())
    assert len(desk.calls) == 1
    assert desk.store.load_manifest("parent")["status"] == "cancelled"
    assert [item["status"] for item in board(desk)["tasks"]] == ["cancelled", "cancelled"]
    desk.adapter.aclose.assert_awaited_once()


def test_planner_resolves_follow_up_without_baking_the_old_goal_into_the_draft(desk):
    desk.store.append_event(session_id="parent", space="productivity", project="project",
                            event_type="user_message", actor="agent",
                            content="Investigate export.py, token=private-value")
    desk.replies = [
        json.dumps({"brief": "Earlier file: export.py",
                    "tasks": [{"id": "check", "prompt": "Review the file in question"}]}),
        "reviewed", "verified",
    ]
    asyncio.run(turn(desk, "/swarm finish the review"))
    plan, worker, verifier = desk.calls
    assert "export.py" in plan["prompt"] and "private-value" not in plan["prompt"]
    assert "export.py" in worker["prompt"] and "export.py" in verifier["prompt"]
    run = board(desk)
    draft = asyncio.run(desk.service.workflow_from_swarm(thread_id="parent", swarm_id=run["id"]))
    assert "export.py" not in str(draft) and "export.py" not in str(run)


@pytest.mark.parametrize("goal", [
    '{"goal":"检查项目","provider":"claude","model":"claude-special"}',
    '用 Claude 的 claude-special 检查项目',
    'Use claude with model claude-special to inspect the project',
])
def test_user_choice_overrides_planner_and_bypasses_aa(desk, monkeypatch, goal):
    def forbidden(*args):
        pytest.fail("Explicit user choices must bypass the reference")

    monkeypatch.setattr("cleo.desktop.swarm_runs.swarm_reference", forbidden)
    desk.replies = ['{"tasks":[{"id":"a","prompt":"Check","provider":"codex","model":"other"}]}',
                    "evidence", "answer"]
    events = asyncio.run(turn(desk, "/swarm " + goal))
    assert events[-1]["type"] == "done"
    assert [call["role"] for call in desk.calls] == ["planner", "worker", "verifier"]
    assert all(call["provider"] == "claude" and call["model"] == "claude-special"
               for call in desk.calls)
    assert not desk.store.load_manifest("parent").get("swarm_selection")


def test_planner_receives_reference_and_can_choose_any_configured_model(desk, monkeypatch):
    def reference(*args):
        return {"advisory_only": True, "benchmark": {"stale": True}, "candidates": [
            {"provider": "codex", "model": "highest", "score": 99},
            {"provider": "claude", "model": "better-fit", "score": 40}]}

    monkeypatch.setattr("cleo.desktop.swarm_runs.swarm_reference", reference)
    desk.replies = ['{"tasks":[{"id":"a","role":"planner","prompt":"Check",'
                    '"provider":"claude","model":"better-fit"}]}', "evidence", "answer"]
    asyncio.run(turn(desk, "/swarm Compare Codex and Claude"))
    assert '"stale":true' in desk.calls[0]["prompt"] and "highest" in desk.calls[0]["prompt"]
    assert desk.calls[1]["provider"] == "claude" and desk.calls[1]["model"] == "better-fit"
    assert [row["role"] for row in board(desk)["tasks"]] == ["planner", "verifier"]


def test_running_descendants_have_no_display_depth_ceiling(desk, monkeypatch):
    parent = "parent"
    for index in range(12):
        child = f"planner-{index}"
        desk.store.create_session(session_id=child, space="productivity", project="project",
                                  provider="codex", owner_type="user", parent_session_id=parent)
        parent = child
    monkeypatch.setattr(desk.service._runs, "is_running", lambda key: key == "parent")
    leaf = desk.store.load_manifest(parent)
    assert desk.service._ancestor_run_live(leaf)
    desk.store.update_manifest("planner-0", parent_session_id=parent)
    assert not desk.service._ancestor_run_live(leaf)


def test_worker_approval_event_and_snapshot_keep_the_child_and_resolve_on_parent(desk, monkeypatch):
    from cleo.routing.approvals import worker_approval
    from cleo.routing.catalog import atomic_json

    task_id = "task_" + "1" * 32
    adapter = AsyncMock()

    async def worker(routing, prompt, *, on_start, agent_id, **kwargs):
        desk.store.create_session(session_id="child", parent_session_id="parent",
                                  space="productivity", project="project",
                                  owner_type="agent", provider="codex")
        desk.store.update_manifest("child", routing_task_id=task_id, swarm_agent_id=agent_id,
                                   swarm_role="worker", routing_permission_run_id="live-turn")
        atomic_json(routing.state_path / "tasks" / f"{task_id}.json", {
            "parent_session_id": "parent", "task_id": task_id, "agent_id": agent_id,
            "role": "worker", "status": "running",
            "attempts": [{"session_id": "child", "status": "running"}],
        })
        await on_start("child")
        await worker_approval(desk.store, adapter, "parent", "child", task_id,
                              {"id": "decision", "availableDecisions": ["accept", "cancel"]},
                              run_id="live-turn")
        return {"status": "completed", "response": "approved"}

    async def emit(event):
        if event["type"] == "approval-request":
            request = event["request"]
            assert request["threadId"] == "parent" and request["originThreadId"] == "child"
            snapshot = await desk.service.load_thread(thread_id="parent", activate=False)
            assert snapshot["pendingApprovals"] == [request]
            await desk.service.resolve_approval(thread_id=request["threadId"],
                                                approval_id=request["id"], decision="accept")

    monkeypatch.setattr(RoutingService, "run_worker", worker)
    asyncio.run(asyncio.wait_for(desk.service.stream_turn(
        thread_id="parent", prompt='/swarm {"tasks":[{"id":"a","prompt":"run"}]}',
        attachments=[], emit=emit, run_id="live-turn",
    ), timeout=5))
    adapter.resolve_approval.assert_awaited_once_with("child", "decision", "accept")


def test_stopped_first_swarm_allows_normal_message_after_reopen(desk):
    from cleo.harnesses.provider import ProviderTurn

    async def scenario():
        desk.store.update_manifest("parent", native_history="codex")
        desk.replies = [desk.started]
        running = asyncio.create_task(turn(desk, "/swarm check the build"))
        await asyncio.wait_for(desk.started.wait(), 3)
        await desk.service.cancel_run(thread_id="parent", run_id="live-turn")
        await running
        assert desk.store.load_manifest("parent")["status"] == "cancelled"
        desk.store._native.forget("parent")
        provider = desk.service._adapter()._provider("codex")
        provider.native_history = "codex"
        provider.prompt = AsyncMock(return_value=ProviderTurn(
            "native-provider-new", "next", "completed", response="OK"))
        events = await turn(desk, "continue here")
        assert events[-1]["type"] == "done"
        sent = provider.prompt.await_args.args[1]
        assert "/swarm check the build" in sent and sent.endswith("continue here")
        assert len(desk.calls) == 1

    asyncio.run(scenario())


@pytest.mark.parametrize("fresh", [False, True])
def test_planner_keeps_original_verifier_with_returning_worker(desk, monkeypatch, fresh):
    from cleo.desktop.swarm_runs import _plan

    owner, reviewer = "agent_" + "1" * 32, "agent_" + "2" * 32
    roster = [{"swarmId": "prior", "role": "worker", "agentId": owner},
              {"swarmId": "prior", "role": "verifier", "agentId": reviewer}]
    monkeypatch.setattr("cleo.desktop.swarm_runs.recent_agents", lambda service: roster)
    plan = {"tasks": [{"id": "fix", "prompt": "Repair", "resume_agent_id": owner}]}
    if fresh:
        plan["verifier_agent_id"] = None
    service = SimpleNamespace(
        selection={"provider": "codex"}, productivity=desk.service.settings.productivity,
        adapter=desk.adapter, run_worker=AsyncMock(return_value={
            "status": "completed", "response": json.dumps(plan)}))
    tasks, _ = asyncio.run(_plan(service, "recheck", "[]"))
    assert reviewer in service.run_worker.await_args.args[0]
    assert tasks[0]["resume_agent_id"] == owner
    assert tasks[-1].get("resume_agent_id") == (None if fresh else reviewer)
