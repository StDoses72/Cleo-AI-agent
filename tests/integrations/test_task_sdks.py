"""No accounts or vendor networks. Exercise the production factory and approval lifecycle."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from cleo.config.settings import ProductivitySettings
from cleo.desktop.task_harnesses import register_task_provider, task_providers
from cleo.harnesses.capabilities import Capability
from cleo.integrations.harnesses.factory import create_provider
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.routing.permissions import worker_permissions


def provider(key):
    return create_provider(key, task_providers(ProductivitySettings())[key])


@pytest.mark.parametrize("key", ["glm", "copilot-sdk"])
def test_non_persisted_sdk_presets(tmp_path, key):
    settings = task_providers(ProductivitySettings())[key]
    config = tmp_path / "harnesses.json"
    config.write_text("{}")
    register_task_provider(config, key, settings)
    assert config.read_text() == "{}"
    assert Capability.USER_APPROVALS in provider(key).capabilities


def test_workers_cannot_gain_unavailable_permissions():
    providers = task_providers(ProductivitySettings())
    for name in ("glm", "minimax", "qwen", "copilot-sdk"):
        with pytest.raises(ValueError, match="read-only"):
            worker_permissions(providers, {
                "provider": "codex", "runtime_options": {"sandbox": "read-only"}
            }, name)
    assert worker_permissions(providers, {
        "provider": "qwen", "runtime_options": {"approval_mode": "user"},
    }, "minimax") == {"approval_mode": "user"}


@pytest.mark.parametrize(("key", "command", "args", "mode"), [
    ("qwen", "qwen", ["--acp"], "mode"),
    ("minimax", "mcode", ["acp", "--no-ptc"], "permissionMode"),
])
def test_coding_clients_use_acp_with_both_servers_on_create_and_load(
    tmp_path, monkeypatch, key, command, args, mode,
):
    from cleo.integrations.harnesses.acp import AcpProvider, _AcpClientHost

    settings = task_providers(ProductivitySettings())[key]
    config = tmp_path / "harnesses.json"
    config.write_text("{}")
    register_task_provider(config, key, settings)
    saved = ProductivitySettings.model_validate_json(config.read_text()).provider(key)
    assert saved == settings
    assert saved.type == "acp"
    assert (saved.options.command, saved.options.args) == (command, args)
    mcp = MemoryMcp(tmp_path / "memory", computer_config_path=tmp_path / "computer-use.json")
    agent = create_provider(key, saved, memory_mcp=mcp)
    assert isinstance(agent, AcpProvider)
    model = "$runtime|openai|test(openai)" if key == "qwen" else "local/test"
    option = {"id": "model", "category": "model", "currentValue": model,
              "options": [{"value": model, "name": "Test"}]}
    sessions = []
    ready = {"mcp": {"discoveryState": "completed", "servers": [
        {"name": k, "mcpStatus": "connected"} for k in ("cleo", "cleo_computer")
    ]}}

    async def connect(cwd):
        raw = AsyncMock(side_effect=[{"mcp": {"discoveryState": "in_progress"}}, ready])
        opened = SimpleNamespace(
            session_id="original", config_options=[{"id": mode, "currentValue": "auto"}, option],
        )
        conn = SimpleNamespace(
            new_session=AsyncMock(return_value=opened), load_session=AsyncMock(return_value=opened),
            _conn=SimpleNamespace(send_request=raw),
            set_config_option=AsyncMock(return_value=SimpleNamespace(config_options=[
                {"id": mode, "currentValue": "default"}, option,
            ])),
        )
        sessions.append(conn)
        caps = SimpleNamespace(load_session=True)
        host = _AcpClientHost(key, cwd, False)
        return conn, AsyncMock(), host, SimpleNamespace(agent_capabilities=caps)

    monkeypatch.setattr(agent, "_connect", connect)

    async def run():
        keys = []
        for resume in (False, True):
            if resume:
                s = await agent.resume_session("original", str(tmp_path))
            else:
                s = await agent.create_session(str(tmp_path), "test" if key == "qwen" else model)
            conn = sessions[-1]
            call = conn.load_session if resume else conn.new_session
            servers = call.await_args.kwargs["mcp_servers"]
            assert [server.name for server in servers] == ["cleo", "cleo_computer"]
            assert all(server.args[:3] == ["-I", "-B", "-c"] for server in servers)
            args = servers[1].args
            client = args[args.index("--client-key") + 1]
            assert agent.computer_session(client) == s.id
            assert servers == mcp.acp_servers(client)
            keys.append(client)
            conn.set_config_option.assert_awaited_once_with(mode, s.id, "default")
            assert conn._conn.send_request.await_count == (2 if key == "qwen" else 0)
            await agent.enable_user_approvals(s.id)
            assert agent.session_options(s.id).approval_mode == "user"
            assert agent.session_options(s.id).model == model
            await agent.close(s.id)
        assert keys[0] != keys[1]

    asyncio.run(run())


def test_qwen_stops_when_only_an_unrelated_mcp_server_connects(tmp_path, monkeypatch):
    from cleo.integrations.harnesses.acp import AcpAgentSpec, AcpProvider, _AcpClientHost

    agent = AcpProvider(
        "custom", AcpAgentSpec(str(tmp_path / "qwen"), args=("--acp",)),
        memory_mcp=MemoryMcp(tmp_path / "memory"),
    )
    status = {"mcp": {"discoveryState": "completed", "servers": [
        {"name": "other", "mcpStatus": "connected"},
        {"name": "cleo", "mcpStatus": "disconnected"},
    ]}}
    connection = SimpleNamespace(
        new_session=AsyncMock(return_value=SimpleNamespace(session_id="s", config_options=[])),
        _conn=SimpleNamespace(send_request=AsyncMock(return_value=status)),
    )
    manager = AsyncMock()
    host = _AcpClientHost("custom", str(tmp_path), False)
    monkeypatch.setattr(
        agent, "_connect", AsyncMock(return_value=(connection, manager, host, None)),
    )
    with pytest.raises(RuntimeError, match="failed to connect"):
        asyncio.run(agent.create_session(str(tmp_path)))
    manager.__aexit__.assert_awaited_once()


def test_legacy_client_configs_keep_ids_models_and_approval_modes():
    settings = ProductivitySettings.model_validate({
        "default_provider": "local",
        "providers": {
            "local": {
                "type": "qwen_sdk", "model": "test", "options": {"approval_mode": "deny_all"},
            },
            "other": {
                "type": "minimax_sdk", "enabled": False, "options": {"approval_mode": "smart"},
            },
        },
    })
    assert settings.provider("local").model == "test"
    assert settings.provider("local").options.approval_mode == "deny_all"
    assert settings.provider("other").options.command == "mcode"
    assert not settings.provider("other").enabled


def test_glm_supplies_process_local_mcp_on_each_turn(tmp_path, monkeypatch):
    memory = MemoryMcp(tmp_path / "memory", computer_config_path=tmp_path / "computer-use.json")
    settings = task_providers(ProductivitySettings())["glm"]
    agent = create_provider("glm", settings, memory_mcp=memory)
    monkeypatch.setattr(agent, "check_connection", AsyncMock())
    keys = []

    async def call(cwd, request, session=None):
        if session is None:
            assert "servers" not in request
            return {"models": ["zai-coding-plan/test"]}
        key = agent.delegation_parent_key(session.handle)
        assert key and agent.computer_session(key) == session.handle
        assert request["servers"] == memory.claude_servers(key)
        assert set(request["servers"]) == {"cleo", "cleo_computer"}
        keys.append(key)
        session.identify("original")
        return {"text": "OK"}

    monkeypatch.setattr(agent, "_call", call)

    async def run():
        model = (await agent.list_models(str(tmp_path)))[0].id
        first = await agent.create_session(str(tmp_path), model)
        assert (await agent.prompt(first.id, "first")).status == "completed"
        await agent.close(first.id)
        resumed = await agent.resume_session("original", str(tmp_path), model)
        assert (await agent.prompt(resumed.id, "second")).status == "completed"
        await agent.close(resumed.id)
        assert len(set(keys)) == 2

    asyncio.run(run())


def test_cancel_at_approval_and_reject_different_native_id(tmp_path, monkeypatch):
    sdk = provider("copilot-sdk")
    monkeypatch.setattr(sdk, "check_connection", AsyncMock())
    pending = asyncio.Event()

    async def run(session, text):
        if text == "wrong":
            session.identify("different")
        await session.permission("write", {})
        return "done"

    async def scenario():
        sdk._run = run
        s = await sdk.resume_session("original", str(tmp_path))
        await sdk.enable_user_approvals(s.id)
        task = asyncio.create_task(sdk.prompt(s.id, "first", lambda e: pending.set()))
        await asyncio.wait_for(pending.wait(), 3)
        with pytest.raises(RuntimeError, match="running"):
            await sdk.prompt(s.id, "duplicate")
        await sdk.cancel(s.id)
        assert (await task).status == "cancelled"
        assert not sdk.sessions[s.id].approvals.pending
        turn = await sdk.prompt(s.id, "wrong")
        assert turn.status == "failed" and turn.native_session_id == "original"
        await sdk.close(s.id)

    asyncio.run(scenario())


def test_glm_never_uses_an_unrelated_provider(tmp_path, monkeypatch):
    sdk = provider("glm")

    async def available(_):
        pass

    async def call(cwd, request, session=None):
        if request["type"] == "models":
            return {"models": ["zai-coding-plan/glm-test"]}
        assert request["session"] == "original"
        session.identify("original")
        return {"text": "done"}

    monkeypatch.setattr(sdk, "check_connection", available)
    monkeypatch.setattr(sdk, "_call", call)

    async def scenario():
        models = await sdk.list_models(str(tmp_path))
        assert [m.id for m in models] == ["zai-coding-plan/glm-test"]
        for invalid in ("default", "openai/test", "zai-coding-plan/"):
            with pytest.raises(ValueError, match="GLM"):
                await sdk.create_session(str(tmp_path), invalid)
        s = await sdk.resume_session("original", str(tmp_path), models[0].id)
        turn = await sdk.prompt(s.id, "hello")
        assert turn.response == "done"
        await sdk.close(s.id)

    asyncio.run(scenario())


def test_copilot_empty_catalog_only_offers_default_after_authentication(tmp_path, monkeypatch):
    from contextlib import asynccontextmanager

    sdk = provider("copilot-sdk")
    auth = SimpleNamespace(isAuthenticated=False)
    client = SimpleNamespace(get_auth_status=AsyncMock(return_value=auth),
                             list_models=AsyncMock(return_value=[]))

    @asynccontextmanager
    async def connected():
        yield client

    monkeypatch.setattr(sdk, "_client", connected)
    monkeypatch.setattr(sdk, "check_connection", AsyncMock())

    async def scenario():
        with pytest.raises(RuntimeError):
            await sdk.list_models()
        client.list_models.assert_not_awaited()
        auth.isAuthenticated = True
        default, = await sdk.list_models()
        assert default.id == "default" and default.is_default
        assert default.availability_source == "config"
        session = await sdk.create_session(str(tmp_path), default.id)
        assert sdk.sessions[session.id].model is None
        await sdk.close(session.id)
        client.list_models.return_value = [SimpleNamespace(id="vendor-id", name="Vendor")]
        assert [m.id for m in await sdk.list_models()] == ["vendor-id"]

    asyncio.run(scenario())


def test_copilot_never_retries_or_leaks_stderr(tmp_path, monkeypatch):
    from contextlib import asynccontextmanager

    sdk = provider("copilot-sdk")
    monkeypatch.setattr(sdk, "executable", lambda: "copilot")
    calls = []

    async def create(**options):
        calls.append(options)
        raise RuntimeError("private URL or token")

    @asynccontextmanager
    async def client():
        yield SimpleNamespace(create_session=create)

    monkeypatch.setattr(sdk, "_client", client)

    async def scenario():
        s = await sdk.create_session(str(tmp_path))
        turn = await sdk.prompt(s.id, "hello")
        assert len(calls) == 1
        assert turn.status == "failed" and "private" not in turn.error
        assert "COPILOT_CLI_PATH" in turn.error
        await sdk.close(s.id)

    asyncio.run(scenario())


def test_glm_store_isolation_and_legacy_resume(tmp_path, monkeypatch):
    """Exercise the actual Node bridge with a local stand-in for OpenCode's store."""
    import shutil
    from pathlib import Path

    from cleo.config import settings
    from cleo.integrations.harnesses import glm

    if not shutil.which("node"):
        pytest.skip("GLM needs Node.js")
    sdk = tmp_path / "fake-opencode.mjs"
    sdk.write_text("""
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
export const Session = { ID: { create: () => "ses_" + randomBytes(16).toString("hex") } };
export const OpenCode = { create({database}) {
  let sent = false;
  return {
    sessions: {
      create(value) { writeFileSync(database.path, JSON.stringify(value)); return value; },
      get() { return JSON.parse(readFileSync(database.path, "utf8")); },
      context() { return sent ? [{
        id: "answer", type: "assistant", time: {completed: 1},
        content: [{type: "text", text: database.path}],
      }] : []; },
      prompt() { sent = true; }, active() { return {}; },
    },
    permission: {request: {list: () => ({data: []})}}, close() {},
  };
}};
""")
    monkeypatch.setattr(settings, "APP_HOME", tmp_path)
    monkeypatch.setattr(glm, "sdk_entry", lambda: sdk)
    model = "zai-coding-plan/test"

    async def turn(native=None):
        agent = provider("glm")
        session = await (
            agent.resume_session(native, str(tmp_path), model)
            if native else agent.create_session(str(tmp_path), model)
        )
        try:
            result = await agent.prompt(session.id, "test")
            assert result.status == "completed"
            return result.native_session_id, Path(result.response)
        finally:
            await agent.close(session.id)

    async def run():
        parent, child = await asyncio.gather(turn(), turn())
        assert parent[1] != child[1]
        assert await turn(parent[0]) == parent
        legacy = child[1].rename(child[1].with_name("glm.db"))
        assert await turn(child[0]) == (child[0], legacy)

    asyncio.run(run())
