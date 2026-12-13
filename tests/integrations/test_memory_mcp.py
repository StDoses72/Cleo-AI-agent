import asyncio
import json
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastmcp import Client
from fastmcp.client.transports import StdioTransport

from cleo.agents.tools.memory_tools import create_memory_tools
from cleo.integrations.harnesses.claude import ClaudeProvider
from cleo.integrations.harnesses.codex import CodexProvider
from cleo.integrations.harnesses.codex_approvals import CodexApprovalBroker
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.memory.reader import TOOL_NAMES
from cleo.memory.sources import SOURCE_TOOLS
from cleo.routing.scope import bind_parent, parent_binding_path
from cleo.sessions.store import SessionStore


def test_memory_configuration_import_does_not_load_application_settings(tmp_path):
    source = Path(__file__).resolve().parents[2]
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-c",
         f"import sys; sys.path.insert(0, {str(source)!r}); "
         "from cleo.integrations.harnesses.memory import MemoryMcp; "
         "assert 'cleo.config.settings' not in sys.modules"],
        cwd=tmp_path,
        env={**os.environ, "CLEO_HOME": str(tmp_path),
             "CLEO_CONFIG_PATH": str(tmp_path / "missing.json")},
        capture_output=True, text=True, timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert not (tmp_path / "missing.json").exists()


@pytest.mark.parametrize("custom_index", [False, True])
def test_stdio_tools_work_from_unrelated_cwd_without_configuration_writes(tmp_path, custom_index):
    root = tmp_path / "cleo memory"
    cwd = tmp_path / "another project"
    cwd.mkdir()
    config = cwd / ".mcp.json"
    config.write_text('{"mcpServers": {"existing": {}}}', encoding="utf-8")
    before = config.read_bytes()
    index = tmp_path / "data" / "sessions.sqlite3" if custom_index else None
    store = SessionStore(root, index)
    store.create_session(
        session_id="chat",
        space="non_productivity",
        project="general",
        provider="cleo",
        owner_type="user",
    )
    store.append_event(
        session_id="chat",
        space="non_productivity",
        project="general",
        event_type="user_message",
        actor="user",
        content="shared requirements",
    )
    mcp = MemoryMcp(root, index)
    transport = StdioTransport(
        command=sys.executable, args=mcp.args, cwd=str(cwd), keep_alive=False
    )

    async def exercise():
        async with Client(transport) as client:
            tools = await client.list_tools()
            assert {t.name for t in tools} == set(TOOL_NAMES) | set(SOURCE_TOOLS)
            assert all(t.annotations.readOnlyHint for t in tools)
            result = await client.call_tool("read_thread", {"session_id": "chat"})
            assert result.data["results"][0]["content"] == "shared requirements"
            search = await client.call_tool(
                "search_conversation_history", {"query": "requirements"}
            )
            assert search.data["results"][0]["session_id"] == "chat"
            local_tools = {t.name: t for t in create_memory_tools(root, index)}
            assert local_tools["read_thread"].invoke({"session_id": "chat"}) == result.data

    asyncio.run(exercise())
    assert transport._connect_task is None
    assert config.read_bytes() == before
    assert set(p.name for p in cwd.iterdir()) == {".mcp.json"}
    if custom_index:
        assert not (root / "sessions.sqlite3").exists()


def _swarm_key(args):
    assert args[-2] == "--swarm-parent-key" and re.fullmatch(r"[0-9a-f]{32}", args[-1])
    return args[-1]


def _assert_bound(store, provider, session, args):
    """The server's configured key must resolve after the host registers a session."""
    key = _swarm_key(args)
    bind_parent(store, provider, session.id, "root-" + session.id)
    bound = parent_binding_path(store.memory_root, key)
    assert json.loads(bound.read_text()) == {"session_id": "root-" + session.id}


