"""Dependency scheduling, recovery and host-bound access for Swarm."""

import asyncio
import json
import sqlite3
from collections import Counter
from unittest.mock import AsyncMock

import pytest
from fastmcp import Client

from cleo.mcp.memory_server import create_server
from cleo.routing import swarm, tools
from cleo.routing.scope import parent_binding_path
from cleo.routing.swarm import list_swarms, retry_swarm, run_swarm, swarm_status


def task(name, *after, **options):
    return {"id": name, "prompt": f"Do {name}", "after": list(after), **options}


def board(service):
    return list_swarms(service.state_path, service.parent_session_id)


def test_dispatches_on_dependency_completion_and_exposes_live_children(service_factory):
    async def scenario():
        service, _ = service_factory()
        busy, release, advanced = asyncio.Event(), asyncio.Event(), asyncio.Event()
        prompts = {}

        async def dispatch(prompt, *, on_start, part, **options):
            await on_start("thread-" + part)
            prompts[part] = prompt
            if part == "slow":
                busy.set()
                await release.wait()
            if part == "fast":
                await busy.wait()
            if part == "check":
                assert options.pop("agent_id").startswith("agent_")
                assert options == {"provider": "strong", "model": "m", "effort": "high",
                                   "role": "worker", "selection": {}}
                advanced.set()
                await release.wait()
            return {"status": "completed", "response": "token=secret-value " + part}

        service.run_worker = dispatch
        active = asyncio.create_task(run_swarm(service, [
            task("slow"), task("fast"),
            task("review", "fast", provider="strong", model="m", effort="high", part="check"),
            task("publish", "review", "slow"),
        ], concurrency=2))
        try:
            await asyncio.wait_for(advanced.wait(), 3)
            run, = board(service)
            assert run["status"] == "running" and run["concurrency"] == 2
            assert [row["status"] for row in run["tasks"]] == [
                "running", "completed", "running", "queued"]
            assert run["tasks"][2]["threadId"] == "thread-check"
            assert "Do slow" not in str(run) and "secret-value" not in str(run)
            assert "[fast]" in prompts["check"] and "[slow]" not in prompts["check"]
            assert (await swarm_status(service, run["id"]))["status"] == "running"
            with pytest.raises(ValueError, match="already running"):
                await retry_swarm(service, run["id"])
        finally:
            release.set()
        result = await active
        assert result["status"] == "completed"
        assert "[review]" in prompts["publish"] and "[slow]" in prompts["publish"]
        assert result == await swarm_status(service, result["swarm_id"])
        with pytest.raises(ValueError, match="already finished"):
            await retry_swarm(service, run["id"])

    asyncio.run(scenario())


@pytest.mark.parametrize("tasks", [
    [], [task("a"), task("a")], [task("a", "b")], [task("bad id")],
    [task("a", "a")], [task("a"), task("b", "a", "a")],
    [task("other"), task("a", "b"), task("b", "a")],
    [{"id": "a", "prompt": "   "}], [task("a", parent_session_id="foreign")],
])
def test_entire_graph_is_validated_before_creating_work(service_factory, tasks):
    service, _ = service_factory()
    service.run_worker = AsyncMock()
    with pytest.raises(ValueError):
        asyncio.run(run_swarm(service, tasks))
    service.run_worker.assert_not_called()
    assert board(service) == []


@pytest.mark.parametrize("limit", [0, -1, 0.5, True])
def test_invalid_concurrency_creates_no_run(service_factory, limit):
    service, _ = service_factory()
    with pytest.raises(ValueError):
        asyncio.run(run_swarm(service, [task("a")], limit))
    assert board(service) == []


