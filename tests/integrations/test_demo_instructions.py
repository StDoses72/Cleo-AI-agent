"""Both productivity harnesses start Cleo's memory server, which states the cleo-demo format.

Issue #177.
"""

import asyncio
import sys
import tomllib

from fastmcp import Client
from fastmcp.client.transports import StdioTransport

from cleo.integrations.harnesses.claude import ClaudeProvider
from cleo.integrations.harnesses.codex import CodexProvider
from cleo.integrations.harnesses.codex_approvals import CodexApprovalBroker
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.mcp.memory_server import DEMO_INSTRUCTIONS


def _served_instructions(command: str, args: list[str], cwd) -> str:
    """Purpose: Start a server as a harness would. Input: its launch entry. Output: instructions."""
    transport = StdioTransport(command=command, args=args, cwd=str(cwd), keep_alive=False)

    async def read():
        async with Client(transport) as client:
            return client.instructions or ""
    return asyncio.run(read())


def _assert_demo_format(instructions: str) -> None:
    assert DEMO_INSTRUCTIONS in instructions
    for term in ("cleo-demo", "self-contained HTML", "no network", "256 KB"):
        assert term in DEMO_INSTRUCTIONS


def test_claude_code_launch_configuration_serves_the_demo_format(tmp_path, monkeypatch):
    captured = []

    class FakeClient:
        def __init__(self, *, options):
            captured.append(options)

        async def connect(self):
            pass

        async def disconnect(self):
            pass

        async def get_mcp_status(self):
            return {"mcpServers": [{"name": "cleo_memory", "status": "connected"}]}

    monkeypatch.setattr("cleo.integrations.harnesses.claude.ClaudeSDKClient", FakeClient)
    provider = ClaudeProvider(memory_mcp=MemoryMcp(tmp_path / "memory"))

    async def start():
        session = await provider.resume_session("native", str(tmp_path))
        await provider.close(session.id)

    asyncio.run(start())
    server = captured[0].mcp_servers["cleo_memory"]
    _assert_demo_format(_served_instructions(server["command"], server["args"], tmp_path))


def test_codex_launch_configuration_serves_the_demo_format(tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.config.settings.APP_HOME", tmp_path)
    provider = CodexProvider(None, memory_mcp=MemoryMcp(tmp_path / "memory"))
    config = provider._client_with_approvals(CodexApprovalBroker("codex"))._client._sync.config
    server = tomllib.loads("\n".join(config.config_overrides))["mcp_servers"]["cleo_memory"]
    assert server["command"] == sys.executable
    _assert_demo_format(_served_instructions(server["command"], server["args"], tmp_path))
