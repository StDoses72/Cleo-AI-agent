"""Exercise direct Swarm workers against the offline adapter and real session store."""

import asyncio
import json

import pytest

from cleo.config.settings import (
    AcpHarnessSettings,
    AntigravityHarnessSettings,
    ClaudeHarnessSettings,
)
from cleo.harnesses.approvals import PermissionBroker
from cleo.harnesses.capabilities import Capability
from cleo.harnesses.provider import ProviderTurn
from cleo.routing.approvals import resolve_worker_approval, watch_worker_approvals
from cleo.workflows.receipts import current_receipt, read_only_submissions


def _record(service, task_id):
    return json.loads((service.state_path / "tasks" / f"{task_id}.json").read_text("utf-8"))


def test_direct_worker_inherits_live_session_and_usage_without_routing(service_factory, tmp_path):
    service, providers = service_factory(
        policy={"enabled": False, "strategy": "evaluator", "max_task_seconds": 1},
        events=[{"type": "usage", "data": {"usage": {"input_tokens": 45, "output_tokens": 15}}}])
    service.store.update_manifest(
        "parent", provider="economy", usage_task_id="usage-current", routing_depth=12,
        runtime_options={"model": "local-model", "effort": "high", "service_tier": "fast",
                         "sandbox": "workspace-write", "approval_mode": "auto_review"})
    started = []

    async def on_start(session_id):
        child = service.store.load_manifest(session_id)
        assert not providers[0].prompts
        assert _record(service, child["routing_task_id"])["status"] == "running"
        started.append(child)

    result = asyncio.run(service.run_worker("private work", part="  规划\n队列", on_start=on_start))
    assert result["status"] == "completed" and result["response"] == "Agent claims done"
    assert result["selected_candidate"] == {
        "provider": "economy", "model": "local-model", "effort": "high"}
    child, = started
    assert child["id"] == result["thread_id"] and child["routing_task_id"] == result["task_id"]
    assert child["parent_session_id"] == "parent" and child["usage_task_id"] == "usage-current"
    assert child["project"] == "project" and child["cwd"] == str(tmp_path.resolve())
    assert child["runtime_options"]["routing_mode"] == "manual"
    assert child["title"] == "规划 队列"
    (_, sent, options), = providers[0].prompts
    assert sent.endswith("private work") and options.service_tier == "fast"
    assert child["swarm_agent_id"] in sent and child["swarm_role"] == "worker"
    assert options.sandbox == "workspace-write" and options.approval_mode == "auto_review"
    assert providers[0].closed and not any(item.discoveries for item in providers)
    record = _record(service, result["task_id"])
    assert record["assessment"] == {"part": "规划 队列"}
    assert record["status"] == "completed" and record["attempts"][0]["usage"]["input_tokens"] == 45
    assert "private work" not in str(record) and "Agent claims" not in str(record)


def test_worker_respects_explicit_model_and_provider_without_upgrade(service_factory):
    service, providers = service_factory(policy={"enabled": False, "automatic_upgrade": True})
    service.manual_swarm = True
    providers[1].behavior = "failure"
    result = asyncio.run(service.run_worker(
        "secret", provider="strong", model="not-in-catalog", effort="medium"))
    assert result["failure_category"] == "network" and result["status"] == "failed"
    assert result["selected_candidate"]["model"] == "not-in-catalog"
    assert not result["retry_on_parent"]
    assert not providers[0].prompts and len(providers[1].prompts) == 1 and providers[1].closed
    assert providers[1].prompts[0][2].effort == "medium"
    record = _record(service, result["task_id"])
    assert len(record["attempts"]) == 1 and "private-test-token" not in str(record)


def test_worker_respects_bound_session_and_provider_switches(service_factory):
    service, providers = service_factory(policy={"enabled": False})

    def run():
        return asyncio.run(service.run_worker("go", provider="strong"))

    service.store.update_manifest("parent", runtime_options={"routing_mode": "manual"})
    assert run()["failure_category"] == "routing_disabled"
    service.store.update_manifest("parent", runtime_options={})
    service.productivity.providers["strong"].enabled = False
    assert run()["failure_category"] == "provider_unavailable" and run()["retry_on_parent"]
    service.productivity.providers["strong"].enabled = True
    service.store.update_manifest("parent", routing_permission_run_id="later")
    assert run()["failure_category"] == "user_cancelled"
    service.permission_run_id = "later"
    service.store.update_manifest("parent", routing_task_id="worker")
    assert run()["failure_category"] == "nested_worker"
    assert not any(provider.sessions or provider.prompts for provider in providers)


@pytest.mark.parametrize("target,mode", [
    (ClaudeHarnessSettings(), "plan"), (AntigravityHarnessSettings(), "deny_all"),
    (AcpHarnessSettings(options={"command": "acp"}), None)])
def test_cross_harness_worker_preserves_readonly(service_factory, tmp_path, target, mode):
    service, providers = service_factory()
    service.store.update_manifest("parent", provider="economy",
                                  runtime_options={"sandbox": "read-only", "model": "private"})
    service.productivity.providers["strong"] = target
    providers[1].provider_type = target.type

    async def on_start(_):
        assert current_receipt.get() is None
        if mode == "plan":
            assert read_only_submissions.get() == ()

    token = current_receipt.set(tmp_path / "coordinator-only.sqlite3")
    try:
        result = asyncio.run(service.run_worker("review", provider="strong", on_start=on_start))
    finally:
        current_receipt.reset(token)
    if mode is None:
        assert result["failure_category"] == "parent_permissions" and not providers[1].prompts
    else:
        assert result["status"] == "completed"
        options = providers[1].prompts[0][2]
        assert options.approval_mode == mode and options.model != "private"