@pytest.mark.parametrize("width,slots", [(40, 100), (336, 64)])
def test_no_task_count_or_parallelism_ceiling_with_bounded_handoffs(service_factory, width, slots):
    async def scenario():
        service, _ = service_factory()
        peak, running = 0, 0
        prompts = []

        async def worker(prompt, **kwargs):
            nonlocal peak, running
            running += 1
            peak = max(peak, running)
            prompts.append(prompt)
            await asyncio.sleep(0)
            running -= 1
            return {"status": "completed", "response": "result " + "x" * 9000}

        service.run_worker = worker
        tasks = [task(f"item{i}") for i in range(width)]
        result = await run_swarm(service, [*tasks, task("join", *(t["id"] for t in tasks))], slots)
        assert peak == min(slots, width) and result["concurrency"] == min(slots, width + 1)
        assert result["tasks"][-1]["output"].endswith("…")
        assert len(prompts[-1]) < 16500 and f"[item{width - 1}]" in prompts[-1]
        assert len(board(service)[0]["tasks"][0]["output"]) <= 2001

    asyncio.run(scenario())


def test_board_keeps_long_identifiers_and_redacts_compound_secret_names(service_factory):
    service, _ = service_factory()
    opaque = "token" * 300
    raw = (opaque + ' {"x-App-API_KEY-123":"private value"} '
           'MY_REFRESH_TOKEN_SUFFIX=hidden name.abc+alias@example.org')
    service.run_worker = AsyncMock(return_value={"status": "completed", "response": raw})
    asyncio.run(run_swarm(service, [task("work")]))
    assert "anchorItemId" not in board(service)[0]
    assert board(service)[0]["tasks"][0]["output"] == (
        opaque + ' {"x-App-API_KEY-123":<redacted>} MY_REFRESH_TOKEN_SUFFIX=<redacted> <email>'
    )


def test_board_and_status_never_open_private_instructions(service_factory, monkeypatch):
    service, _ = service_factory()
    service.run_worker = AsyncMock(return_value={"status": "completed", "response": "x" * 6000})
    result = asyncio.run(run_swarm(service, [task("work")], goal="private" * 5000))
    connect = sqlite3.connect

    def guarded(*args, **kwargs):
        db = connect(*args, **kwargs)

        def authorize(action, table, column, *_):
            if action == sqlite3.SQLITE_READ and (table == "goals" or column in blocked):
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        db.set_authorizer(authorize)
        return db

    monkeypatch.setattr(sqlite3, "connect", guarded)
    blocked = {"spec", "reply"}
    assert board(service)[0]["tasks"][0]["status"] == "completed"
    blocked.remove("reply")
    assert asyncio.run(swarm_status(service, result["id"])) == result


def test_retry_preserves_success_and_releases_blocked_dependencies(service_factory):
    service, _ = service_factory()
    calls = Counter()

    async def worker(prompt, *, part, **kwargs):
        calls[part] += 1
        if part == "fix" and calls[part] == 1:
            raise RuntimeError("private exception")
        if part == "join":
            assert "inspect report" in prompt and "fix report" in prompt
        return {"status": "completed", "response": f"{part} report"}

    service.run_worker = worker
    first = asyncio.run(run_swarm(service, [
        task("inspect"), task("fix"), task("join", "inspect", "fix"), task("finish", "join"),
    ]))
    assert first["status"] == "failed" and "private exception" not in str(first)
    assert [row["status"] for row in first["tasks"]] == ["completed", "failed", "blocked",
                                                         "blocked"]
    assert calls == {"inspect": 1, "fix": 1}
    reopened, _ = service_factory()
    reopened.run_worker = worker
    second = asyncio.run(retry_swarm(reopened, first["id"]))
    assert second["status"] == "completed" and len(board(service)) == 1
    assert [row["attempts"] for row in second["tasks"]] == [1, 2, 1, 1]


