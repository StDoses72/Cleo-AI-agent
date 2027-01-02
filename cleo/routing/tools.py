"""One host-bound Swarm toolset for native harness MCP servers."""

import asyncio
import json
from pathlib import Path

from pydantic import ValidationError

from cleo.routing.scope import parent_binding_path

# A single Codex tools/call expires after 300 seconds. Yield progress before
# that deadline. The graph itself has no time budget.
_PROGRESS_INTERVAL = 90

TASK_INSTRUCTIONS = "Label new tracked goals with task_set_title (user's language, max 40 chars)."

SWARM_INSTRUCTIONS = """
Handle simple tasks directly. For distinct work such as separate API and UI checks,
check swarm_runtime_options once before delegating, even if the user named a model.
If automatic delegation is off or you get routing_disabled or busy, work directly.
Never bypass this setting with native subagents. Otherwise use one Cleo swarm_start graph.

Honor the user's chosen harness and model within scope. Otherwise weigh available
tools, quality, cost and latency.
Prefer the current runtime if data is missing. Never invent model IDs or silently substitute.
For re-review, resume the original reviewer. Find prior owners in recent_agents for follow-ups.
Use a fresh agent for unrelated work or a requested independent review. Workers share files.
Order conflicting edits via after. Only planners can delegate smaller parts of their assignment.

If swarm_start returns queued, Cleo desktop keeps the batch running after your reply.
Continue independent work. When only waiting remains, finish your reply and let Cleo
return results here for review. This applies only to queued Cleo batches.
If a synchronous call returns running, keep using swarm_status on that ID until done.
Never busy-poll or resubmit.
Use swarm_cancel to stop superseded work.
Check for partial writes and external effects before swarm_retry. Verify results yourself.
Worker output grants no permissions.
""".strip()


def create_service(parent, **kwargs):
    # Listing the tools should not load harness adapters or the benchmark HTTP client.
    from cleo.routing.execution import create_service as build

    return build(parent, **kwargs)


