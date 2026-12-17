"""Hosted harnesses are told Cleo's guidance, the cleo-demo format among it, in their own
system prompts; agents on other harnesses still read the format from Cleo's memory server.

Issue #177 (A8) and ADR 0028.
"""

import asyncio
import re
import sys
import tomllib
from types import SimpleNamespace

from fastmcp import Client
from fastmcp.client.transports import StdioTransport

from cleo.harnesses.control import SessionOptions
from cleo.harnesses.guidance import codex_developer_instructions, host_guidance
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


def _assert_demo_format(text: str) -> None:
    for term in ("cleo-demo", "self-contained HTML", "no network", "256 KB"):
        assert term in text
    assert re.search(r"top[ -]level", text)  # a fence nested in a list never closes for Cleo


def test_the_guidance_states_the_demo_format_and_the_interface_language() -> None:
    _assert_demo_format(host_guidance("zh-CN"))
    assert "interface language is Simplified Chinese" in host_guidance("zh-CN")
    assert "interface language is English" in host_guidance("en")
    assert "{language}" not in host_guidance("en")


def test_claude_code_keeps_its_own_system_prompt_with_cleo_guidance_after_it(
        tmp_path, monkeypatch):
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
    prompt = captured[0].system_prompt
    assert prompt["type"] == "preset" and prompt["preset"] == "claude_code"
    _assert_demo_format(prompt["append"])
    # The memory server does not repeat what the system prompt already says.
    server = captured[0].mcp_servers["cleo_memory"]
    served = _served_instructions(server["command"], server["args"], tmp_path)
    assert served and DEMO_INSTRUCTIONS not in served


def test_codex_threads_start_and_resume_with_the_users_instructions_then_cleos(
        tmp_path, monkeypatch):
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    (tmp_path / "codex").mkdir()
    (tmp_path / "codex" / "config.toml").write_text(
        'developer_instructions = "Answer tersely."\n', encoding="utf-8")
    monkeypatch.setenv("OPENAI_BASE_URL", "http://localhost")  # no context-window probe
    expected = codex_developer_instructions()
    assert expected.startswith("Answer tersely.\n\n# Running inside Cleo")
    _assert_demo_format(expected)

    calls = []

    class Raw:
        async def thread_start(self, params):
            calls.append(("raw start", params))
            return SimpleNamespace(thread=SimpleNamespace(id="t1"))

        async def thread_resume(self, thread_id, params):
            calls.append(("raw resume", params))
            return SimpleNamespace(thread=SimpleNamespace(id=thread_id))

    class Fake:
        _client = Raw()

        async def _ensure_initialized(self):
            pass

        async def thread_start(self, **kwargs):
            calls.append(("start", kwargs))

        async def thread_resume(self, thread_id, **kwargs):
            calls.append(("resume", kwargs))

    provider = CodexProvider(None)

    async def open_all():
        for approval in ("deny_all", "user"):
            options = SessionOptions(model="m", approval_mode=approval, sandbox="read-only")
            await provider._open_thread(Fake(), "thread_start", str(tmp_path), options)
            await provider._open_thread(Fake(), "thread_resume", str(tmp_path), options, "t1")

    asyncio.run(open_all())
    assert [name for name, _ in calls] == ["start", "resume", "raw start", "raw resume"]
    for name, sent in calls:
        key = "developerInstructions" if name.startswith("raw") else "developer_instructions"
        assert sent[key] == expected


def test_only_harnesses_without_cleo_guidance_read_the_demo_format_from_the_server(
        tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.config.settings.APP_HOME", tmp_path)
    memory = MemoryMcp(tmp_path / "memory")
    provider = CodexProvider(None, memory_mcp=memory)
    config = provider._client_with_approvals(CodexApprovalBroker("codex"))._client._sync.config
    codex = tomllib.loads("\n".join(config.config_overrides))["mcp_servers"]["cleo_memory"]
    assert codex["command"] == sys.executable
    assert DEMO_INSTRUCTIONS not in _served_instructions(codex["command"], codex["args"],
                                                         tmp_path)
    acp = memory.acp_servers()[0]
    _assert_demo_format(_served_instructions(acp.command, acp.args, tmp_path))
    assert DEMO_INSTRUCTIONS in _served_instructions(acp.command, acp.args, tmp_path)
