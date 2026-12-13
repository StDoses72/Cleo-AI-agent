"""Steps around a turn that are not part of running the agent itself.

``stream_turn`` runs every ``TurnHook`` in two phases:

- ``check`` before the run is reserved; a hook rejects a turn by raising;
- ``prepare`` after the thread is activated; a hook may rewrite the prompt (``/computeruse``,
  local skills) or report that it handled the turn by returning False.

``timed_reply`` wraps each agent run with the reply timing record and observes its events.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cleo.i18n import tr, tr_all

Emit = Callable[[dict[str, Any]], Awaitable[None]]

@dataclass(slots=True)
class TurnRequest:
    manifest: dict[str, Any]
    prompt: str
    emit: Emit
    # What the timeline shows when the prompt sent to the agent is generated.
    display_prompt: str | None = None


class TurnHook:
    def check(self, request: TurnRequest) -> None:
        """Purpose: Reject a turn before it starts by raising. Output: None."""

    async def prepare(self, request: TurnRequest) -> bool:
        """Purpose: Adjust the turn. Output: False when the hook handled the turn itself."""
        return True


class ComputerUseHook(TurnHook):
    """Turn ``/computeruse <task>`` into instructions for the computer tools."""

    def __init__(
        self, expand: Callable[[dict[str, Any], str, Emit], Awaitable[str | None]],
    ) -> None:
        self._expand = expand

    async def prepare(self, request: TurnRequest) -> bool:
        if request.prompt.split(maxsplit=1)[0] != "/computeruse":
            return True
        request.display_prompt = (
            "Computer use：" + request.prompt.removeprefix("/computeruse").strip()
        )
        prompt = await self._expand(request.manifest, request.prompt, request.emit)
        if prompt is None:
            return False
        request.prompt = prompt
        return True


class WorkflowAuthor(TurnHook):
    """Turn ``/create-workflow <needs>`` into the request for a workflow (ADR 0021). The reply
    is an ordinary one; the turn reads the workflow out of it afterwards."""

    COMMAND = "/create-workflow"

    def __init__(self, harnesses: Callable[[], list[str]], store: Any) -> None:
        self._harnesses = harnesses
        self._store = store

    async def prepare(self, request: TurnRequest) -> bool:
        if (request.manifest["space"] == "productivity"
                and request.prompt.split(maxsplit=1)[0] == self.COMMAND):
            from cleo.workflows.authoring import workflow_request

            needs = request.prompt.removeprefix(self.COMMAND).strip()
            if needs.split(maxsplit=1)[:1] == ["@examples"]:
                from cleo.desktop.workflow_examples import example_request

                parts = needs.split(maxsplit=2)
                ids = parts[1].split(",") if len(parts) > 1 else []
                if request.manifest["id"] in ids:
                    raise ValueError(tr("workflows.examples_invalid"))
                intent = parts[2] if len(parts) > 2 else ""
                request.prompt = await asyncio.to_thread(
                    example_request, self._store, request.manifest["project"], ids,
                    intent, self._harnesses(),
                )
                request.display_prompt = tr("workflows.from_examples", p0=len(ids))
                if intent:
                    request.display_prompt += "\n" + intent
            else:
                request.display_prompt = request.prompt
                request.prompt = workflow_request(needs, self._harnesses())
        return True


class SkillExpander(TurnHook):
    """Replace ``/<skill>`` with the instructions of a local skill of the task's harness."""

    def __init__(self, skills: Callable[[dict[str, Any]], Any]) -> None:
        self._skills = skills

    async def prepare(self, request: TurnRequest) -> bool:
        if request.prompt.startswith("/"):
            command = request.prompt.split()[0]
            skill = next((skill for skill in self._skills(request.manifest)
                          if skill.command == command), None)
            if skill is not None:
                request.prompt = skill.expand(request.prompt)
        return True


GENERIC_TOOL = "tool"


def tool_label(item: dict[str, Any]) -> str:
    """Purpose: Name a tool in the timing panel. Input: a timeline tool item.
    Output: its name; for a tool the harness did not name, the first line of its command (#163)."""
    name = str(item.get("name") or "").strip()
    if name and name != GENERIC_TOOL:
        return name
    command = next((line.strip() for line in str(item.get("command") or "").splitlines()
                    if line.strip()), "")
    return f"{GENERIC_TOOL} · {command[:60]}" if command else GENERIC_TOOL


@asynccontextmanager
async def timed_reply(
    memory_dir: Path | str, manifest: dict[str, Any], emit: Emit, forward: Emit,
    *, client: dict[str, Any] | None = None,
) -> AsyncIterator[Emit]:
    """Purpose: Record one agent run as a ``reply`` timing and observe its events.

    Input: Memory directory, session manifest, the client sink (for ``timing`` events) and
    where to forward the run's events. Output: The event sink to give the agent run; it
    tracks tool, approval and question phases before forwarding each event.
    """
    from cleo.runtime.timing import measure

    async def timing_event(summary):
        await emit({"type": "timing", "timing": summary})

    async with measure(
        memory_dir, session_id=manifest["id"], space=manifest["space"],
        project=manifest["project"], kind="reply", emit=timing_event,
    ) as timing:
        if client is not None:
            # What the window spent before the backend took the send, and the backend before
            # this timing began; marks then also count from the click (``fromClick``, #183).
            client = dict(client)
            entry = client.pop("entryPerf", None)
            before = max(0.0, (timing.started - entry) * 1000) if entry is not None else 0.0
            client["backendBeforeTimingMs"] = round(before, 1)
            timing.summary["client"] = client
            timing.lead_ms = client["leadMs"] + before
        timing.phase(tr_all("turn_hooks.prepare_context_and_task"))
        timing.unavailable(tr_all("turn_hooks.internal_model_service_stage"))
        observed: dict[str, Any] = {}
        names: dict[str, str] = {}

        async def timed_event(event):
            if event["type"] == "turn-started":
                timing.summary["turnId"] = event["item"]["id"]
            elif event["type"] == "error":
                timing.fail(event.get("message") or "")
            elif event["type"] == "upsert-item" and event["item"]["type"] == "tool":
                item = event["item"]
                key = item["id"]
                named = tool_label(item)
                if item["status"] == "running" and key not in observed:
                    names[key] = named
                    observed[key] = timing.start(named, category="tool")
                elif item["status"] in {"done", "error"}:
                    # A result can name a tool its start did not.
                    if (key in observed and named != names.get(key)
                            and named.split(" · ")[0] != GENERIC_TOOL):
                        timing.relabel(observed[key], named)
                    timing.end(observed.get(key),
                               "failed" if item["status"] == "error" else "completed")
            elif event["type"] in {"approval-request", "question-request"}:
                request = event["request"]
                key = event["type"].split("-")[0] + request["id"]
                if key not in observed:
                    observed[key] = timing.start(
                        tr_all("turn_hooks.awaiting_approval")
                        if event["type"] == "approval-request"
                        else tr_all("turn_hooks.waiting_for_an_answer"),
                        category="wait",
                    )
            elif event["type"] in {"approval-resolved", "question-resolved"}:
                result = event.get("response") or event["request"]
                timing.end(observed.get(event["type"].split("-")[0] + result["id"]))
            await forward(event)

        yield timed_event
