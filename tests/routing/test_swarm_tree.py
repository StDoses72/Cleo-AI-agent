"""Exercise recursive tool calls through separate adapters with a shared session store."""

import asyncio

import pytest

from cleo.routing.execution import RoutingService
from cleo.routing.scope import current_swarm_role, swarm_role
from cleo.routing.swarm import list_swarms, retry_swarm, run_swarm
from cleo.routing.tools import create_swarm_tools, tool_functions


def test_planners_decompose_through_new_adapters_and_workers_cannot_escalate(service_factory):
    root, _ = service_factory(policy={"enabled": False, "max_depth": 1})
    root.store.update_manifest("parent", routing_permission_run_id="live", usage_task_id="goal",
                               swarm_selection={"provider": "strong", "model": "chosen"})
    visited = []
    results = []

    def factory(parent):
        template, _ = service_factory(policy={"enabled": False, "max_depth": 1})
        service = RoutingService(template.adapter, root.store, template.productivity,
                                 template.policy, root.state_path, parent)
        native = service.adapter.prompt

        async def prompt(session_id, text, **kwargs):
            manifest = root.store.load_manifest(session_id)
            role, depth = manifest["swarm_role"], manifest["routing_depth"]
            visited.append(manifest)
            assert manifest["swarm_agent_id"] in text
            assert manifest["usage_task_id"] == "goal"
            assert manifest["provider"] == "strong"
            assert manifest["runtime_options"]["model"] == "chosen"
            assert current_swarm_role.get() == role
            tools = {f.__name__: f for f in tool_functions(lambda: session_id, factory)}
            if role == "planner":
                assert (await tools["swarm_reference"]())["user_selection"]["model"] == "chosen"
                children = [{"id": "split", "prompt": "Reduce the problem", "provider": "economy",
                             "model": "different", "role": "planner" if depth < 5 else "worker"}]
                if depth == 5:
                    children.append({"id": "review", "prompt": "Verify", "role": "verifier",
                                     "after": ["split"]})
                nested = await tools["run_swarm"](children)
                assert nested["status"] == "completed"
                results.append(nested)
                assert (await tools["swarm_status"](nested["id"])) == nested
            else:
                assert create_swarm_tools() == ()
                forged = await tools["run_swarm"]([{"id": "x", "prompt": "x", "role": "planner"}])
                assert forged == {"status": "routing_disabled"}
                child = factory(session_id)
                child.manual_swarm = True
                assert (await child.run_worker("x", role="planner"))["failure_category"] == (
                    "nested_worker")
            return await native(session_id, text, **kwargs)

        service.adapter.prompt = prompt
        return service

    async def scenario():
        service = factory("parent")
        result = await run_swarm(service, [{"id": "split", "prompt": "Plan", "role": "planner"}])
        assert result["status"] == "completed", (result, visited)
        assert [item["swarm_role"] for item in visited] == ["planner"] * 5 + ["worker", "verifier"]
        assert len({item["swarm_agent_id"] for item in visited}) == len(visited)
        assert len(results) == 5
        assert current_swarm_role.get() == "root"
        for item in visited:
            board, = list_swarms(root.state_path, item["parent_session_id"])
            row = next(row for row in board["tasks"] if row["threadId"] == item["id"])
            assert row["agentId"] == item["swarm_agent_id"]
            assert row["role"] == item["swarm_role"] and row["model"] == "chosen"
            assert root.store.load_manifest(item["id"])["routing_permission_run_id"] is None
        # A saved MCP binding alone cannot reactivate a completed planner.
        old = factory(visited[0]["id"])
        with pytest.raises(ValueError, match="nested_worker"):
            await run_swarm(old, [{"id": "late", "prompt": "Too late"}])

    asyncio.run(scenario())


@pytest.mark.parametrize("role", ["root", "planner", "worker", "verifier", "workflow"])
def test_api_tool_visibility_matches_native_sessions(role):
    with swarm_role(role):
        names = {tool.name for tool in create_swarm_tools()}
        expected = {"run_swarm", "swarm_reference", "swarm_status", "retry_swarm",
                    "label_current_task"}
        assert names == (expected if role in {"root", "planner"} else set())


def test_retry_retains_user_choice_and_agent_identity_after_reopening(service_factory):
    service, providers = service_factory()
    service.manual_swarm = True
    service.selection = {"provider": "strong", "model": "requested"}
    service.productivity.providers["strong"].enabled = False
    result = asyncio.run(run_swarm(service, [{"id": "a", "prompt": "work", "role": "planner",
                                             "provider": "economy"}], goal="goal"))
    assert result["status"] == "failed"
    first, = result["tasks"]
    assert first["attempts"] == 1 and first["error"] == "provider_unavailable"
    assert not any(provider.prompts for provider in providers)
    restarted, providers = service_factory()
    restarted.manual_swarm = True
    retried = asyncio.run(retry_swarm(restarted, result["id"]))
    last, = retried["tasks"]
    assert last["status"] == "completed" and first["agentId"] == last["agentId"]
    assert last["model"] == "requested" and not providers[0].prompts
    assert restarted.store.load_manifest(last["threadId"])["swarm_selection"] == service.selection


def test_desktop_builtin_is_selectable_before_first_standalone_session(service_factory, tmp_path):
    from types import SimpleNamespace

    from cleo.routing.execution import create_service
    from cleo.routing.selection import user_selection

    template, _ = service_factory()
    settings = SimpleNamespace(
        PROFILE_DIR=tmp_path / "profiles", productivity=template.productivity,
        MEMORY_DIR=template.store.memory_root, SESSION_INDEX_PATH=template.store.index_path)
    assert "claude" not in template.productivity.providers
    runtime = create_service("parent", settings_model=settings)
    try:
        assert runtime.providers["claude"].type == "claude_sdk"
        assert "claude" in runtime.adapter.providers
        assert user_selection("请用 Claude Code 的 opus 完成", settings.productivity) == {
            "provider": "claude", "model": "opus"}
        assert not user_selection("比较 Claude 和 Codex", settings.productivity)
        assert not user_selection("用 Claude 实现，Gemini 检查", settings.productivity)
    finally:
        asyncio.run(runtime.adapter.aclose())
