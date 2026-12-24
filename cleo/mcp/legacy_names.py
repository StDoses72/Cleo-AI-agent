"""Names recorded before and during the role split. Never use timeline aliases as permission grants.

Run `python -m cleo.mcp.legacy_names` to refresh the UI copy.
"""

import json
from pathlib import Path

# Old server(s), old tool, interim server, interim tool. Antigravity had a dedicated
# swarm server already. Early desktop examples used the short "cleo" prefix.
_SWARM = ("cleo_memory", "cleo_swarm", "cleo")
_RENAMES = (
    (("cleo_memory",), "list_memory_sources", "cleo_memory", "list_sources"),
    (("cleo_memory",), "browse_memory_source", "cleo_memory", "browse_source"),
    (("cleo_memory",), "read_memory_source", "cleo_memory", "read_source"),
    (("cleo_memory",), "search_conversation_history", "cleo_memory", "search_history"),
    (_SWARM, "run_swarm", "cleo_swarm", "start"),
    (_SWARM, "swarm_status", "cleo_swarm", "status"),
    (_SWARM, "retry_swarm", "cleo_swarm", "retry"),
    (_SWARM, "swarm_reference", "cleo_swarm", "runtime_options"),
    (_SWARM, "label_current_task", "cleo_task", "set_title"),
    (("cleo_memory",), "submit_workflow_verdict", "cleo_workflow", "submit_verdict"),
    (("cleo_memory",), "submit_workflow_items", "cleo_workflow", "submit_items"),
    (("cleo_context",), "read_context", "cleo_handoff", "read"),
    (("cleo_context",), "search_context", "cleo_handoff", "search"),
    (("cleo_computer",), "computer_tools", "cleo_computer", "list_tools"),
    (("cleo_computer",), "computer_call", "cleo_computer", "call"),
)

LEGACY_NAMES: dict[str, str] = {
    "swarm_cancel": "cleo.swarm_cancel", "task_set_worktree": "cleo.task_set_worktree",
}
for servers, old, interim, short in _RENAMES:
    if interim == "cleo_computer":
        server, new = interim, short
    else:
        server, new = "cleo", f"{interim.removeprefix('cleo_')}_{short}"
        # Some providers (including Antigravity) report only the prefixed tool name.
        LEGACY_NAMES[new] = f"{server}.{new}"
        # Generic interim names such as "read" or "start" need a server.
        LEGACY_NAMES[f"{interim}.{short}"] = f"{server}.{new}"
        LEGACY_NAMES[f"mcp__{interim}__{short}"] = f"mcp__{server}__{new}"
    # Older Codex projections dropped the server field.
    LEGACY_NAMES[old] = f"{server}.{new}"
    for previous in servers:
        LEGACY_NAMES[f"{previous}.{old}"] = f"{server}.{new}"
        LEGACY_NAMES[f"mcp__{previous}__{old}"] = f"mcp__{server}__{new}"

_CURRENT = frozenset(LEGACY_NAMES.values())


def tool_name(name: str, server: str | None = None) -> str:
    """Preserve provider notation and qualify split Codex fields for known Cleo tools."""
    if server and "." not in name and not name.startswith("mcp__"):
        qualified = f"{server}.{name}"
        if qualified in _CURRENT:
            return qualified
        return LEGACY_NAMES.get(qualified, name)
    return LEGACY_NAMES.get(name, name)


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[2] / "ui/src/mcp-legacy-names.json"
    path.write_text(json.dumps(LEGACY_NAMES, sort_keys=True, indent=2) + "\n", encoding="utf-8")
