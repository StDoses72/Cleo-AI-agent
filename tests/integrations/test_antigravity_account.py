"""Google subscription discovery, model selection and usage without a live account."""

import asyncio
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from cleo.config.settings import AgentProfile, ProductivitySettings
from cleo.desktop.task_harnesses import task_providers
from cleo.integrations import subscriptions
from cleo.integrations.harnesses.acp import AcpProvider, _AcpClientHost
from cleo.integrations.harnesses.antigravity_usage import read_usage, usage_windows
from cleo.integrations.harnesses.factory import create_provider
from cleo.runtime.usage import RateLimitWindowUsage


@pytest.fixture
def account(monkeypatch):
    monkeypatch.setattr(subscriptions, "executable", lambda profile: "/bin/agy")
    return AgentProfile(provider="antigravity", backend="antigravity", model="gemini-b")


def _catalog(model="gemini-a"):
    return [{"id": "model", "currentValue": model, "category": "model",
             "options": [{"value": "gemini-a"}, {"value": "gemini-b"}]}]


def _connection(monkeypatch, tmp_path, *, meta=None):
    created = SimpleNamespace(session_id="session", config_options=_catalog(), field_meta=meta)
    connection = AsyncMock()
    manager = AsyncMock()
    connection.new_session.return_value = created
    connection.set_config_option.return_value = SimpleNamespace(config_options=_catalog("gemini-b"))
    host = _AcpClientHost("antigravity", str(tmp_path), False)
    monkeypatch.setattr(AcpProvider, "_connect", AsyncMock(
        return_value=(connection, manager, host, None),
    ))
    return connection, manager


@pytest.mark.parametrize("plan", ["Google AI Pro", None])
def test_account_probe_reads_live_catalog_and_only_the_optional_plan(
    account, tmp_path, monkeypatch, plan,
):
    meta = {"antigravity": {"tier": {"name": plan, "id": "private"}, "email": "private"}}
    connection, manager = _connection(monkeypatch, tmp_path, meta=meta if plan else None)
    result = asyncio.run(subscriptions.inspect_connection(account))
    assert result == {"status": "connected", "models": ["gemini-a", "gemini-b"],
                      **({"plan": plan} if plan else {})}
    assert connection.new_session.await_args.kwargs["mcp_servers"] == []
    connection.set_config_option.assert_not_awaited()
    connection.prompt.assert_not_awaited()
    manager.__aexit__.assert_awaited_once()


def test_initialization_is_not_proof_of_sign_in(account, tmp_path, monkeypatch):
    connection, manager = _connection(monkeypatch, tmp_path)
    connection.new_session.side_effect = ValueError("Sign in first")
    with pytest.raises(ValueError, match="Sign in"):
        asyncio.run(subscriptions.inspect_connection(account))
    manager.__aexit__.assert_awaited_once()


def test_account_model_uses_acp_and_never_inherits_api_billing(account, tmp_path, monkeypatch):
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL"):
        monkeypatch.setenv(name, "private")
    monkeypatch.setattr(subscriptions, "_runtime_path", lambda: str(tmp_path))
    provider = subscriptions.create_runtime(account)
    assert provider._spec.args == ("acp",)
    assert provider._spec.replace_env
    preset = task_providers(ProductivitySettings())["antigravity"]
    task = create_provider("antigravity", preset)
    for runtime in (provider, task):
        env = runtime._environment()
        assert not {"GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL"} & env.keys()
        assert env["PATH"] == str(tmp_path)
    assert os.environ["GEMINI_API_KEY"] == "private"
    connection, manager = _connection(monkeypatch, tmp_path)

    async def choose():
        session = await provider.create_session(str(tmp_path), account.model)
        assert provider.session_options(session.id).model == account.model
        await provider.close(session.id)

    asyncio.run(choose())
    connection.set_config_option.assert_awaited_once_with("model", "session", "gemini-b")
    manager.__aexit__.assert_awaited_once()


def test_plan_usage_only_reports_known_buckets_and_keeps_pools_separate():
    data = {"groups": [
        {"name": "Gemini Models", "buckets": [
            {"window": "weekly", "remaining_fraction": .79, "reset_time": "2026-01-01T00:00:00Z"},
            {"window": "5h", "remaining_fraction": 0},
            {"window": "future", "remaining_fraction": .5},
            {"window": "weekly", "remaining_fraction": False},
            {"window": "5h", "remaining_fraction": -1},
        ]},
        {"name": "Other", "buckets": [{"window": "weekly", "remaining_fraction": 1}]},
    ]}
    assert usage_windows({"command": {"name": "usage", "data": data}}) == (
        RateLimitWindowUsage(21, 10080, 1767225600, "Gemini Models"),
        RateLimitWindowUsage(100, 300, None, "Gemini Models"),
        RateLimitWindowUsage(0, 10080, None, "Other"),
    )
    assert usage_windows({}) == ()


def test_missing_client_has_no_usage(tmp_path):
    assert asyncio.run(read_usage("agy", {"PATH": str(tmp_path)})) == ()