def test_readonly_planner_inherits_the_parent_model(service_factory):
    service, providers = service_factory()
    service.store.update_manifest("parent", runtime_options={"model": "main-model"})
    result = asyncio.run(service.run_worker("plan", read_only=True))
    assert result["selected_candidate"] == {
        "provider": "economy", "model": "main-model", "effort": None}
    assert providers[0].prompts[0][2].sandbox == "read-only"
    assert providers[0].prompts[0][2].approval_mode == "deny_all"


def test_start_failure_can_be_distinguished_from_running_task(service_factory):
    service, providers = service_factory()

    async def failed(*args, **kwargs):
        raise ValueError("unsupported model 'bad-model'")

    providers[1].create_session = failed
    result = asyncio.run(service.run_worker("plan", provider="strong", model="bad-model"))
    assert result["retry_on_parent"] and result["failure_category"] == "model_unsupported"
    assert not providers[0].prompts and not providers[1].prompts
    result = asyncio.run(service.run_worker("plan", on_start=failed))
    assert not result["retry_on_parent"] and providers[0].closed and not providers[0].prompts


def test_cancel_closes_worker_and_finishes_ledger(service_factory):
    async def scenario():
        service, providers = service_factory(behavior="wait")
        cancelled = []

        async def cancel(identifier):
            cancelled.append(identifier)

        providers[0].cancel = cancel
        task = asyncio.create_task(service.run_worker("work"))
        await asyncio.wait_for(providers[0].started.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert cancelled == providers[0].closed and len(cancelled) == 1
        path, = (service.state_path / "tasks").glob("*.json")
        record = _record(service, path.stem)
        assert record["status"] == "cancelled" and record["failure_category"] == "user_cancelled"
        assert not providers[1].prompts

    asyncio.run(scenario())


def test_live_approval_round_trip_uses_parent_run_identity(service_factory):
    async def scenario():
        service, providers = service_factory()
        service.state_path = service.store.memory_root / ".routing"
        service.permission_run_id = "request"
        service.store.update_manifest("parent", routing_permission_run_id="request")
        provider = providers[0]
        broker = PermissionBroker(provider.name)
        provider.capabilities = frozenset({Capability.USER_APPROVALS})

        async def enable(_):
            broker.enabled = True

        async def resolve(_, identifier, answer):
            return await broker.resolve(identifier, answer)

        async def prompt(identifier, text, on_event=None):
            broker.callback = on_event
            assert await broker.ask(broker.request(command="fixture")) == "decline"
            return ProviderTurn(identifier, "turn", "completed", response="work done")

        provider.enable_user_approvals = enable
        provider.resolve_approval = resolve
        provider.prompt = prompt

        async def emit(event):
            if event["type"] == "approval-request":
                request = event["request"]
                assert request["threadId"] == "parent"
                resolve_worker_approval(service.store, "parent", request["id"], "decline")

        async with watch_worker_approvals(service.store, "parent", emit):
            result = await asyncio.wait_for(service.run_worker("check"), 5)
        assert result["status"] == "completed"
        assert not list((service.state_path / "approvals").glob("*.json"))

    asyncio.run(scenario())


@pytest.mark.parametrize("model,effort,expected", [
    ("gemini-4-neon-high", None, ("gemini-4-neon", "high")),
    ("gemini-4-neon-xhigh", "xhigh", ("gemini-4-neon", "xhigh")),
    ("gemini-4-neon:low", None, ("gemini-4-neon", "low")),
    ("gemini-4-neon", "medium", ("gemini-4-neon", "medium")),
    ("gemini-pro-orchestrator-neon", None, ("gemini-pro-orchestrator-neon", None)),
    ("gemini-4-neon-high", "low", None),
])
def test_agy_swarm_accepts_cli_and_acp_forms(service_factory, model, effort, expected):
    service, providers = service_factory()
    service.providers["strong"] = AcpHarnessSettings(options={"command": "/bin/agy"})
    providers[1].provider_type = "acp"
    result = asyncio.run(service.run_worker("work", provider="strong", model=model, effort=effort))
    if expected is None:
        assert result["failure_category"] == "model_unsupported"
        assert not providers[1].prompts
    else:
        assert result["status"] == "completed"
        (_, _, options), = providers[1].prompts
        assert (options.model, options.effort) == expected
        assert result["selected_candidate"] == {
            "provider": "strong", "model": expected[0], "effort": expected[1]}


def test_other_acp_model_names_are_opaque(service_factory):
    service, providers = service_factory()
    service.providers["strong"] = AcpHarnessSettings(options={"command": "other"})
    providers[1].provider_type = "acp"
    result = asyncio.run(service.run_worker("work", provider="strong", model="custom-high"))
    assert result["selected_candidate"]["model"] == "custom-high"


@pytest.mark.parametrize("change", [{"model": "other"}, {"effort": "low"}])
def test_agy_rejects_runtime_substitution_before_prompt(service_factory, change):
    service, providers = service_factory()
    service.providers["strong"] = AcpHarnessSettings(options={"command": "agy"})
    providers[1].provider_type = "acp"
    update = providers[1].update_session_options

    async def substituted(session_id, **options):
        return await update(session_id, **{**options, **change})

    providers[1].update_session_options = substituted
    result = asyncio.run(service.run_worker("work", provider="strong", model="gemini-4-neon-high"))
    assert result["failure_category"] == "model_unsupported"
    assert not providers[1].prompts
