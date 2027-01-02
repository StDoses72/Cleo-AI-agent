"""Hosted harnesses are told Cleo's guidance, the cleo-demo format among it, in their own
system prompts. MCP instructions describe only the corresponding tools.

Issue #177 (A8) and ADR 0028.
"""

import asyncio
import re
import sys
import tomllib
from types import SimpleNamespace

import pytest
from fastmcp import Client
from fastmcp.client.transports import StdioTransport

from cleo.harnesses.control import SessionOptions
from cleo.harnesses.guidance import HostContext, codex_developer_instructions, host_guidance
from cleo.integrations.harnesses.claude import ClaudeProvider
from cleo.integrations.harnesses.codex import CodexProvider
from cleo.integrations.harnesses.codex_approvals import CodexApprovalBroker
from cleo.integrations.harnesses.memory import MemoryMcp


def _served_instructions(command: str, args: list[str], cwd) -> str:
    """Purpose: Start a server as a harness would. Input: its launch entry. Output: instructions."""
    transport = StdioTransport(command=command, args=args, cwd=str(cwd), keep_alive=False)

    async def read():
        async with Client(transport) as client:
            return client.instructions or ""
    return asyncio.run(read())


def _assert_demo_format(text: str) -> None:
    for term in ("prefer a working inline demo", "skip the demo", "implement it in the project",
                 "cleo-demo", "self-contained HTML", "no network", "256 KB"):
        assert term in text
    assert re.search(r"top[ -]level", text)  # a fence nested in a list never closes for Cleo


def test_the_guidance_states_the_demo_format_and_the_interface_language() -> None:
    _assert_demo_format(host_guidance("zh-CN"))
    assert "interface language is Simplified Chinese" in host_guidance("zh-CN")
    assert "interface language is English" in host_guidance("en")
    assert "{language}" not in host_guidance("en")


@pytest.mark.parametrize("codex", [True, False])
def test_workspace_guidance_names_real_entry_points_only_when_bound(codex):
    plain = host_guidance("en", codex=codex)
    tools = HostContext(memory=True, computer=True, handoff=True)
    text = host_guidance("en", codex=codex, context=tools)
    for name in ("memory_search_history", "handoff_read", "handoff_search", "task_set_title",
                 "task_set_worktree",
                 "swarm_runtime_options", "swarm_start", "cleo_computer.list_tools",
                 "cleo_computer.call", "browser_tabs", "browser_navigate", "browser_read",
                 "browser_screenshot", "computer_mode", "user_browser"):
        assert name in text and name not in plain
    assert text.index("handoff_search") < text.index("memory_search_history")
    assert text.index("swarm_runtime_options") < text.index("swarm_start")
    assert text.index("cleo_computer.list_tools") < text.index("browser_tabs")
    assert 'cleo_computer.call(name="browser_tabs", arguments={"action":"new"})' in text
    assert ("ToolSearch" in text) is not codex
    assert "queued" in text and "outlive your reply" in text
    assert "stopped when your turn ends" not in text
    for cue in ("open a browser", "localhost", "source-only", "detached", "review comments",
                "Attached local files:", "Current user request:", "src/api.py:42"):
        assert cue in text


@pytest.mark.parametrize("role", ["planner", "worker", "verifier", "workflow"])
def test_child_guidance_keeps_the_role_and_omits_interactive_root_actions(role):
    context = HostContext(role=role, memory=True, computer=True)
    text = host_guidance("en", context=context)
    assert role in text and "memory_search_history" in text
    assert ("swarm_start" in text) == (role == "planner")
    for term in ("task_set_title", "task_set_worktree", "AskUserQuestion", "/create-workflow",
                 "browser_tabs", "cleo-demo"):
        assert term not in text
    if role == "workflow":
        assert "Do not ask questions" in text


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
            return {"mcpServers": [{"name": n, "status": "connected"}
                                   for n in captured[-1].mcp_servers]}

    monkeypatch.setattr("cleo.integrations.harnesses.claude.ClaudeSDKClient", FakeClient)
    memory = MemoryMcp(tmp_path / "memory", computer_config_path=tmp_path / "computer.json")
    provider = ClaudeProvider(memory_mcp=memory)

    async def start():
        session = await provider.resume_session("native", str(tmp_path))
        await provider.close(session.id)

    asyncio.run(start())
    prompt = captured[0].system_prompt
    assert prompt["type"] == "preset" and prompt["preset"] == "claude_code"
    _assert_demo_format(prompt["append"])
    assert "ToolSearch" in prompt["append"] and "browser_tabs" in prompt["append"]
    assert "swarm_start" in prompt["append"] and "handoff_read" not in prompt["append"]
    # The memory server does not repeat what the system prompt already says.
    server = captured[0].mcp_servers["cleo"]
    served = _served_instructions(server["command"], server["args"], tmp_path)
    assert served and "cleo-demo" not in served


def test_codex_threads_start_and_resume_with_the_users_instructions_then_cleos(
        tmp_path, monkeypatch):
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    (tmp_path / "codex").mkdir()
    (tmp_path / "codex" / "config.toml").write_text(
        'developer_instructions = "Answer tersely."\n', encoding="utf-8")
    monkeypatch.setenv("OPENAI_BASE_URL", "http://localhost")  # no context-window probe
    host = HostContext(memory=True, computer=True)
    expected = codex_developer_instructions(context=host)
    assert expected.startswith("Answer tersely.\n\n# Running inside Cleo")
    _assert_demo_format(expected)
    assert "`request_user_input`" in expected and "`AskUserQuestion`" not in expected
    assert "`AskUserQuestion`" in host_guidance("en")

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
        _cleo_host_context = host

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


def test_mcp_servers_omit_demo_format_for_all_harnesses(
        tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.config.settings.APP_HOME", tmp_path)
    memory = MemoryMcp(tmp_path / "memory")
    provider = CodexProvider(None, memory_mcp=memory)
    config = provider._client_with_approvals(CodexApprovalBroker("codex"))._client._sync.config
    codex = tomllib.loads("\n".join(config.config_overrides))["mcp_servers"]["cleo"]
    assert codex["command"] == sys.executable
    assert "cleo-demo" not in _served_instructions(codex["command"], codex["args"], tmp_path)
    acp = memory.acp_servers()[0]
    assert "cleo-demo" not in _served_instructions(acp.command, acp.args, tmp_path)