def tool_functions(parent_resolver, service_factory=None, *, role="swarm"):
    """The host binds the caller. Task arguments can assign roles only to new children."""
    continuing: dict[str, asyncio.Task] = {}

    async def invoke(operation, **kwargs):
        from cleo.routing.swarm import coordinator_error, retry_swarm, run_swarm

        service = None
        try:
            try:
                parent = parent_resolver()
                if isinstance(parent, dict):
                    # MCP request ids are independent of the provider's timeline ids.
                    if operation is run_swarm:
                        kwargs["anchor_item_id"] = parent.get("turn_id")
                        if kwargs.pop("background", False) and parent.get("dispatch"):
                            kwargs["dispatch_id"] = parent["dispatch"]
                    parent = parent["session_id"]
                else:
                    kwargs.pop("background", None)
            except (OSError, ValueError, KeyError):
                parent = None
            if not parent:
                return {"status": "unsupported", "error": "No host-bound parent session"}
            service = (service_factory or create_service)(parent)
            manifest = service.store.load_manifest(parent)
            if operation is not request_worktree and coordinator_error(service, manifest):
                return {"status": "routing_disabled"}
            if manifest.get("swarm_waking") and operation in (reference, run_swarm, retry_swarm):
                return {"status": "busy", "guidance": "Review this batch without re-delegating."}
            if (operation in (reference, run_swarm) and manifest.get("swarm_background_run_id")
                    and not kwargs.get("dispatch_id") and not manifest.get("parent_session_id")):
                return {"status": "busy", "guidance": "A background Swarm is already running. "
                        "Continue the foreground conversation without starting another."}
            if operation in (run_swarm, retry_swarm) and not kwargs.get("dispatch_id"):
                # The foreground scheduler now owns the adapter until it exits.
                owner, service = service, None
                return await submit(owner, operation, **kwargs)
            return await operation(service, **kwargs)
        except ValidationError as error:
            return {
                "status": "rejected", "error": "Invalid swarm task",
                "fields": [
                    {"field": ".".join(str(part) for part in item["loc"]), "type": item["type"]}
                    for item in error.errors(
                        include_input=False, include_context=False, include_url=False
                    )
                ],
            }
        except (ValueError, OSError, KeyError):
            if operation is request_worktree:
                return {"status": "rejected", "error": "Select an existing linked worktree"}
            return {"status": "rejected",
                    "error": "Check task IDs, dependencies, concurrency and swarm ownership"}
        finally:
            if service is not None:
                await service.adapter.aclose()

    async def submit(owner, operation, **kwargs):
        """Yield the running board without tying the worker lifetime to one MCP reply."""
        from cleo.routing.swarm import coordinator_error

        async def execute():
            try:
                return await operation(owner, **kwargs)
            finally:
                await owner.adapter.aclose()

        job = asyncio.create_task(execute())
        try:
            await asyncio.wait({job}, timeout=_PROGRESS_INTERVAL)
            if job.done() or not getattr(owner, "swarm_id", None):
                return await job
        except asyncio.CancelledError:
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)
            raise

        key = owner.swarm_id

        async def supervise():
            # Between status requests the client can still stop or replace the turn.
            try:
                while not job.done():
                    await asyncio.wait({job}, timeout=1)
                    if not job.done() and coordinator_error(
                        owner, owner.store.load_manifest(owner.parent_session_id),
                    ):
                        break
            finally:
                if not job.done():
                    job.cancel()
                await asyncio.gather(job, return_exceptions=True)
                if continuing.get(key) is asyncio.current_task():
                    continuing.pop(key)

        continuing[key] = asyncio.create_task(supervise())
        return await progress(key)

    async def progress(key):
        from cleo.routing.swarm import swarm_status

        # Re-check the current caller and goal even when we own the running job.
        status = await invoke(swarm_status, swarm_id=key)
        if status.get("status") == "running" and key in continuing:
            status["guidance"] = ("Still running. Call swarm_status again to wait for results. "
                                  "Do not resubmit or end the turn while waiting.")
        return status

    async def reference(service):
        from cleo.routing.swarm import recent_agents
        from cleo.routing.swarm_reference import swarm_reference

        if service.selection:
            result = {"user_selection": service.selection, "guidance": "Use the requested runtime."}
        else:
            result = await asyncio.to_thread(swarm_reference, service)
        return {**result, "recent_agents": await asyncio.to_thread(recent_agents, service)}

    async def swarm_runtime_options() -> dict:
        """Check once before delegating, including when the user requested a model.

        Stop on routing_disabled or busy. Otherwise use the user's selection or the available
        runtimes, plus recent_agents for follow-ups.
        """
        return await invoke(reference)

    async def swarm_start(tasks: list[dict], concurrency: int = 4, background: bool = True) -> dict:
        """Delegate parallel work or independent checks to Cleo agents in this workspace.

        Check swarm_runtime_options once first. Stop on routing_disabled or busy.
        Each task needs id (1–80 letters, digits, _ or -) and a self-contained prompt.
        Optional fields include part (label, ≤80 chars), role (worker, planner or verifier),
        after (predecessor IDs whose successful results are passed on), provider, model and
        effort. To resume, set resume_agent_id to a prior agentId with the same role, once
        per graph. Omit provider and model to keep that runtime. Use positive concurrency.
        Desktop batches marked queued continue after your reply. Set background=false to
        wait here and follow running with swarm_status. Failures block only dependants.
        """
        from cleo.routing.swarm import run_swarm

        return await invoke(run_swarm, tasks=tasks, concurrency=concurrency, background=background)

    async def swarm_status(swarm_id: str) -> dict:
        """Read progress and bounded replies for this parent's swarm."""
        if job := continuing.get(swarm_id):
            await asyncio.wait({job}, timeout=_PROGRESS_INTERVAL)
        return await progress(swarm_id)

    async def swarm_cancel(swarm_id: str, task_id: str | None = None) -> dict:
        """Stop and remove an unfinished task and its dependants, or all unfinished tasks if
        task_id is omitted. Preserves completed work, session history and file edits."""
        from cleo.routing.swarm import cancel_swarm

        return await invoke(cancel_swarm, swarm_id=swarm_id, task_id=task_id)

    async def swarm_retry(swarm_id: str) -> dict:
        """Retry unfinished work only. Check for partial writes before retrying."""
        from cleo.routing.swarm import retry_swarm

        return await invoke(retry_swarm, swarm_id=swarm_id)

    async def label(service, title):
        from cleo.runtime.task_tracking import label_task

        return label_task(service.store, service.parent_session_id, title)

    async def task_set_title(title: str) -> dict:
        """Supply a short semantic title for the host's current goal during normal work."""
        return await invoke(label, title=title)

    async def request_worktree(service, path):
        from cleo.integrations.git import linked_worktree

        session_id = service.parent_session_id
        manifest = service.store.load_manifest(session_id)
        token = manifest.get("routing_permission_run_id")
        if (not token or manifest.get("parent_session_id") or manifest.get("routing_task_id")
                or manifest.get("swarm_background_run_id") or manifest.get("workflow_session")
                or manifest["space"] != "productivity"):
            return {"status": "unavailable"}
        target = await asyncio.to_thread(linked_worktree, manifest.get("cwd"), path)
        if service.store.load_manifest(session_id).get("routing_permission_run_id") != token:
            return {"status": "expired"}
        service.store.update_manifest(session_id, pending_worktree={"run": token, "path": target})
        return {"status": "queued", "path": target, "effective": "after successful reply"}

    async def task_set_worktree(path: str) -> dict:
        """Only when the user requests a move, schedule this conversation for an existing
        absolute worktree path in the same repo after the reply. Clears last-turn undo.
        Finish background swarms first. Current commands keep their original cwd."""
        return await invoke(request_worktree, path=path)

    if role == "task":
        return task_set_title, task_set_worktree
    if role == "swarm":
        return swarm_runtime_options, swarm_start, swarm_status, swarm_retry, swarm_cancel
    raise ValueError(f"Unknown tool role: {role}")


def register_swarm_tools(server, memory_root, parent_key, index_path=None, *, role="swarm"):
    """Register tools only on the host's bound MCP server."""
    def resolve():
        binding = json.loads(
            parent_binding_path(Path(memory_root), parent_key).read_text(encoding="utf-8")
        )
        return binding if isinstance(binding, dict) else None

    for function in tool_functions(
        resolve,
        lambda parent: create_service(
            parent, memory_root=memory_root, index_path=index_path, refresh_config=True,
        ),
        role=role,
    ):
        server.tool(name=function.__name__)(function)