def test_mcp_retry_keeps_completed_workers_and_their_outputs(service_factory, monkeypatch):
    service, _ = service_factory()
    calls = Counter()

    async def worker(prompt, *, part, **kwargs):
        calls[part] += 1
        if part == "review":
            assert "[draft] draft result" in prompt
            if calls[part] == 1:
                raise RuntimeError("temporary worker failure")
        return {"status": "completed", "response": f"{part} result"}

    service.run_worker = worker
    monkeypatch.setattr(tools, "create_service", lambda *args, **kwargs: service)
    key = "d" * 32
    path = parent_binding_path(service.store.memory_root, key)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"session_id": "parent"}))
    server = create_server(str(service.store.memory_root), swarm_parent_key=key)

    async def scenario():
        async with Client(server) as client:
            run = (await client.call_tool("swarm_start", {
                "tasks": [task("draft"), task("review", "draft")], "background": False,
            })).data
            assert run["status"] == "failed"
            args = {"swarm_id": run["swarm_id"]}
            result = (await client.call_tool("swarm_retry", args)).data
            assert result["status"] == "completed"
            saved = (await client.call_tool("swarm_status", args)).data
            assert [(row["attempts"], row["output"]) for row in saved["tasks"]] == [
                (1, "draft result"), (2, "review result"),
            ]
            assert (await client.call_tool("swarm_retry", args)).data["status"] == "rejected"
            assert calls == {"draft": 1, "review": 2}

    asyncio.run(scenario())


def test_cancel_stops_active_tasks_and_records_queued_tasks(service_factory):
    async def scenario():
        service, _ = service_factory()
        started, cleaned = asyncio.Event(), asyncio.Event()

        async def wait(prompt, **kwargs):
            try:
                started.set()
                await asyncio.Event().wait()
            finally:
                cleaned.set()

        service.run_worker = wait
        active = asyncio.create_task(run_swarm(service, [task("one"), task("two")], 1))
        await asyncio.wait_for(started.wait(), 2)
        active.cancel()
        with pytest.raises(asyncio.CancelledError):
            await active
        assert cleaned.is_set()
        run, = board(service)
        assert run["status"] == "cancelled"
        assert [(t["status"], t["attempts"]) for t in run["tasks"]] == [
            ("cancelled", 1), ("cancelled", 0)]

    asyncio.run(scenario())


def test_orphaned_run_is_resumable_after_the_writer_disappears(service_factory, monkeypatch):
    service, _ = service_factory()
    service.run_worker = AsyncMock(return_value={"status": "completed", "response": "ok"})

    async def abandoned(service, db, run, specs, states, graph):
        # Simulate exit after the first result was committed and a second worker started.
        states["first"].update(status="completed", reply="saved", attempts=1)
        states["second"].update(status="running", attempts=1)
        swarm._save(db, run, states.values())

    with monkeypatch.context() as patch:
        patch.setattr(swarm, "_execute", abandoned)
        asyncio.run(run_swarm(service, [task("first"), task("second", "first")]))
    run, = board(service)
    assert run["status"] == "cancelled" and run["tasks"][0]["status"] == "completed"
    assert asyncio.run(retry_swarm(service, run["id"]))["status"] == "completed"
    service.run_worker.assert_awaited_once()
    assert "saved" in service.run_worker.await_args.args[0]


def test_parent_project_and_goal_own_retries(service_factory):
    service, _ = service_factory()
    service.store.update_manifest("parent", usage_task_id="original")
    service.run_worker = AsyncMock(return_value={"status": "failed"})
    key = asyncio.run(run_swarm(service, [task("one")]))["id"]
    service.parent_session_id = "different"
    assert board(service) == []
    for operation in (swarm_status, retry_swarm):
        with pytest.raises(ValueError):
            asyncio.run(operation(service, key))
    service.parent_session_id = "parent"
    service.store.update_manifest("parent", usage_task_id="other")
    with pytest.raises(ValueError):
        asyncio.run(retry_swarm(service, key))
    service.manual_swarm = True
    with pytest.raises(ValueError):
        asyncio.run(retry_swarm(service, key))
    manual = asyncio.run(run_swarm(service, [task("manual")]))
    assert manual["manual"] is True
    service.store.update_manifest("parent", usage_task_id="third")
    assert asyncio.run(retry_swarm(service, manual["id"]))["status"] == "failed"
    service.store.move_session("parent", "different-project")
    with pytest.raises(ValueError):
        asyncio.run(retry_swarm(service, manual["id"]))


