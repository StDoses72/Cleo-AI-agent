"""Session bindings, legacy launches and display aliases for issue #285."""

import asyncio
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

import pytest
from fastmcp import Client, FastMCP

from cleo.desktop.projection import stream_event_item, timeline_from_events
from cleo.desktop.timeline import TimelineIndex
from cleo.harnesses.context import ConversationContext
from cleo.harnesses.models import AgentEvent
from cleo.mcp.legacy_names import LEGACY_NAMES
from cleo.mcp.memory_server import create_server, main
from cleo.sessions.store import SessionStore
from cleo.workflows.receipts import collect


def test_ui_aliases_match_backend():
    path = Path(__file__).resolve().parents[2] / "ui/src/mcp-legacy-names.json"
    assert json.loads(path.read_text(encoding="utf-8")) == LEGACY_NAMES


@pytest.mark.parametrize("source,expected", [
    ({"name": "mcp__cleo_memory__run_swarm"}, "mcp__cleo__swarm_start"),
    ({"title": "mcp__cleo__run_swarm"}, "mcp__cleo__swarm_start"),
    ({"tool": "cleo_swarm.run_swarm"}, "cleo.swarm_start"),
    ({"server": "cleo_memory", "tool": "run_swarm"}, "cleo.swarm_start"),
    ({"server": "cleo_swarm", "tool": "start"}, "cleo.swarm_start"),
    ({"name": "mcp__cleo_swarm__start"}, "mcp__cleo__swarm_start"),
    ({"tool": "cleo_handoff.read"}, "cleo.handoff_read"),
    ({"server": "cleo", "tool": "swarm_start"}, "cleo.swarm_start"),
    ({"server": "cleo", "tool": "task_set_title"}, "cleo.task_set_title"),
    ({"tool": "mcp__cleo_memory__list_sources"}, "mcp__cleo__memory_list_sources"),
    ({"tool": "cleo_context.read_context"}, "cleo.handoff_read"),
    ({"server": "other", "tool": "start"}, "start"),
    ({"tool": "read"}, "read"),
    ({"title": "swarm_start"}, "cleo.swarm_start"),
    ({"server": "other", "tool": "swarm_start"}, "swarm_start"),
    ({"server": "cleo_memory", "tool": "submit_workflow_items"}, "cleo.workflow_submit_items"),
    ({"tool": "mcp__cleo_context__search_context"}, "mcp__cleo__handoff_search"),
    ({"tool": "computer_call"}, "cleo_computer.call"),
])
@pytest.mark.parametrize("event_type", ["tool_call", "tool_result"])
def test_live_and_replayed_names(source, expected, event_type):
    data = {"payload": {"item": source}}
    event = AgentEvent(provider="codex", type=event_type, data=data)
    assert stream_event_item(event, {})[0]["item"]["name"] == expected
    assert timeline_from_events([{"type": event_type, "data": data}])[0]["name"] == expected


@pytest.mark.parametrize("name", ["run_swarm", "cleo_swarm.start", "cleo.swarm_start"])
def test_cached_tool_names_are_upgraded_on_read(tmp_path, name):
    store = SessionStore(tmp_path / "memory")
    scope = dict(session_id="history", space="productivity", project="p")
    manifest = store.create_session(**scope, provider="codex", owner_type="user")
    store.append_event(**scope, actor="codex", event_type="tool_call", data={"tool": "run_swarm"})
    index = TimelineIndex(store, manifest)
    index.page()
    with closing(sqlite3.connect(index.path)) as db, db:
        db.execute("UPDATE items SET preview=json_set(preview,'$.name',?)", (name,))
    assert index.page()["items"][0]["name"] == "cleo.swarm_start"


MEMORY = {"memory_list_sources", "memory_browse_source", "memory_read_source",
          "memory_search_history"}
SWARM = {"swarm_start", "swarm_retry", "swarm_status", "swarm_runtime_options", "swarm_cancel"}
TASK = {"task_set_title", "task_set_worktree"}
HANDOFF = {"handoff_read", "handoff_search"}
WORKFLOW = {"workflow_submit_verdict", "workflow_submit_items"}
PARENT = ["--swarm-parent-key", "a" * 32]


