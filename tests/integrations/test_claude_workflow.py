"""Offline regression for a workflow review that asks to leave Claude's plan mode (#270)."""

import asyncio
from contextlib import nullcontext
from contextvars import Context
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from claude_agent_sdk import (
    PermissionResultAllow,
    PermissionResultDeny,
    ResultMessage,
    ToolPermissionContext,
)

from cleo.harnesses import AgentAdapter
from cleo.integrations.harnesses.claude import ClaudeProvider
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.workflows.engine import NodeTask
from cleo.workflows.models import Node
from cleo.workflows.receipts import ITEMS_TOOL, VERDICT_TOOL, _submit, collect, submission_scope


@pytest.fixture
def provider(tmp_path, monkeypatch):
    class Client:
        connect = AsyncMock()
        disconnect = AsyncMock()
        query = AsyncMock()
        set_permission_mode = AsyncMock()

        def __init__(self, options):
            self.options = options

        async def get_mcp_status(self):
            return {"mcpServers": [{"name": n, "status": "connected"}
                                   for n in self.options.mcp_servers]}

        async def ask(self, tool, data):
            # The SDK callback need not run in the task that connected the session.
            return await asyncio.create_task(self.options.can_use_tool(
                tool, data, ToolPermissionContext(tool_use_id=tool)), context=Context())

    monkeypatch.setattr("cleo.integrations.harnesses.claude.ClaudeSDKClient", Client)
    return ClaudeProvider(memory_mcp=MemoryMcp(tmp_path / "memory"))


@pytest.mark.parametrize("tool,value", [
    (None, None),
    (VERDICT_TOOL, {"verdict": "pass", "feedback": "Ready"}),
    (VERDICT_TOOL, {"verdict": "revise", "feedback": "Add a test"}),
    (ITEMS_TOOL, ["first", "second"]),
])
def test_review_finishes_in_plan_mode(tmp_path, provider, tool, value):
    async def scenario():
        adapter = AgentAdapter(tmp_path)
        adapter.register(provider)
        await adapter.prepare_session("claude")
        task = NodeTask(Node(id="review"), "inspect", {}, judge=tool == VERDICT_TOOL,
                        lists=tool == ITEMS_TOOL)
        with submission_scope(task) as receipt:
            session = await adapter.create_session("claude", use_prepared=False)
            await adapter.update_session_options(session.id, approval_mode="plan")
            runtime = provider._sessions[adapter._sessions[session.id].provider_session_id]
            client = runtime.client

            async def receive():
                denial = await client.ask("ExitPlanMode", {})
                assert isinstance(denial, PermissionResultDeny)
                assert not denial.interrupt
                for name in (VERDICT_TOOL, ITEMS_TOOL):
                    assert (name in denial.message) == (name == tool)
                if tool:
                    name = f"mcp__cleo__{tool}"
                    args = client.options.mcp_servers["cleo"]["args"]
                    path = Path(args[args.index("--workflow-receipt") + 1])
                    assert path == receipt and client.options.allowed_tools == [name]
                    data = value if tool == VERDICT_TOOL else {"items": value}
                    assert isinstance(await client.ask(name, data), PermissionResultAllow)
                    _submit(path, tool, value)
                yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1,
                                    is_error=False, num_turns=1, session_id="review",
                                    result="Report", permission_denials=[{
                                        "tool_name": "ExitPlanMode", "tool_use_id": "ExitPlanMode",
                                    }])

            client.receive_messages = receive
            result = await adapter.prompt(session.id, "inspect")
            assert result.status == "completed" and not result.error
            handoff = collect(receipt, result.response)
            assert handoff.text.startswith("Report")
            if tool == VERDICT_TOOL:
                assert handoff.verdict == value["verdict"]
            if tool == ITEMS_TOOL:
                assert handoff.items == tuple(value)
            assert runtime.options.approval_mode == "plan"
            assert not any(e.type == "permission_request" for e in result.events)
            decision, = [e.data for e in result.events if e.type == "permission_response"]
            assert (decision["decision"], decision["source"]) == ("decline", "policy")
            for name in ("Edit", "Bash"):
                assert isinstance(await client.ask(name, {}), PermissionResultDeny)
            await adapter.close(session.id)
        # The ordinary draft is still available, with its original permissions and tools.
        ordinary = await adapter.create_session("claude")
        draft = provider._sessions[adapter._sessions[ordinary.id].provider_session_id].client
        assert draft is not client
        assert "--workflow-receipt" not in draft.options.mcp_servers["cleo"]["args"]
        await adapter.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("editing_node", [False, True])
@pytest.mark.parametrize("decision", ["accept", "cancel"])
def test_ordinary_and_editing_plan_approval(tmp_path, provider, editing_node, decision):
    async def scenario():
        task = NodeTask(Node(id="edit", access="write"), "edit", {}, judge=True)
        with submission_scope(task) if editing_node else nullcontext():
            session = await provider.create_session(str(tmp_path))
            await provider.update_session_options(
                session.id, approval_mode="default" if editing_node else "plan")
            await provider.enable_user_approvals(session.id)
            runtime = provider._sessions[session.id]

            async def respond(event):
                if event.type == "permission_request":
                    await provider.resolve_approval(session.id, event.data["id"], decision)

            runtime.approvals.callback = respond
            result = await asyncio.wait_for(runtime.client.ask("ExitPlanMode", {}), 1)
            if decision == "accept":
                assert isinstance(result, PermissionResultAllow)
            else:
                assert isinstance(result, PermissionResultDeny) and result.interrupt
            await provider.close(session.id)

    asyncio.run(scenario())