@pytest.mark.parametrize("legacy", [True, False])
def test_bound_mcp_swarms_with_or_without_legacy_routing(service_factory, monkeypatch, legacy):
    async def scenario():
        service, providers = service_factory(policy={"enabled": legacy})
        monkeypatch.setattr(tools, "create_service", lambda *args, **kwargs: service)
        key = "b" * 32
        path = parent_binding_path(service.store.memory_root, key)
        path.parent.mkdir(parents=True, exist_ok=True)
        config = {"routing_parent_key" if legacy else "swarm_parent_key": key}
        server = create_server(str(service.store.memory_root), **config)
        async with Client(server) as client:
            names = {item.name for item in await client.list_tools()}
            assert {"swarm_start", "swarm_retry", "swarm_status"} <= names
            assert "swarm_runtime_options" in names
            assert not names.intersection({"delegate_subtask", "route_subtask",
                                           "list_execution_candidates", "subtask_status",
                                           "flag_subtask_feedback"})
            payload = {"tasks": [task("worker"), task("check", "worker", provider="strong")]}
            assert (await client.call_tool("swarm_start", payload)).data["status"] == "unsupported"
            path.write_text(json.dumps({"session_id": "parent"}))
            result = (await client.call_tool("swarm_start", payload)).data
            assert result["status"] == "completed"
            for row in result["tasks"]:
                child = service.store.load_manifest(row["threadId"])
                assert child["parent_session_id"] == "parent" and child["routing_task_id"]
                assert child["runtime_options"]["routing_mode"] == "manual"
                assert row["output"] == "Agent claims done"
            assert "[worker] Agent claims done" in providers[1].prompts[0][1]
            service.store.update_manifest("parent", runtime_options={"routing_mode": "manual"})
            denied = (await client.call_tool("swarm_start", payload)).data
            assert denied["status"] == "routing_disabled"
            service.store.update_manifest("parent", runtime_options={}, parent_session_id="other")
            denied = (await client.call_tool("swarm_start", payload)).data
            assert denied["status"] == "routing_disabled"
            assert [len(provider.prompts) for provider in providers] == [1, 1]

    asyncio.run(scenario())


@pytest.mark.parametrize("state,expected", [
    ({"runtime_options": {"routing_mode": "manual"}}, "routing_disabled"),
    ({"swarm_waking": "batch"}, "busy"),
    ({"swarm_background_run_id": "batch"}, "busy"),
])
def test_swarm_options_match_blocked_start_before_looking_up_models(
    service_factory, monkeypatch, state, expected,
):
    service, _ = service_factory()
    service.store.update_manifest("parent", **state)

    def unexpected_lookup(service):
        pytest.fail("Blocked delegation should not query candidates or prior agents")

    monkeypatch.setattr("cleo.routing.swarm_reference.swarm_reference", unexpected_lookup)
    monkeypatch.setattr(swarm, "recent_agents", unexpected_lookup)
    functions = {f.__name__: f for f in tools.tool_functions(lambda: "parent", lambda _: service)}
    options = asyncio.run(functions["swarm_runtime_options"]())
    assert options["status"] == expected
    assert options == asyncio.run(functions["swarm_start"]([task("check")]))
    if expected == "routing_disabled":
        assert options == {"status": "routing_disabled"}


def test_swarm_options_honor_explicit_model_without_alternatives(service_factory, monkeypatch):
    service, _ = service_factory()
    service.selection = {"provider": "strong", "model": "requested"}
    monkeypatch.setattr("cleo.routing.swarm_reference.swarm_reference",
                        lambda _: pytest.fail("Do not look up alternatives"))
    functions = {f.__name__: f for f in tools.tool_functions(lambda: "parent", lambda _: service)}
    options = asyncio.run(functions["swarm_runtime_options"]())
    assert options["user_selection"] == service.selection
    assert options["recent_agents"] == []


