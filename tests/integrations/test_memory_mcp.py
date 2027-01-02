import asyncio
import json
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastmcp import Client
from fastmcp.client.transports import StdioTransport

from cleo.integrations.harnesses.claude import ClaudeProvider
from cleo.integrations.harnesses.codex import CodexProvider
from cleo.integrations.harnesses.codex_approvals import CodexApprovalBroker
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.memory.sources import SOURCE_TOOLS
from cleo.routing.scope import bind_parent, current_swarm_role, parent_binding_path, swarm_role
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
def test_read_only_stdio_from_unrelated_cwd(tmp_path, custom_index, monkeypatch):
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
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
    native = tmp_path / "codex/sessions/outside.jsonl"
    native.parent.mkdir(parents=True)
    native.write_text(json.dumps({"type": "response_item", "payload": {
        "type": "message", "role": "user", "content": "native requirements",
    }}) + "\n", encoding="utf-8")
    mcp = MemoryMcp(root, index)
    transport = StdioTransport(
        command=sys.executable, args=mcp.args, cwd=str(cwd), keep_alive=False,
        env={"CODEX_HOME": str(tmp_path / "wrong-home")}
    )

    async def exercise():
        async with Client(transport) as client:
            tools = await client.list_tools()
            assert {t.name for t in tools} == set(SOURCE_TOOLS)
            assert all(t.annotations.readOnlyHint for t in tools)
            search = await client.call_tool(
                "memory_search_history", {"query": "requirements", "source_id": "codex"}
            )
            assert [m["excerpt"] for m in search.data["matches"]] == ["native requirements"]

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
    assert set(parsed["mcp_servers"]) == {"cleo"}
    server = parsed["mcp_servers"]["cleo"]
    assert server["command"] == sys.executable
    _swarm_key(server["args"])
    assert server["args"][:-2] == memory.args
    assert server["args"][:3] == ["-I", "-B", "-c"]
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
        "list_tools": {"approval_mode": "approve" if approval == "deny_all" else "prompt"},
        "call": {"approval_mode": "approve" if approval == "deny_all" else "prompt"},
    } if granted else {})
    assert "tools" not in config["mcp_servers"]["cleo"]
    assert "tools" not in mcp.claude_servers()["cleo_computer"]
    assert path.read_bytes() == before


def test_handoff_and_parent_share_one_stdio_launch(tmp_path):
    from cleo.harnesses.context import ContextBinding

    memory = MemoryMcp(tmp_path).for_context(ContextBinding("session", "a" * 64))
    key = "b" * 32
    claude = memory.claude_servers(key)
    acp = memory.acp_servers(key)
    overrides = memory.codex_config(computer_client=key).config_overrides
    codex = tomllib.loads("\n".join(overrides))["mcp_servers"]
    assert set(claude) == set(codex) == {"cleo"}
    assert [s.name for s in acp] == ["cleo"]
    args = claude["cleo"]["args"]
    assert args == acp[0].args == codex["cleo"]["args"]
    assert args[-6:] == ["--context-session", "session", "--context-snapshot", "a" * 64,
                         "--swarm-parent-key", key]
    assert "tools" not in codex["cleo"]


def test_concurrent_roles_share_a_provider_without_sharing_swarm_tools(tmp_path):
    memory = MemoryMcp(tmp_path)
    key = "a" * 32

    async def launch(role, enabled):
        with swarm_role(role):
            await asyncio.sleep(0)
            expected = {"cleo": memory.args}
            if role == "planner":
                expected["cleo"].append("--planner")
            if enabled:
                expected["cleo"].extend(["--swarm-parent-key", key])
            assert {n: c["args"] for n, c in memory.claude_servers(key).items()} == expected
            assert {s.name: s.args for s in memory.acp_servers(key)} == expected
            overrides = memory.codex_config(computer_client=key).config_overrides
            codex = tomllib.loads("\n".join(overrides))["mcp_servers"]
            assert {n: c["args"] for n, c in codex.items()} == expected

    async def exercise():
        await asyncio.gather(launch("root", True), launch("planner", True), launch("worker", False),
                             launch("verifier", False), launch("workflow", False))
        assert current_swarm_role.get() == "root"
        with pytest.raises(ValueError), swarm_role("unknown"):
            pytest.fail("Unknown roles cannot launch")

    asyncio.run(exercise())


