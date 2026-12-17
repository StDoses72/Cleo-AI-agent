"""User presets bind main execution and routed workers without model calls."""

import asyncio
import json

import pytest

from cleo.harnesses.models import AgentEvent, emit_event
from cleo.harnesses.provider import ProviderTurn
from cleo.routing.approvals import resolve_worker_approval, watch_worker_approvals
from cleo.routing.models import load_policy, save_policy
from cleo.routing.permissions import native_permissions
from tests.desktop.test_task_questions import _service


@pytest.mark.parametrize("preset,backend,expected", [
    ("full", "codex_sdk", {"sandbox": "full-access", "approval_mode": "deny_all"}),
    ("full", "claude_sdk", {"approval_mode": "bypassPermissions"}),
    ("review", "codex_sdk", {"sandbox": "workspace-write", "approval_mode": "auto_review"}),
    ("review", "claude_sdk", {"approval_mode": "auto"}),
    ("ask", "codex_sdk", {"sandbox": "workspace-write", "approval_mode": "user"}),
    ("ask", "claude_sdk", {"approval_mode": "default"}),
])
def test_native_mapping_and_live_restrictions(preset, backend, expected):
    """Purpose: native mapping and live restrictions.

    Input: Bound offline fixtures.
    Output: Verified behavior without model calls.
    """
    assert native_permissions(backend, preset) == expected
    with pytest.raises(ValueError, match="不支持"):
        native_permissions("acp", preset)
    with pytest.raises(ValueError, match="权限不可用"):
        native_permissions(backend, preset, {"approval": {expected["approval_mode"]: "disabled"}})


def test_settings_roundtrip_keeps_the_old_base_schema(tmp_path):
    """Purpose: settings roundtrip keeps the old base schema.

    Input: Bound offline fixtures.
    Output: Verified behavior without model calls.
    """
    path = tmp_path / "routing.json"
    path.write_text('{"enabled":true,"max_depth":1,"checks":{"test":{"argv":["old"]}}}')
    permissions = path.with_name("routing-permissions.json")
    permissions.write_text('{"preset":"full"}')
    settings = load_policy(path)
    assert "max_depth" not in settings.model_dump()
    assert "permission_preset" not in settings.model_dump()
    settings.preference = "latency"
    save_policy(path, settings)
    assert load_policy(path).preference == "latency"
    assert json.loads(permissions.read_text()) == {"preset": "full"}
    assert json.loads(path.read_text())["checks"] == {"test": {"argv": ["old"]}}
    assert not path.with_name("routing-v2.json").exists()


@pytest.mark.parametrize("mode,preset", [("manual", "full"), ("auto", "inherit"), ("auto", "full")])
def test_foreign_pending_permissions_still_rejected_without_unified_choice(tmp_path, mode, preset):
    """Purpose: Preserve per-harness validation outside explicit unified routing.

    Input: Manual or inherited permissions. Output: Foreign queue rejected and retained.
    """
    async def scenario():
        """Purpose: Exercise real permission preparation with an offline harness."""
        service, _, _ = _service(tmp_path)
        service.settings.PROFILE_DIR = tmp_path / "cleo.json"
        (tmp_path / "routing-permissions.json").write_text(json.dumps({"preset": preset}))
        thread = await service.create_thread(
            space="productivity", project_id_value="productivity:general", routing_mode=mode,
        )
        pending = {"provider": "previous-harness", "options": {"approval_mode": "default"}}
        service.store.update_manifest(thread["id"], pending_runtime_permissions=pending)
        with pytest.raises(ValueError, match="之前的运行后端"):
            await service._apply_pending_permissions(service.store.load_manifest(thread["id"]))
        assert service.store.load_manifest(thread["id"])["pending_runtime_permissions"] == pending

    asyncio.run(scenario())