def test_goal_is_shared_and_retained_on_retry_without_replaying_started_work(service_factory):
    service, _ = service_factory()
    service.manual_swarm = True
    calls = []

    async def worker(prompt, *, part, provider=None, on_start, **kwargs):
        calls.append((part, provider))
        assert "private goal" in prompt
        if part == "unavailable" and provider:
            return {"status": "failed", "retry_on_parent": True}
        await on_start("thread-" + part)
        if part == "started" and calls.count(("started", "alternate")) == 1:
            return {"status": "failed", "retry_on_parent": True}
        return {"status": "completed", "response": "ok"}

    service.run_worker = worker
    result = asyncio.run(run_swarm(service, [
        task("unavailable", provider="alternate"), task("started", provider="alternate"),
    ], goal="private goal"))
    assert result["status"] == "failed"
    assert calls == [("unavailable", "alternate"), ("unavailable", None), ("started", "alternate")]
    assert "private goal" not in str(board(service)) and "private goal" not in str(result)
    retry = asyncio.run(retry_swarm(service, result["id"]))
    assert retry["status"] == "completed" and calls[-1] == ("started", "alternate")


def test_explicit_provider_never_falls_back(service_factory):
    service, _ = service_factory()
    service.run_worker = AsyncMock(return_value={"status": "failed", "retry_on_parent": True})
    result = asyncio.run(run_swarm(service, [task("one", provider="explicit")]))
    assert result["status"] == "failed"
    service.run_worker.assert_awaited_once()


def test_export_is_a_fresh_read_only_draft_without_bindings_or_replies(service_factory):
    from cleo.desktop.swarm_export import swarm_draft
    from cleo.workflows.models import Definition
    from cleo.workflows.validation import workflow_issues

    service, _ = service_factory()
    service.run_worker = AsyncMock(return_value={"status": "completed", "response": "private"})
    key = asyncio.run(run_swarm(service, [
        task("start", provider="strong", model="explicit"), task("second"),
        {"id": "end", "after": ["start", "second"], "prompt": "  Keep my whitespace\n"},
        task("extra", "second"),
    ], goal="private goal"))["id"]
    draft = swarm_draft(service.state_path, "parent", key)
    assert "private" not in str(draft) and "explicit" not in str(draft)
    assert swarm_draft(service.state_path, "parent", key)["id"] != draft["id"]
    definition = Definition.model_validate(draft)
    assert definition.origin == "drafted" and workflow_issues(definition, []) == []
    assert all(n.harness is None and n.access == "read" for n in definition.nodes)
    first, second, join, extra = definition.nodes
    assert join.instructions == "  Keep my whitespace\n"
    assert {(e.from_, e.to) for e in definition.edges} == {
        ("start", first.id), ("start", second.id), (first.id, join.id), (second.id, join.id),
        (second.id, extra.id), (join.id, "end"), (extra.id, "end")}
    with pytest.raises(ValueError):
        swarm_draft(service.state_path, "other", key)


def test_export_preserves_large_work_plans_and_requires_completion(service_factory):
    from cleo.desktop.swarm_export import swarm_draft

    service, _ = service_factory()
    service.run_worker = AsyncMock(return_value={"status": "completed"})
    tasks = [{"id": str(i), "prompt": "a" * 3000} for i in range(75)]
    run = asyncio.run(run_swarm(service, tasks))
    draft = swarm_draft(service.state_path, "parent", run["id"])
    assert len(draft["edges"]) == 150 and len(draft["nodes"]) == 75
    assert draft["nodes"][0]["instructions"] == tasks[0]["prompt"]
    service.run_worker = AsyncMock(return_value={"status": "failed"})
    failed = asyncio.run(run_swarm(service, tasks[:1]))
    with pytest.raises(ValueError):
        swarm_draft(service.state_path, "parent", failed["id"])


