"""Host-bound parent identity for process-local harness MCP tools."""

import hashlib
import re
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

current_swarm_role: ContextVar[str] = ContextVar("cleo_swarm_role", default="root")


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


def bind_parent(store, provider, provider_session_id, session_id):
    """Purpose: Bind MCP after session creation. Input: host route. Output: local file."""
    from cleo.routing.catalog import atomic_json

    method = getattr(provider, "delegation_parent_key", None)
    if callable(method) and hasattr(store, "memory_root"):
        key = method(provider_session_id)
        if key:
            atomic_json(parent_binding_path(store.memory_root, key), {"session_id": session_id})