@pytest.mark.parametrize("decision", ["accept", "decline", "stale"])
def test_worker_approval_returns_via_parent_ui(service_factory, decision):
    """Purpose: worker approval returns via parent ui.

    Input: Bound offline fixtures.
    Output: Verified behavior without model calls.
    """
    async def scenario():
        """Purpose: Exercise the enclosing behavior with offline fixtures.

        Input: Bound offline fixtures.
        Output: Verified behavior without model calls.
        """
        from cleo.harnesses.approvals import PermissionBroker
        from cleo.harnesses.capabilities import Capability

        service, providers = service_factory(policy={"permission_preset": "ask"})
        service.state_path = service.store.memory_root / ".routing"
        provider = providers[0]
        broker = PermissionBroker(provider.name)
        provider.capabilities = frozenset({Capability.USER_APPROVALS})

        async def enable(_):
            """Purpose: Enable the fake native approval broker.

            Input: Bound offline fixtures.
            Output: Verified behavior without model calls.
            """
            broker.enabled = True

        async def resolve(_, identifier, answer):
            """Purpose: Return a fake native approval decision.

            Input: Bound offline fixtures.
            Output: Verified behavior without model calls.
            """
            return await broker.resolve(identifier, answer)

        async def prompt(identifier, text, on_event=None):
            """Purpose: Simulate a native permission request without inference.

            Input: Bound offline fixtures.
            Output: Verified behavior without model calls.
            """
            broker.callback = on_event
            answer = await broker.ask(broker.request(command="fixture-command"))
            assert answer == ("cancel" if decision == "stale" else decision)
            await emit_event(on_event, AgentEvent(provider=provider.name, type="status"))
            return ProviderTurn(identifier, "turn", "completed", response="fixture")

        provider.enable_user_approvals = enable
        provider.resolve_approval = resolve
        provider.prompt = prompt
        seen = []

        async def emit(event):
            """Purpose: Handle the fake parent approval event.

            Input: Bound offline fixtures.
            Output: Verified behavior without model calls.
            """
            seen.append(event)
            if event["type"] == "approval-request":
                request = event["request"]
                assert request["threadId"] == "parent"
                foreign = resolve_worker_approval(service.store, "foreign", request["id"], "accept")
                assert foreign is None
                with pytest.raises(ValueError):
                    resolve_worker_approval(service.store, "parent", request["id"], "invented")
                if decision == "stale":
                    service.store.update_manifest("parent", routing_permission_run_id="next-run")
                    with pytest.raises(ValueError, match="已结束"):
                        resolve_worker_approval(service.store, "parent", request["id"], "accept")
                    return
                receipt = resolve_worker_approval(service.store, "parent", request["id"], decision)
                assert receipt["decision"] == decision
                with pytest.raises(ValueError):
                    resolve_worker_approval(service.store, "parent", request["id"], "accept")

        async with watch_worker_approvals(service.store, "parent", emit):
            result = await asyncio.wait_for(service.run_worker("fixture"), 10)
        assert result["status"] == "completed"
        assert any(event["type"] == "approval-request" for event in seen)
        assert not list((service.store.memory_root / ".routing" / "approvals").glob("*.json"))

    asyncio.run(scenario())


def test_cancel_during_worker_approval_cleans_up_without_upgrade(service_factory):
    """Purpose: cancel during worker approval cleans up without upgrade.

    Input: Bound offline fixtures.
    Output: Verified behavior without model calls.
    """
    async def scenario():
        """Purpose: Exercise the enclosing behavior with offline fixtures.

        Input: Bound offline fixtures.
        Output: Verified behavior without model calls.
        """
        service, providers = service_factory(policy={
            "permission_preset": "ask", "automatic_upgrade": True,
        })
        service.state_path = service.store.memory_root / ".routing"
        requested = asyncio.Event()

        async def prompt(identifier, text, on_event=None):
            """Purpose: Simulate a native permission request without inference.

            Input: Bound offline fixtures.
            Output: Verified behavior without model calls.
            """
            requested.set()
            await emit_event(on_event, AgentEvent(provider="economy", type="permission_request",
                data={"id": "approval-fixture", "availableDecisions": ["accept", "cancel"]}))

        providers[0].prompt = prompt
        running = asyncio.create_task(service.run_worker("fixture"))
        await asyncio.wait_for(requested.wait(), 10)
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running
        assert not providers[1].prompts
        assert not list((service.store.memory_root / ".routing" / "approvals").glob("*.json"))

    asyncio.run(scenario())