@pytest.mark.parametrize("event_first", [True, False])
def test_mcp_run_anchors_to_parent_tool_in_either_delivery_order(
    service_factory, monkeypatch, tmp_path, event_first,
):
    from cleo.harnesses.models import AgentEvent
    from cleo.harnesses.provider import ProviderTurn

    host, (provider, _) = service_factory()
    worker, _ = service_factory()
    key = "c" * 32
    provider.delegation_parent_key = lambda _: key
    worker.state_path = host.store.memory_root / ".routing"
    worker.run_worker = AsyncMock(return_value={"status": "completed", "response": "done"})
    monkeypatch.setattr(tools, "create_service", lambda *args, **kwargs: worker)
    launched, shown, turn_ids = {}, [], []

    async def prompt(identifier, text, on_event):
        server = create_server(str(host.store.memory_root), swarm_parent_key=key)
        inputs = {name: {"tasks": [task(name)]} for name in ("api", "ui")}

        async def events():
            for name, arguments in inputs.items():
                await on_event(AgentEvent(provider=provider.name, type="tool_call", data={
                    "payload": {"item": {"id": name, "tool": "swarm_start",
                                         "server": "cleo", "arguments": arguments}}}))

        if event_first:
            await events()
        async with Client(server) as client:
            # Two concurrent native calls may reach the subprocess in reverse order.
            for name in reversed(inputs):
                run = (await client.call_tool("swarm_start", inputs[name])).data
                launched[name] = run["id"]
                if event_first:
                    assert run["anchorItemId"].endswith(":tool:" + name)
                else:
                    assert run["anchorItemId"] == turn_ids[0]
        if not event_first:
            await events()
        return ProviderTurn(identifier, "native", "completed", response="done")

    provider.prompt = prompt

    async def scenario():
        session = await host.adapter.create_session(provider.name, project_path=str(tmp_path))
        worker.parent_session_id = session.id

        async def capture(event):
            if event.type == "turn_started":
                turn_ids.append(event.data["turnId"])
            if event.type == "tool_call":
                shown.append(event.data["timeline_id"])

        await host.adapter.prompt(session.id, "launch both", on_event=capture)
        assert len(shown) == 2
        assert {row["id"]: row["anchorItemId"] for row in board(worker)} == {
            launched["api"]: shown[0], launched["ui"]: shown[1]}

    asyncio.run(scenario())


@pytest.mark.parametrize("role", ["worker", "verifier", "planner"])
def test_follow_up_resumes_native_session_after_restart_with_current_access(service_factory, role):
    service, _ = service_factory()
    service.store.update_manifest("parent", runtime_options={
        "sandbox": "full-access", "approval_mode": "deny_all"})
    original, = asyncio.run(run_swarm(service, [
        task("original", role=role, part="API", provider="strong", model="review-model"),
    ]))["tasks"]
    before = service.store.load_manifest(original["threadId"])
    service.store.update_manifest("parent", runtime_options={"sandbox": "read-only"},
                                  routing_permission_run_id="new-run")
    reopened, providers = service_factory()
    functions = {f.__name__: f for f in tools.tool_functions(
        lambda: "parent", lambda parent: reopened)}
    roster = asyncio.run(functions["swarm_runtime_options"]())["recent_agents"]
    assert roster == [{"agentId": original["agentId"], "swarmId": board(service)[0]["id"],
                       "role": role, "id": "original",
                       "part": "API", "provider": "strong", "model": "review-model"}]
    result = asyncio.run(functions["swarm_start"]([
        task("recheck", role=role, resume_agent_id=original["agentId"])]))
    follow, = result["tasks"]
    assert result["status"] == "completed", result
    assert follow["agentId"] == original["agentId"] and follow["threadId"] == original["threadId"]
    after = reopened.store.load_manifest(follow["threadId"])
    assert before["routing_task_id"] != after["routing_task_id"]
    assert after["routing_permission_run_id"] is None
    assert after["title"] == before["title"]
    assert not providers[0].prompts
    (native, prompt, options), = providers[1].prompts
    assert native == before["native_session_id"] == after["native_session_id"]
    assert "recheck" in prompt and options.model == "review-model"
    assert options.sandbox == "read-only" and options.approval_mode == "deny_all"
    assert [e["type"] for e in reopened.store.read_events(after["id"])].count("user_message") == 2
    assert len(reopened.store.list_sessions()) == 2
    assert len(swarm.recent_agents(reopened)) == 1


