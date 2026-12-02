"""Scripted ACP agent process for characterization tests.

Cleo starts this file through an ordinary ``type: acp`` harness entry, so the real ACP
provider, desktop approvals, timeline projection, Git change tracking and persistence all
run unchanged. Behaviour is selected by markers in the user's request:

- default         thought + ``ACP reply: <request>``
- ``[[tool]]``     one read tool call that completes with text output
- ``[[write]]``    writes ``notes.txt`` through ``fs/write_text_file`` and reports a diff
- ``[[plan]]``     publishes a two-step plan
- ``[[permission]]`` asks for permission and reports the selected outcome
- ``[[slow]]``     streams one chunk and waits until the client cancels
- ``[[delay]]``    waits ~1.5 s, then answers normally
- ``[[refuse]]``   ends the turn with ``stopReason: refusal``
- ``[[live]]``     writes one reply in three steps around a tool, asking for permission after
                   each; the tool finishes ``LIVE_PAUSE`` s into the second step
- ``[[workflow-review]]``  a workflow judge: submits a passing verdict through the node's tools
- ``[[workflow-revise-once]]``  a workflow judge: sends the work back in round 1, passes after

When ``CHAR_ACP_UNIQUE_SESSIONS`` is set, session ids are random instead of counted per process,
as a real agent's are: a session that was closed can then be found again and loaded.

When ``CHAR_ACP_LOG`` is set, every session and prompt request is appended to that file as
JSON lines, so tests can pin exactly what Cleo hands to a harness.

Notifications are paced (``CHAR_ACP_PACE`` seconds, default 0.25) like a model-backed agent.
Since S9 Cleo keeps ACP updates in arrival order even in a burst (Q11); the pacing now only
fixes when this agent's own file writes land relative to Cleo's mid-turn change refreshes,
which decides what the ``changes`` snapshots contain.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import os
import re
import secrets
from typing import Any

from acp import (
    PROTOCOL_VERSION,
    InitializeResponse,
    LoadSessionResponse,
    NewSessionResponse,
    PromptResponse,
    SetSessionConfigOptionResponse,
    plan_entry,
    run_agent,
    start_tool_call,
    text_block,
    tool_content,
    tool_diff_content,
    update_agent_message_text,
    update_agent_thought_text,
    update_plan,
    update_tool_call,
)
from acp.schema import (
    AgentCapabilities,
    PermissionOption,
    SessionConfigOptionSelect,
    SessionConfigSelectOption,
    ToolCallUpdate,
)

REQUEST_MARKER = "Current user request:\n"
PACE = float(os.environ.get("CHAR_ACP_PACE", "0.25"))
TOOL_PACE = float(os.environ.get("CHAR_ACP_TOOL_PACE", "1.0"))
# Long enough for a viewer to see the tool of a ``[[live]]`` reply at work after it goes on.
LIVE_PAUSE = float(os.environ.get("CHAR_ACP_LIVE_PAUSE", "1.0"))


def _log(entry: dict[str, Any]) -> None:
    path = os.environ.get("CHAR_ACP_LOG")
    if path:
        with open(path, "a", encoding="utf-8") as stream:
            stream.write(json.dumps(entry, ensure_ascii=False, default=str) + "\n")


def _servers(mcp_servers: Any) -> list[Any]:
    return [server.model_dump(mode="json", by_alias=True, exclude_none=True)
            if hasattr(server, "model_dump") else server for server in mcp_servers or []]


def _request_text(prompt: list[Any]) -> str:
    text = "".join(getattr(block, "text", "") or "" for block in prompt)
    return text.rsplit(REQUEST_MARKER, 1)[-1].strip()


class ScriptedAgent:
    def __init__(self) -> None:
        self._conn: Any = None
        self._ids = itertools.count(1)
        self._mcp: dict[str, list[dict]] = {}
        self._options = {"model": "fake-model-a", "effort": "high"}
        self._cancelled: dict[str, asyncio.Event] = {}

    def on_connect(self, conn: Any) -> None:
        self._conn = conn

    def _config(self) -> list[SessionConfigOptionSelect]:
        return [
            SessionConfigOptionSelect(
                id="model", name="Model", category="model", type="select",
                current_value=self._options["model"],
                options=[
                    SessionConfigSelectOption(value="fake-model-a", name="Fake Model A",
                                              description="Default scripted model"),
                    SessionConfigSelectOption(value="fake-model-b", name="Fake Model B",
                                              description="Alternate scripted model"),
                ],
            ),
            SessionConfigOptionSelect(
                id="effort", name="Effort", category="thought_level", type="select",
                current_value=self._options["effort"],
                options=[
                    SessionConfigSelectOption(value="low", name="Low"),
                    SessionConfigSelectOption(value="high", name="High"),
                ],
            ),
        ]

    async def initialize(self, protocol_version: int, **_kwargs: Any) -> InitializeResponse:
        return InitializeResponse(
            protocol_version=PROTOCOL_VERSION,
            agent_capabilities=AgentCapabilities(load_session=True),
        )

    async def authenticate(self, method_id: str, **_kwargs: Any) -> None:
        return None

    async def new_session(self, cwd: str, mcp_servers: Any = None,
                          **_kwargs: Any) -> NewSessionResponse:
        _log({"method": "session/new", "cwd": cwd, "mcp_servers": _servers(mcp_servers)})
        session_id = (f"acp-session-{secrets.token_hex(6)}"
                      if os.environ.get("CHAR_ACP_UNIQUE_SESSIONS")
                      else f"acp-session-{next(self._ids)}")
        self._mcp[session_id] = _servers(mcp_servers)
        return NewSessionResponse(session_id=session_id,
                                  config_options=self._config())

    async def load_session(self, cwd: str, session_id: str, mcp_servers: Any = None,
                           **_kwargs: Any) -> LoadSessionResponse:
        _log({"method": "session/load", "cwd": cwd, "session_id": session_id,
              "mcp_servers": _servers(mcp_servers)})
        self._mcp[session_id] = _servers(mcp_servers)
        return LoadSessionResponse(config_options=self._config())

    async def set_config_option(self, config_id: str, session_id: str, value: Any,
                                **_kwargs: Any) -> SetSessionConfigOptionResponse:
        self._options[config_id] = str(value)
        return SetSessionConfigOptionResponse(config_options=self._config())

    async def cancel(self, session_id: str, **_kwargs: Any) -> None:
        self._cancelled.setdefault(session_id, asyncio.Event()).set()

    async def _send(self, session_id: str, update: Any, pause: float = PACE) -> None:
        await self._conn.session_update(session_id=session_id, update=update)
        await asyncio.sleep(pause)

    async def _ask(self, session_id: str, tool_call_id: str) -> None:
        await self._conn.request_permission(
            session_id=session_id,
            tool_call=ToolCallUpdate(tool_call_id=tool_call_id, title="Go on writing",
                                     raw_input={"command": "fixture --go-on"}),
            options=[
                PermissionOption(option_id="allow", name="Allow once", kind="allow_once"),
                PermissionOption(option_id="reject", name="Reject", kind="reject_once"),
            ],
        )

    async def _start_tool(self, session_id: str, update: Any) -> None:
        # Keeps a tool's file write and Cleo's refresh after it in a fixed order, so the
        # snapshots see the same intermediate changes on every run.
        await self._send(session_id, update, pause=max(PACE, TOOL_PACE))

    async def prompt(self, session_id: str, prompt: list[Any], **_kwargs: Any) -> PromptResponse:
        request = _request_text(prompt)
        _log({"method": "session/prompt", "session_id": session_id,
              "text": "".join(getattr(block, "text", "") or "" for block in prompt)})
        cancelled = self._cancelled[session_id] = asyncio.Event()
        await self._send(session_id, update_agent_thought_text("Thinking about the request."))
        # A judge's message ends by asking for the verdict; other nodes only quote that line.
        judging = request.rstrip().splitlines()[-1].startswith("Call submit_workflow_verdict")
        # The round this message is for comes first; earlier rounds are quoted further down.
        round_ = re.search(r"This is round (\d+) of", request)
        revise = judging and "[[workflow-revise-once]]" in request and round_ is not None
        if judging and ("[[workflow-review]]" in request or revise):
            from fastmcp import Client
            from fastmcp.client.transports import StdioTransport

            server = next(s for s in self._mcp[session_id] if s["name"] == "cleo_memory")
            transport = StdioTransport(command=server["command"], args=server["args"],
                                       keep_alive=False)
            verdict = ({"verdict": "revise", "feedback": "Cover the empty export."}
                       if revise and round_.group(1) == "1" else
                       {"verdict": "pass", "feedback": "Reviewed via the node's MCP server."})
            async with Client(transport) as client:
                await client.call_tool("submit_workflow_verdict", verdict)
        if "[[plan]]" in request:
            await self._send(session_id, update_plan([
                plan_entry("Inspect the workspace", status="completed"),
                plan_entry("Write the answer", status="in_progress"),
            ]))
        if "[[tool]]" in request:
            await self._start_tool(session_id, start_tool_call(
                "tool-read-1", "Read README.md", kind="read", status="in_progress",
                raw_input={"path": "README.md"},
            ))
            await self._send(session_id, update_tool_call(
                "tool-read-1", status="completed",
                content=[tool_content(text_block("# Fixture workspace"))],
                raw_output={"lines": 1},
            ))
        if "[[write]]" in request:
            await self._start_tool(session_id, start_tool_call(
                "tool-write-1", "Write notes.txt", kind="edit", status="in_progress",
                raw_input={"path": "notes.txt"},
            ))
            await self._conn.write_text_file(session_id=session_id, path="notes.txt",
                                             content="scripted note\n")
            await self._send(session_id, update_tool_call(
                "tool-write-1", status="completed",
                content=[tool_diff_content("notes.txt", "scripted note\n")],
            ))
        outcome = None
        if "[[permission]]" in request:
            response = await self._conn.request_permission(
                session_id=session_id,
                tool_call=ToolCallUpdate(tool_call_id="tool-perm-1", title="Run fixture command",
                                         raw_input={"command": "fixture --check"}),
                options=[
                    PermissionOption(option_id="allow", name="Allow once", kind="allow_once"),
                    PermissionOption(option_id="reject", name="Reject", kind="reject_once"),
                ],
            )
            selected = response.outcome
            outcome = getattr(selected, "option_id", None) or getattr(selected, "outcome", None)
        if "[[live]]" in request:
            # A reply written in three steps around a tool, each step held until the user
            # answers a question about it; the second step finishes the tool.
            await self._start_tool(session_id, start_tool_call(
                "tool-live-1", "Read notes.txt", kind="read", status="in_progress",
                raw_input={"path": "notes.txt"},
            ))
            await self._send(session_id, update_agent_message_text("First half. "))
            await self._ask(session_id, "tool-live-ask-1")
            await self._send(session_id, update_agent_message_text("Second half. "),
                             pause=LIVE_PAUSE)
            await self._send(session_id, update_tool_call(
                "tool-live-1", status="completed",
                content=[tool_content(text_block("# Fixture workspace"))],
            ))
            await self._ask(session_id, "tool-live-ask-2")
            await self._send(session_id, update_agent_message_text("All done."))
            await self._ask(session_id, "tool-live-ask-3")
            return PromptResponse(stop_reason="end_turn")
        if "[[slow]]" in request:
            await self._send(session_id, update_agent_message_text("Working"))
            try:
                await asyncio.wait_for(cancelled.wait(), timeout=60)
            except TimeoutError:
                pass
            return PromptResponse(stop_reason="cancelled")
        if "[[delay]]" in request:
            await asyncio.sleep(1.5)
        if "[[refuse]]" in request:
            await self._send(session_id, update_agent_message_text("I cannot do that."))
            return PromptResponse(stop_reason="refusal")
        answer = f"ACP reply: {request}"
        if outcome is not None:
            answer += f" (permission: {outcome})"
        await self._send(session_id, update_agent_message_text(answer))
        return PromptResponse(stop_reason="end_turn")


def main() -> None:
    asyncio.run(run_agent(ScriptedAgent()))


if __name__ == "__main__":
    main()