@pytest.mark.parametrize("flags,names", [
    (["--source-config", "ignored", "--host-guidance"], MEMORY),
    (["--swarm-only", *PARENT], SWARM),
    (["--routing-parent-key", "a" * 32], MEMORY | SWARM | TASK),
    (["--role", "task", *PARENT], TASK),
    (["--role", "swarm", *PARENT], SWARM),
    (["--role", "memory"], MEMORY),
    (["--role", "handoff"], HANDOFF),
    (["--planner", *PARENT], MEMORY | SWARM),
    (PARENT, MEMORY | SWARM | TASK | HANDOFF),
    ([], MEMORY | WORKFLOW | HANDOFF),
])
def test_cli_launch_mounts_only_bound_groups(monkeypatch, tmp_path, flags, names):
    if WORKFLOW & names:
        path = tmp_path / "receipt.sqlite3"
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE receipts (kind TEXT PRIMARY KEY, body TEXT)")
            db.executemany("INSERT INTO receipts (kind) VALUES (?)", [(k,) for k in WORKFLOW])
        flags = [*flags, "--workflow-receipt", str(path)]
    if "handoff_read" in names:
        store = SessionStore(tmp_path)
        scope = dict(session_id="s", space="productivity", project="p")
        store.create_session(**scope, provider="codex", owner_type="user")
        store.append_event(**scope, actor="user", event_type="user_message", content="test")
        snapshot = ConversationContext(store).prepare("s", store.read_events("s"))
        flags = [*flags, "--context-session", "s",
                 "--context-snapshot", snapshot.binding.snapshot_id]
    launched = []
    monkeypatch.setattr(sys, "argv", [
        "server", "--protocol-version", "2", "--memory-root", str(tmp_path), *flags])
    monkeypatch.setattr(FastMCP, "run", lambda server, **kwargs: launched.append(server))
    main()
    server, = launched
    assert server.name == "cleo"
    assert "cleo-demo" not in server.instructions
    overview = server.instructions.splitlines()[0]
    assert len(overview) < 250
    for tool in ("memory_search_history", "swarm_runtime_options", "swarm_start",
                 *TASK, "handoff_read", "handoff_search", *WORKFLOW):
        assert (tool in overview) == (tool in names)
    if "swarm_start" in names:
        assert overview.index("swarm_runtime_options") < overview.index("swarm_start")
        assert "routing_disabled" in server.instructions
        assert "native subagents" in server.instructions
        assert "queued" in server.instructions and "after your reply" in server.instructions
    for tool in MEMORY | SWARM | TASK | HANDOFF | WORKFLOW:
        assert (tool in server.instructions) == (tool in names)

    async def inspect():
        async with Client(server) as client:
            assert {tool.name for tool in await client.list_tools()} == names

    asyncio.run(inspect())


@pytest.mark.parametrize("kind", ["submit_workflow_verdict", "submit_verdict"])
def test_old_attempt_receipt_keys_remain_usable(tmp_path, kind):
    path = tmp_path / "receipt.sqlite3"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE receipts (kind TEXT PRIMARY KEY, body TEXT)")
        db.execute("INSERT INTO receipts (kind) VALUES (?)", (kind,))
    server = create_server(str(tmp_path), workflow_receipt=path, swarm_parent_key="a" * 32)
    assert "workflow_submit_verdict" in server.instructions.splitlines()[0]
    assert "workflow_submit_items" not in server.instructions
    assert "swarm_start" not in server.instructions

    async def submit():
        async with Client(server) as client:
            assert {tool.name for tool in await client.list_tools()} == MEMORY | {
                "workflow_submit_verdict"}
            await client.call_tool("workflow_submit_verdict", {
                "verdict": "pass", "feedback": "Ready"})

    asyncio.run(submit())
    assert collect(path, "").verdict == "pass"