@pytest.mark.parametrize("role", ["root", "planner", "worker", "verifier", "workflow"])
def test_claude_reconnect_keeps_process_local_mcp(tmp_path, monkeypatch, role):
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
    memory = MemoryMcp(tmp_path)
    provider = ClaudeProvider(memory_mcp=memory)

    async def exercise():
        with swarm_role(role):
            session = await provider.resume_session("native", str(tmp_path))
        store = SessionStore(tmp_path)
        key = provider.delegation_parent_key(session.id)
        await provider.update_session_options(session.id, effort="high")
        assert provider.delegation_parent_key(session.id) == key
        if role in {"root", "planner"}:
            _assert_bound(store, provider, session, captured[-1].mcp_servers["cleo"]["args"])
        else:
            assert key is None
        with swarm_role(role):
            assert all(options.mcp_servers == memory.claude_servers(key) for options in captured)
        await provider.close(session.id)

    asyncio.run(exercise())
    assert len(captured) == 2
    assert all(options.resume == "native" for options in captured)
    for options in captured:
        guidance = options.system_prompt["append"]
        assert ("swarm_start" in guidance) == (role in {"root", "planner"})
        assert ("AskUserQuestion" in guidance) == (role == "root")
        assert "cleo_computer" not in guidance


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


@pytest.fixture
def codex_clients(tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.config.settings.APP_HOME", tmp_path)
    clients = []

    class FakeClient:
        def __init__(self, *, config):
            self.config = config
            self._client = SimpleNamespace(
                _sync=SimpleNamespace(_approval_handler=None),
                request=AsyncMock(return_value=SimpleNamespace(requirements=None)),
            )
            self.closed = False
            self.instructions = []
            clients.append(self)

        async def __aenter__(self):
            return self

        async def thread_start(self, **kwargs):
            self.instructions.append(kwargs["developer_instructions"])
            return SimpleNamespace(id=f"new-{len(clients)}")

        async def thread_resume(self, thread_id, **kwargs):
            self.instructions.append(kwargs["developer_instructions"])
            return SimpleNamespace(id=thread_id)

        async def thread_fork(self, thread_id, **kwargs):
            self.instructions.append(kwargs["developer_instructions"])
            return SimpleNamespace(id="fork")

        async def close(self):
            self.closed = True

    monkeypatch.setattr("cleo.integrations.harnesses.codex.AsyncCodex", FakeClient)
    return clients


def test_codex_create_resume_and_fork_preserve_mcp(tmp_path, codex_clients):
    clients = codex_clients
    memory = MemoryMcp(tmp_path)
    provider = CodexProvider(None, memory_mcp=memory)

    async def exercise():
        store = SessionStore(tmp_path)

        def check(session):
            config = tomllib.loads("\n".join(clients[-1].config.config_overrides))
            assert config["features"]["default_mode_request_user_input"] is True
            _assert_bound(store, provider, session, config["mcp_servers"]["cleo"]["args"])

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
        args = tomllib.loads("\n".join(mcp_overrides))["mcp_servers"]["cleo"]["args"]
        key = _swarm_key(args)
        assert mcp_overrides == memory.codex_config(computer_client=key).config_overrides
        assert client.config.env["CODEX_HOME"] == str((tmp_path / "native-codex").resolve())
        assert client.closed


def test_prewarmed_root_and_resumed_worker_never_share_codex_tools(tmp_path, codex_clients):
    from cleo.harnesses import AgentAdapter

    memory = MemoryMcp(tmp_path / "memory")
    provider = CodexProvider(None, memory_mcp=memory)
    adapter = AgentAdapter(tmp_path)
    adapter.register(provider)

    async def exercise():
        await adapter.prepare_session("codex")
        with swarm_role("worker"):
            child = await adapter.create_session("codex")
        root = await adapter.create_session("codex")
        assert len(codex_clients) == 2
        assert provider.delegation_parent_key(root.native_session_id)
        assert not provider.delegation_parent_key(child.native_session_id)
        await adapter.close(root.id)
        await adapter.close(child.id)
        resumed = await adapter.resume_session("codex", child.native_session_id)
        forked = await adapter.fork_session(resumed.id)
        for session in (resumed, forked):
            assert adapter._store.load_manifest(session.id)["swarm_role"] == "worker"
            assert provider.delegation_parent_key(session.native_session_id) is None
            await adapter.close(session.id)

    asyncio.run(exercise())
    assert len(codex_clients) == 4
    for index, client in enumerate(codex_clients):
        config = tomllib.loads("\n".join(client.config.config_overrides))
        assert set(config["mcp_servers"]) == {"cleo"}
        assert ("--swarm-parent-key" in config["mcp_servers"]["cleo"]["args"]) is (index == 0)
        enabled = config.get("features", {}).get("default_mode_request_user_input", False)
        assert enabled is (index == 0)
        guidance, = client.instructions
        assert ("swarm_start" in guidance) is (index == 0)
        assert ("request_user_input" in guidance) is (index == 0)
        assert "cleo_computer" not in guidance
        assert client.closed


@pytest.mark.parametrize("role", ["planner", "worker"])
def test_codex_reconnect_and_rollback_preserve_the_host_scope(tmp_path, codex_clients, role):
    memory = MemoryMcp(tmp_path, computer_config_path=tmp_path / "computer.json")
    provider = CodexProvider(None, memory_mcp=memory)

    async def exercise():
        with swarm_role(role):
            session = await provider.create_session(str(tmp_path))
        key = provider.delegation_parent_key(session.id)
        assert bool(key) == (role == "planner")
        # A rejected native reconnect must restore the same task's MCP scope.
        original = provider._open_thread
        provider._open_thread = AsyncMock(side_effect=[
            RuntimeError("rejected"), SimpleNamespace(id=session.id),
        ])
        with pytest.raises(RuntimeError, match="rejected"):
            await provider.update_session_options(session.id, approval_mode="auto_review")
        provider._open_thread = original
        await provider.update_session_options(session.id, approval_mode="auto_review")
        assert provider.delegation_parent_key(session.id) == key
        await provider.close(session.id)

    asyncio.run(exercise())
    assert len(codex_clients) == 4
    guidance, = codex_clients[-1].instructions
    assert ("swarm_start" in guidance) == (role == "planner")
    assert "request_user_input" not in guidance
    for client in codex_clients:
        config = tomllib.loads("\n".join(client.config.config_overrides))
        args = config["mcp_servers"]["cleo"]["args"]
        assert client._cleo_computer_client == codex_clients[0]._cleo_computer_client
        if role == "planner":
            assert "--planner" in args
            assert _swarm_key(args) == client._cleo_computer_client
        else:
            assert args == memory.args
        assert client.closed


@pytest.mark.parametrize("broken", [False, True])
def test_codex_browser_and_handoff_guidance_follow_the_bound_services(
    tmp_path, codex_clients, broken,
):
    from cleo.harnesses.context import ContextBinding

    path = tmp_path / "computer.json"
    if broken:
        path.write_text("{", encoding="utf-8")
    memory = MemoryMcp(tmp_path / "memory", computer_config_path=path)
    provider = CodexProvider(None, memory_mcp=memory)

    async def exercise():
        session = await provider.create_context_session(
            str(tmp_path), None, ContextBinding("session", "a" * 64),
        )
        await provider.close(session.id)

    asyncio.run(exercise())
    client, = codex_clients
    guidance, = client.instructions
    servers = tomllib.loads("\n".join(client.config.config_overrides))["mcp_servers"]
    assert ("cleo_computer" in servers) == ("browser_tabs" in guidance) == (not broken)
    assert "handoff_read" in guidance and "memory_search_history" in guidance


def test_claude_failed_mcp_disconnects_without_creating_session(tmp_path, monkeypatch):
    disconnected = []

    class FakeClient:
        def __init__(self, **kwargs):
            pass

        async def connect(self):
            pass

        async def get_mcp_status(self):
            return {"mcpServers": [{"name": "cleo", "status": "failed"}]}

        async def disconnect(self):
            disconnected.append(True)

    monkeypatch.setattr("cleo.integrations.harnesses.claude.ClaudeSDKClient", FakeClient)
    provider = ClaudeProvider(memory_mcp=MemoryMcp(tmp_path))
    with pytest.raises(RuntimeError, match="Cleo MCP failed"):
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
        for name in ("mcp__cleo__handoff_read", "mcp__cleo__handoff_search"):
            result = await callback(name, {"query": "synthetic"}, SimpleNamespace())
            assert isinstance(result, PermissionResultAllow)
        for name in ("Bash", "Write", "mcp__cleo__memory_read_source", "mcp__cleo_handoff__read",
                     "mcp__cleo_context__read_context", "mcp__cleo__handoff_delete"):
            assert isinstance(await callback(name, {}, SimpleNamespace()), PermissionResultDeny)
        await provider.close(session.id)
        session = await provider.create_session(str(tmp_path))
        assert isinstance(
            await captured[-1].can_use_tool(
                "mcp__cleo__handoff_read", {}, SimpleNamespace()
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