def test_returning_agent_cannot_cross_scope_or_be_silently_replaced(service_factory):
    service, providers = service_factory()
    first, = asyncio.run(run_swarm(service, [task("one")]))["tasks"]
    agent = first["agentId"]
    again = task("next", resume_agent_id=agent)
    for graph in ([again, task("two", resume_agent_id=agent)],
                  [{**again, "role": "planner"}], [{**again, "provider": "strong"}],
                  [{**again, "resume_agent_id": "agent_" + "f" * 32}]):
        with pytest.raises(ValueError):
            asyncio.run(run_swarm(service, graph))
    service.store.update_manifest("parent", usage_task_id="new")
    assert swarm.recent_agents(service) == []
    with pytest.raises(ValueError):
        asyncio.run(run_swarm(service, [again]))
    service.store.update_manifest("parent", usage_task_id=None)
    service.store.update_manifest(first["threadId"], parent_session_id="unrelated")
    assert swarm.recent_agents(service) == []
    rejected, = asyncio.run(run_swarm(service, [again], goal="follow-up"))["tasks"]
    assert rejected["error"] == "agent_session_unavailable"
    assert len(providers[0].prompts) == 1 and not providers[1].prompts


def test_retry_uses_same_native_session_and_keeps_completed_outputs(service_factory):
    service, providers = service_factory()
    providers[1].behavior = "failure"
    run = asyncio.run(run_swarm(service, [
        task("api"), task("verify", "api", role="verifier", provider="strong")]))
    original = run["tasks"][1]
    assert original["status"] == "failed"
    reopened, providers = service_factory()
    result = asyncio.run(retry_swarm(reopened, run["id"]))
    assert result["status"] == "completed", result
    assert result["tasks"][1]["threadId"] == original["threadId"]
    assert not providers[0].prompts
    assert "[api] Agent claims done" in providers[1].prompts[0][1]


def test_cancel_one_live_worker_removes_its_chain_and_keeps_siblings(service_factory):
    async def scenario():
        service, _ = service_factory()
        started, stopped, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
        calls = []

        async def worker(prompt, *, part, on_start, **kwargs):
            calls.append(part)
            await on_start("child-" + part)
            if part == "slow":
                started.set()
                try:
                    await release.wait()
                finally:
                    stopped.set()
            if part == "keep":
                await release.wait()
            return {"status": "completed", "response": part}

        service.run_worker = worker
        job = asyncio.create_task(run_swarm(service, [
            task("slow"), task("keep"), task("queued", "slow"), task("join", "queued", "keep"),
        ], concurrency=2))
        await asyncio.wait_for(started.wait(), 3)
        run, = board(service)
        key = run["id"]
        cancel = next(fn for fn in tools.tool_functions(lambda: "parent", lambda _: service)
                      if fn.__name__ == "swarm_cancel")
        try:
            assert (await cancel(key, "other"))["status"] == "rejected"
            assert (await cancel(key, "slow"))["removed"] == ["join", "queued", "slow"]
            await asyncio.wait_for(stopped.wait(), 3)
            assert not job.done()
            assert [t["id"] for t in board(service)[0]["tasks"]] == ["keep"]
            hidden = swarm.dismissed_agents(service.state_path, "parent")
            assert run["tasks"][0]["agentId"] in hidden
        finally:
            release.set()
        result = await job
        assert result["status"] == "completed" and calls == ["slow", "keep"]
        assert [t.id for t in swarm.completed_tasks(service.state_path, "parent", key)] == ["keep"]
        assert (await cancel(key, "keep"))["status"] == "rejected"
        with pytest.raises(ValueError, match="already finished"):
            await retry_swarm(service, key)

    asyncio.run(scenario())


