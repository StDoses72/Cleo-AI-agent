"""Approvals for native workers nested under one or more live planners."""

import asyncio
import json
from unittest.mock import AsyncMock

import pytest

from cleo.routing.approvals import (
    active_swarm_parent,
    resolve_worker_approval,
    watch_worker_approvals,
    worker_approval,
)
from cleo.routing.catalog import atomic_json
from cleo.sessions.store import SessionStore


@pytest.fixture
def tree(tmp_path):
    store = SessionStore(tmp_path / "memory")
    parent = None
    for level, name in enumerate(("root", "plan", "subplan", "worker")):
        store.create_session(session_id=name, parent_session_id=parent, space="productivity",
                             owner_type="agent", project="project", provider="codex")
        store.update_manifest(name, routing_permission_run_id="run")
        if parent:
            task_id = "task_" + str(level) * 32
            role = "worker" if name == "worker" else "planner"
            store.update_manifest(name, routing_task_id=task_id, swarm_agent_id="agent_" + name,
                                  swarm_role=role)
            atomic_json(store.memory_root / ".routing" / "tasks" / (task_id + ".json"), {
                "parent_session_id": parent, "status": "running", "task_id": task_id,
                "agent_id": "agent_" + name, "role": role,
                "attempts": [{"session_id": name, "status": "running"}],
            })
        parent = name
    return store


@pytest.mark.parametrize("stale", [False, True])
def test_nested_approval_uses_root_ui_and_resolves_only_the_original_worker(tree, stale):
    async def scenario():
        adapter = AsyncMock()
        request = {"id": "native-request", "availableDecisions": ["accept", "cancel"]}
        seen = []

        async def emit(event):
            if event["type"] != "approval-request":
                return
            item = event["request"]
            seen.append((item["threadId"], item["originThreadId"]))
            assert resolve_worker_approval(tree, "subplan", item["id"], "accept") is None
            if stale:
                tree.update_manifest("plan", routing_permission_run_id="next-run")
                with pytest.raises(ValueError):
                    resolve_worker_approval(tree, "root", item["id"], "accept")
            else:
                resolve_worker_approval(tree, "root", item["id"], "accept")

        async with watch_worker_approvals(tree, "root", emit):
            await asyncio.wait_for(worker_approval(
                tree, adapter, "subplan", "worker", "task_" + "3" * 32, request, run_id="run",
            ), timeout=5)
        assert seen == [("root", "worker")]
        adapter.resolve_approval.assert_awaited_once_with(
            "worker", "native-request", "cancel" if stale else "accept")
        assert not list((tree.memory_root / ".routing" / "approvals").glob("*.json"))

    asyncio.run(scenario())


@pytest.mark.parametrize("invalid", [
    "closed", "stale", "wrong-role", "wrong-worker", "workflow", "cycle", "missing-ledger",
    "renamed", "promoted",
])
def test_every_ancestor_must_be_a_live_planner_in_the_same_run(tree, invalid):
    assert active_swarm_parent(tree, "subplan")
    assert not active_swarm_parent(tree, "worker")
    path = tree.memory_root / ".routing" / "tasks" / ("task_" + "1" * 32 + ".json")
    record = json.loads(path.read_text())
    if invalid == "closed":
        atomic_json(path, {**record, "status": "completed"})
    elif invalid == "stale":
        tree.update_manifest("root", routing_permission_run_id=None)
    elif invalid == "wrong-role":
        tree.update_manifest("plan", swarm_role="worker")
    elif invalid == "renamed":
        tree.update_manifest("plan", swarm_agent_id="other")
    elif invalid == "promoted":
        atomic_json(path, {**record, "role": "worker"})
    elif invalid == "wrong-worker":
        record["attempts"][0]["session_id"] = "other"
        atomic_json(path, record)
    elif invalid == "workflow":
        tree.update_manifest("root", workflow_session={"runId": "foreign"})
    elif invalid == "cycle":
        tree.update_manifest("plan", parent_session_id="subplan")
        atomic_json(path, {**record, "parent_session_id": "subplan"})
    elif invalid == "missing-ledger":
        path.unlink()
    assert not active_swarm_parent(tree, "subplan")