@pytest.mark.parametrize("bindings", [
    {"context_session": "s"}, {"context_snapshot": "snapshot"},
    {"role": "task"}, {"role": "swarm"}, {"role": "workflow"}, {"role": "handoff"},
    {"role": "memory", "swarm_parent_key": "a" * 32},
    {"role": "task", "planner": True, "swarm_parent_key": "a" * 32},
])
def test_incomplete_and_conflicting_bindings_are_rejected(tmp_path, bindings):
    with pytest.raises(ValueError):
        create_server(str(tmp_path), **bindings)


V1_MEMORY = {"list_memory_sources", "browse_memory_source", "read_memory_source",
             "search_conversation_history"}
V1_SWARM = {"run_swarm", "swarm_status", "retry_swarm", "swarm_reference", "label_current_task"}


@pytest.mark.parametrize("flags,names", [
    (["--host-guidance"], V1_MEMORY),
    (PARENT, V1_MEMORY | V1_SWARM),
    (["--routing-parent-key", "a" * 32], V1_MEMORY | V1_SWARM),
    (["--swarm-only", *PARENT], V1_SWARM),
    (["--context-session", "s"], {"read_context", "search_context"}),
    (["--workflow-receipt"], V1_MEMORY | {"submit_workflow_verdict", "submit_workflow_items"}),
])
def test_v0171_stdio_reconnect(tmp_path, flags, names):
    from fastmcp.client.transports import StdioTransport

    root = tmp_path / "memory"
    path = tmp_path / "receipt.sqlite3"
    if "--context-session" in flags:
        store = SessionStore(root)
        scope = dict(session_id="s", space="productivity", project="p")
        store.create_session(**scope, provider="codex", owner_type="user")
        store.append_event(**scope, actor="user", event_type="user_message", content="evidence")
        snapshot = ConversationContext(store).prepare("s", store.read_events("s"))
        flags = [*flags, "--context-snapshot", snapshot.binding.snapshot_id]
    if "--workflow-receipt" in flags:
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE receipts (kind TEXT PRIMARY KEY, body TEXT)")
            db.executemany("INSERT INTO receipts (kind) VALUES (?)",
                           [("submit_workflow_verdict",), ("submit_workflow_items",)])
        flags = [*flags, str(path)]
    args = ["-m", "cleo.mcp.memory_server", "--memory-root", str(root),
            "--codex-home", str(tmp_path / "codex"), "--claude-home", str(tmp_path / "claude"),
            *flags]

    async def reconnect():
        async with Client(StdioTransport(command=sys.executable, args=args,
                                         keep_alive=False)) as client:
            tools = await client.list_tools()
            assert {tool.name for tool in tools} == names
            overview = client.instructions.splitlines()[0]
            assert len(overview) < 250
            for name in ("search_conversation_history", "run_swarm", "swarm_reference",
                         "label_current_task", "read_context", "search_context",
                         "submit_workflow_verdict", "submit_workflow_items"):
                assert (name in overview) == (name in names)
            assert "swarm_cancel" not in client.instructions
            assert "swarm_runtime_options" not in client.instructions
            assert "memory_search_history" not in client.instructions
            for tool in tools:
                if tool.name in V1_MEMORY | {"read_context", "search_context"}:
                    assert tool.annotations.read_only_hint and not tool.annotations.open_world_hint
            if "list_memory_sources" in names:
                result = await client.call_tool("list_memory_sources", {})
                assert "read_memory_source" in result.data["instructions"]
            if "run_swarm" in names:
                # The old name reaches the same host binding check, with no actual worker.
                for name, arguments in [("run_swarm", {"tasks": []}),
                                        ("label_current_task", {"title": "test"})]:
                    assert (await client.call_tool(name, arguments)).data["status"] == "unsupported"
            if "read_context" in names:
                await client.call_tool("read_context", {})
                await client.call_tool("search_context", {"query": "evidence"})
            if "submit_workflow_verdict" in names:
                await client.call_tool("submit_workflow_verdict",
                                       {"verdict": "pass", "feedback": "Ready"})
                await client.call_tool("submit_workflow_items", {"items": ["done"]})
                assert collect(path, "").verdict == "pass"

    asyncio.run(reconnect())