def test_cancel_unfinished_removes_failed_and_queued_before_dispatch(service_factory):
    async def scenario():
        service, _ = service_factory()
        service.run_worker = AsyncMock(return_value={"status": "failed"})
        failed = await run_swarm(service, [task("fail"), task("blocked", "fail")])
        await swarm.cancel_swarm(service, failed["id"])
        assert not board(service)
        with swarm.desktop_slot(service.state_path, "parent") as key:
            await run_swarm(service, [task("new")], anchor_item_id="turn", dispatch_id=key)
            await swarm.cancel_swarm(service, key)
            result = await swarm.execute_queued(
                service, swarm.queued_graph(service.state_path, "parent", key))
            assert result["status"] == "cancelled" and result["tasks"] == []
            assert not board(service)
            assert not swarm.claim_completion(service.state_path, {"id": "parent"}, key)
        service.run_worker.assert_awaited_once()

    asyncio.run(scenario())


@pytest.mark.parametrize("action", ["finish", "remove", "retry"])
def test_foreground_swarm_outlives_mcp_response_windows(service_factory, monkeypatch, action):
    """Exercise multiple calls on a real MCP server while one native prompt stays live."""
    async def scenario():
        service, _ = service_factory()
        monkeypatch.setattr(tools, "_PROGRESS_INTERVAL", .05)
        monkeypatch.setattr(tools, "create_service", lambda *args, **kwargs: service)
        key = "c" * 32
        binding = parent_binding_path(service.store.memory_root, key)
        binding.parent.mkdir(parents=True, exist_ok=True)
        binding.write_text(json.dumps({"session_id": "parent", "turn_id": "same-turn"}))
        release = asyncio.Event()
        stopped = asyncio.Event()
        calls = []

        async def worker(prompt, **kwargs):
            calls.append(kwargs["part"])
            if action == "retry" and len(calls) == 1:
                return {"status": "failed", "failure_category": "network"}
            try:
                await release.wait()
                return {"status": "completed", "response": "finished once"}
            finally:
                stopped.set()

        service.run_worker = worker
        server = create_server(str(service.store.memory_root), swarm_parent_key=key)
        async with Client(server) as client:
            result = (await client.call_tool("swarm_start", {
                "tasks": [task("long")], "background": False,
            })).data
            args = {"swarm_id": result["swarm_id"]}
            if action == "retry":
                assert result["status"] == "failed"
                result = (await client.call_tool("swarm_retry", args)).data
            assert result["status"] == "running" and "swarm_status" in result["guidance"]
            for _ in range(2):
                update = (await client.call_tool("swarm_status", args)).data
                assert update["status"] == "running" and not stopped.is_set()
                assert update["tasks"][0]["agentId"] == result["tasks"][0]["agentId"]
            if action == "remove":
                cancel = await client.call_tool("swarm_cancel", {**args, "task_id": "long"})
                assert cancel.data["removed"] == ["long"]
            else:
                release.set()
            await asyncio.wait_for(stopped.wait(), 2)
            final = (await client.call_tool("swarm_status", args)).data
            if action == "remove":
                assert final["status"] == "cancelled" and not final["tasks"]
            else:
                assert final["status"] == "completed"
                assert final["tasks"][0]["output"] == "finished once"
            assert calls == ["long"] * (2 if action == "retry" else 1)

    asyncio.run(asyncio.wait_for(scenario(), 6))


def test_foreground_progress_stops_with_owning_turn(service_factory, monkeypatch):
    async def scenario():
        service, _ = service_factory()
        monkeypatch.setattr(tools, "_PROGRESS_INTERVAL", .02)
        stopped = asyncio.Event()

        async def work(*args, **kwargs):
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()

        service.run_worker = work
        _, start, status, *_ = tools.tool_functions(lambda: "parent", lambda _: service)
        result = await start([task("still-running")], background=False)
        assert result["status"] == "running"
        service.store.update_manifest("parent", routing_permission_run_id="new-turn")
        await asyncio.wait_for(stopped.wait(), 3)
        # A worker exits before the scheduler finalizes its durable board.
        await status(result["swarm_id"])
        assert board(service)[0]["status"] == "cancelled"

    asyncio.run(scenario())
