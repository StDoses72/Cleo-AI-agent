"""Host-bound parent identity for process-local harness MCP tools."""

import asyncio
import hashlib
import json
import re
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

current_swarm_role: ContextVar[str] = ContextVar("cleo_swarm_role", default="root")
desktop_dispatch: ContextVar[tuple[str, str] | None] = ContextVar("desktop_dispatch", default=None)


@contextmanager
def swarm_role(role: str):
    """Scope native MCP tool visibility to this launch, including concurrent siblings."""
    if role not in {"root", "planner", "worker", "verifier", "workflow"}:
        raise ValueError(f"Unknown Swarm role: {role}")
    token = current_swarm_role.set(role)
    try:
        yield
    finally:
        current_swarm_role.reset(token)


def can_delegate(role: str) -> bool:
    """Only conversation roots and planners receive a host-bound Swarm key."""
    return role in {"root", "planner"}


def stored_swarm_role(manifest: dict) -> str:
    """Keep earlier child sessions scoped when resuming across a host restart."""
    if manifest.get("workflow_session"):
        return "workflow"
    if role := manifest.get("swarm_role"):
        return role
    return "worker" if manifest.get("routing_task_id") else current_swarm_role.get()


def parent_binding_path(memory_root: Path, key: str):
    """Purpose: Avoid model-controlled filenames. Input: opaque launch key. Output: local path."""
    if not re.fullmatch(r"[0-9a-f]{32}", key):
        raise ValueError("Invalid process binding")
    return (
        Path(memory_root)
        / ".routing"
        / "parents"
        / (hashlib.sha256(key.encode()).hexdigest() + ".json")
    )


async def record_swarm_call(store, session_id, data):
    """Publish the parent timeline ID before native history drops tool payloads."""
    from cleo.mcp.legacy_names import tool_name

    payload = data["payload"]
    if not isinstance(payload, dict) or not data.get("timeline_id"):
        return
    source = payload.get("item") if isinstance(payload.get("item"), dict) else payload
    name = source.get("tool") or source.get("name") or source.get("title")
    if not isinstance(name, str) or tool_name(name, source.get("server")) not in {
        "cleo.swarm_start", "mcp__cleo__swarm_start",
    }:
        return
    from cleo.routing.swarm import record_launch

    arguments = source.get("arguments") or source.get("input") or source.get("rawInput")
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments)
        except ValueError:
            arguments = None
    await asyncio.to_thread(record_launch, Path(store.memory_root) / ".routing", session_id,
                            data["turn_id"], data["timeline_id"], arguments)


def bind_parent(store, provider, provider_session_id, session_id, *, turn_id=None) -> bool:
    """Publish the host session and, before prompting, the exact turn owning MCP calls."""
    from cleo.routing.catalog import atomic_json

    method = getattr(provider, "delegation_parent_key", None)
    if callable(method) and hasattr(store, "memory_root"):
        key = method(provider_session_id)
        if key:
            binding = {"session_id": session_id}
            if turn_id:
                binding["turn_id"] = turn_id
                if (dispatch := desktop_dispatch.get()) and dispatch[0] == session_id:
                    binding["dispatch"] = dispatch[1]
            atomic_json(parent_binding_path(store.memory_root, key), binding)
            return True
    return False
