import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

from langchain_core.messages import AIMessageChunk

from cleo.routing.scope import current_scope


def test_explicit_codex_tool_preserves_selected_model(monkeypatch):
    from cleo.agents.tools import codex_tools

    start = AsyncMock(return_value=SimpleNamespace(model_dump=lambda: {"status": "legacy"}))
    monkeypatch.setattr(codex_tools, "_default_adapter", lambda: SimpleNamespace(start=start))
    result = asyncio.run(
        codex_tools.codex_tool.ainvoke({"prompt": "task", "model": "explicit-model"})
    )
    assert result == {"status": "legacy"}
    start.assert_awaited_once_with("task", ".", "explicit-model")


def test_agent_stream_binds_parent_without_changing_its_model(tmp_path):
    from cleo.agents.cleo import Agent

    class Graph:
        async def astream(self, inputs, **kwargs):
            assert current_scope.get().parent_session_id == "stream-parent"
            assert current_scope.get().project_path == tmp_path
            yield AIMessageChunk(content="main response")

    agent = Agent.__new__(Agent)
    agent.root_dir = tmp_path
    agent.deepagent = Graph()
    agent.model_name = "session-main"

    async def scenario():
        result = [chunk async for chunk in agent.stream_text("user request", "stream-parent")]
        assert result == ["main response"]
        assert agent.model_name == "session-main" and current_scope.get() is None

    asyncio.run(scenario())


def test_langchain_exposes_only_swarm_and_reports_invalid_tasks_safely(service_factory):
    from cleo.routing.tools import tool_functions

    service, providers = service_factory()
    bound = tool_functions(lambda: "parent", lambda _: service)
    functions = {item.__name__: item for item in bound}
    assert set(functions) == {"swarm_reference", "run_swarm", "swarm_status", "retry_swarm",
                              "label_current_task"}
    result = asyncio.run(functions["run_swarm"]([{
        "id": "worker", "prompt": "confidential", "role": "admin", "agent_id": "spoofed"}]))
    assert result["status"] == "rejected"
    assert {field["field"] for field in result["fields"]} == {"role", "agent_id"}
    assert "confidential" not in str(result) and "spoofed" not in str(result)
    assert not any(provider.prompts for provider in providers)