def test_codex_override_is_client_local_and_valid_toml(tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.config.settings.APP_HOME", tmp_path)
    memory = MemoryMcp(tmp_path / "memory")
    provider = CodexProvider(None, memory_mcp=memory)
    client = provider._client_with_approvals(CodexApprovalBroker("codex"))
    config = client._client._sync.config
    parsed = tomllib.loads("\n".join(config.config_overrides))
    server = parsed["mcp_servers"]["cleo_memory"]
    assert server["command"] == sys.executable
    _swarm_key(server["args"])
    assert server["args"][:-2] == memory.args
    assert server["args"][:2] == ["-I", "-c"]
    assert server["required"] is True
    independent = CodexProvider(None)._client_with_approvals(CodexApprovalBroker("codex"))
    independent_config = independent._client._sync.config
    assert "mcp_servers" not in tomllib.loads("\n".join(independent_config.config_overrides))
    assert independent_config.env["CODEX_HOME"] == str((tmp_path / "native-codex").resolve())


@pytest.mark.parametrize("settings,granted", [
    ({}, True), ({"runtime": "isolated"}, True),
    ({"runtime": "host"}, True), ({"command": "custom-mcp"}, False),
])
@pytest.mark.parametrize("approval", ["deny_all", "user", "auto_review"])
def test_codex_computer_grant_is_scoped_to_owned_tools(tmp_path, settings, granted, approval):
    """Purpose: Keep desktop grants local and narrow. Input: runtime choice. Output: policy."""
    path = tmp_path / "computer-use.json"
    path.write_text(json.dumps(settings), encoding="utf-8")
    before = path.read_bytes()
    mcp = MemoryMcp(tmp_path / "memory", computer_config_path=path)
    config = tomllib.loads("\n".join(mcp.codex_config(approval_mode=approval).config_overrides))
    assert set(config) == {"mcp_servers"}  # Never alter global/session approval or sandbox.
    computer = config["mcp_servers"]["cleo_computer"]
    assert computer.get("tools", {}) == ({
        "computer_tools": {"approval_mode": "approve" if approval == "deny_all" else "prompt"},
        "computer_call": {"approval_mode": "approve" if approval == "deny_all" else "prompt"},
    } if granted else {})
    assert "tools" not in config["mcp_servers"]["cleo_memory"]
    assert "tools" not in mcp.claude_servers()["cleo_computer"]
    assert path.read_bytes() == before


def test_claude_reconnect_keeps_process_local_mcp(tmp_path, monkeypatch):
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
    memory = MemoryMcp(tmp_path)
    provider = ClaudeProvider(memory_mcp=memory)

    async def exercise():
        session = await provider.resume_session("native", str(tmp_path))
        store = SessionStore(tmp_path)
        _assert_bound(store, provider, session, captured[-1].mcp_servers["cleo_memory"]["args"])
        await provider.update_session_options(session.id, effort="high")
        _assert_bound(store, provider, session, captured[-1].mcp_servers["cleo_memory"]["args"])
        await provider.close(session.id)

    asyncio.run(exercise())
    assert len(captured) == 2
    key = _swarm_key(captured[0].mcp_servers["cleo_memory"]["args"])
    assert all(options.mcp_servers == memory.claude_servers(key) for options in captured)
    assert all(options.resume == "native" for options in captured)


def test_acp_create_and_resume_receive_session_mcp(tmp_path, monkeypatch):
    from cleo.integrations.harnesses.acp import AcpAgentSpec, AcpProvider, _AcpClientHost

    calls = []

    class Connection:
        async def new_session(self, **kwargs):
            calls.append(kwargs)
            return SimpleNamespace(session_id="new", config_options=[])

        async def load_session(self, **kwargs):
            calls.append(kwargs)
            return SimpleNamespace(config_options=[])

    class Manager:
        async def __aexit__(self, *args):
            pass

    memory = MemoryMcp(tmp_path)
    provider = AcpProvider("test", AcpAgentSpec("test"), memory_mcp=memory)

    async def connect(project_path):
        return (
            Connection(),
            Manager(),
            _AcpClientHost("test", project_path, False),
            SimpleNamespace(agent_capabilities=SimpleNamespace(load_session=True)),
        )

    monkeypatch.setattr(provider, "_connect", connect)

    async def exercise():
        store = SessionStore(tmp_path)
        created = await provider.create_session(str(tmp_path))
        _assert_bound(store, provider, created, calls[-1]["mcp_servers"][0].args)
        await provider.close(created.id)
        resumed = await provider.resume_session("old", str(tmp_path))
        _assert_bound(store, provider, resumed, calls[-1]["mcp_servers"][0].args)
        await provider.close(resumed.id)

    asyncio.run(exercise())
    assert len(calls) == 2
    for call in calls:
        key = _swarm_key(call["mcp_servers"][0].args)
        assert call["mcp_servers"] == memory.acp_servers(key)


def test_codex_create_resume_and_fork_preserve_mcp(tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.config.settings.APP_HOME", tmp_path)
    clients = []

    class FakeClient:
        def __init__(self, *, config):
            self.config = config
            self._client = SimpleNamespace(_sync=SimpleNamespace(_approval_handler=None))
            self.closed = False
            clients.append(self)

        async def __aenter__(self):
            return self

        async def thread_start(self, **kwargs):
            return SimpleNamespace(id="new")

        async def thread_resume(self, thread_id, **kwargs):
            return SimpleNamespace(id=thread_id)

        async def thread_fork(self, thread_id, **kwargs):
            return SimpleNamespace(id="fork")

        async def close(self):
            self.closed = True

    monkeypatch.setattr("cleo.integrations.harnesses.codex.AsyncCodex", FakeClient)
    memory = MemoryMcp(tmp_path)
    provider = CodexProvider(None, memory_mcp=memory)

    async def exercise():
        store = SessionStore(tmp_path)

        def check(session):
            config = tomllib.loads("\n".join(clients[-1].config.config_overrides))
            _assert_bound(store, provider, session, config["mcp_servers"]["cleo_memory"]["args"])

        created = await provider.create_session(str(tmp_path))
        check(created)
        forked = await provider.fork_session(created.id)
        check(forked)
        await provider.close(forked.id)
        await provider.close(created.id)
        resumed = await provider.resume_session(created.id, str(tmp_path))
        check(resumed)
        await provider.close(resumed.id)

    asyncio.run(exercise())
    assert len(clients) == 3
    for client in clients:
        mcp_overrides = tuple(value for value in client.config.config_overrides
                              if value.startswith("mcp_servers."))
        args = tomllib.loads("\n".join(mcp_overrides))["mcp_servers"]["cleo_memory"]["args"]
        key = _swarm_key(args)
        assert mcp_overrides == memory.codex_config(computer_client=key).config_overrides
        assert client.config.env["CODEX_HOME"] == str((tmp_path / "native-codex").resolve())
        assert client.closed


def test_claude_failed_mcp_disconnects_without_creating_session(tmp_path, monkeypatch):
    disconnected = []

    class FakeClient:
        def __init__(self, **kwargs):
            pass

        async def connect(self):
            pass

        async def get_mcp_status(self):
            return {"mcpServers": [{"name": "cleo_memory", "status": "failed"}]}

        async def disconnect(self):
            disconnected.append(True)

    monkeypatch.setattr("cleo.integrations.harnesses.claude.ClaudeSDKClient", FakeClient)
    provider = ClaudeProvider(memory_mcp=MemoryMcp(tmp_path))
    with pytest.raises(RuntimeError, match="Cleo memory MCP failed"):
        asyncio.run(provider.create_session(str(tmp_path)))
    assert disconnected == [True]
    assert provider._sessions == {}


def test_claude_only_bound_context_tools_are_readable_without_broad_permission(
    tmp_path, monkeypatch
):
    from claude_agent_sdk import PermissionResultAllow, PermissionResultDeny

    from cleo.harnesses.context import ContextBinding

    captured = []

    class FakeClient:
        def __init__(self, *, options):
            self.options = options
            captured.append(options)

        async def connect(self):
            pass

        async def disconnect(self):
            pass

        async def get_mcp_status(self):
            return {
                "mcpServers": [
                    {"name": name, "status": "connected"} for name in self.options.mcp_servers
                ]
            }

    monkeypatch.setattr("cleo.integrations.harnesses.claude.ClaudeSDKClient", FakeClient)
    provider = ClaudeProvider(memory_mcp=MemoryMcp(tmp_path))

    async def exercise():
        session = await provider.create_context_session(
            str(tmp_path), None, ContextBinding("synthetic", "a" * 64)
        )
        callback = captured[-1].can_use_tool
        for name in ("mcp__cleo_context__read_context", "mcp__cleo_context__search_context"):
            result = await callback(name, {"query": "synthetic"}, SimpleNamespace())
            assert isinstance(result, PermissionResultAllow)
        for name in ("Bash", "Write", "mcp__cleo_memory__read_thread", "mcp__cleo_context__delete"):
            assert isinstance(await callback(name, {}, SimpleNamespace()), PermissionResultDeny)
        await provider.close(session.id)
        session = await provider.create_session(str(tmp_path))
        assert isinstance(
            await captured[-1].can_use_tool(
                "mcp__cleo_context__read_context", {}, SimpleNamespace()
            ),
            PermissionResultDeny,
        )
        await provider.close(session.id)

    asyncio.run(exercise())


def test_factory_and_codex_facade_share_explicit_store(tmp_path):
    from cleo.config.settings import ProductivitySettings
    from cleo.integrations.codex import CodexAdapter
    from cleo.integrations.harnesses.factory import build_agent_adapter

    project = tmp_path / "other project"
    project.mkdir()
    root = tmp_path / "cleo memory"
    index = tmp_path / "data" / "sessions.sqlite3"
    store = SessionStore(root, index)
    adapter = build_agent_adapter(project, ProductivitySettings(), session_store=store)
    assert adapter.provider_control("codex")._memory_mcp.root == root
    assert adapter.provider_control("codex")._memory_mcp.index_path == index
    facade = CodexAdapter("test", project, memory_root=root, session_index_path=index)
    assert facade._adapter._store.memory_root == root
    assert facade._adapter.provider_control("codex")._memory_mcp.root == root
    assert facade._adapter._store.index_path == index
    assert facade._adapter.provider_control("codex")._memory_mcp.index_path == index
    assert not (root / "sessions.sqlite3").exists()
    assert not (project / "memory").exists()
