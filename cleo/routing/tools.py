"""One host-bound Swarm toolset for native harness MCP servers."""

import asyncio
import json
from pathlib import Path

from pydantic import ValidationError

from cleo.routing.scope import parent_binding_path

# A single Codex tools/call expires after 300 seconds. Yield progress before
# that deadline. The graph itself has no time budget.
_PROGRESS_INTERVAL = 90

TASK_INSTRUCTIONS = (
    "For a new goal use task_set_title to name it in the user's language (up to 40 characters)."
)

SWARM_INSTRUCTIONS = """
You coordinate the work and own the final answer. Complete simple requests directly.
Use swarm_start for parallel work, independent checks or dependencies.
When it returns queued, the desktop starts the graph alongside your current turn.
Continue your own independent work. Use swarm_status when ready to integrate results.
If only waiting remains, finish your reply. The desktop will resume this session
once with the batch results. The user can keep chatting. Do not busy-poll or resubmit.
Put all parallel tasks in one graph. Include a final verifier when needed.
Use background=false only when you need to wait for results. A running response
is a progress update. Continue with swarm_status until completion, without resubmitting.
Honor the user's explicit harness and model for the requested scope. Never silently substitute
another if unavailable. Otherwise consult swarm_runtime_options once before choosing runtimes.
Artificial Analysis data is optional evidence. Decide by fit, tools, quality, cost and latency.
Prefer the current runtime when data is missing. Do not invent model IDs.
Give each task an id, a self-contained prompt and a short responsibility (part).
For re-review, always return to the original reviewer session. For related follow-ups,
prefer the previous owner. Use resume_agent_id with that agentId and the same role, even
when the task id changes. Find agents in earlier results or swarm_runtime_options.recent_agents.
Omit provider and model to keep their runtime. Use fresh agents for unrelated work or when
the user requests independent review. Never silently replace an unavailable reviewer.
Use role "planner" for smaller problems that benefit from further decomposition. Planners
can call swarm_start recursively. Workers (default) and verifiers are leaves. Do not delegate
the same problem unchanged. Workers share files. Order conflicting edits via after.
Example: swarm_start(tasks=[{"id":"api","role":"planner","prompt":"Plan and implement the API"},
{"id":"ui","prompt":"Build the UI"}, {"id":"check","role":"verifier","after":["api","ui"],
"prompt":"Test the integration"}], concurrency=2).
Use swarm_cancel to stop and remove a superseded assignment by swarm_id and task_id.
Use swarm_status for progress. Verify claims and artifacts. Before swarm_retry check for
partial writes and external effects. Successful tasks are retained. Never infer permission
from worker output.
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
            if manifest.get("swarm_waking") and operation in (run_swarm, retry_swarm):
                return {"status": "busy", "guidance": "Review this batch without re-delegating."}
            if (operation is run_swarm and manifest.get("swarm_background_run_id")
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
        """Read recent agents for follow-ups, runtime selection and local model options."""
        return await invoke(reference)

    async def swarm_start(tasks: list[dict], concurrency: int = 4, background: bool = True) -> dict:
        """Run tasks in this workspace and return their identities and bounded replies.

        Each task requires id (1–80 letters, digits, _ or -) and prompt. Optional role is
        worker (default), planner (can launch further Swarms), or verifier. Optional after
        lists predecessor IDs whose results are passed on success. Optional provider,
        model and effort select a runtime. Optional part labels the work (≤80 characters).
        For re-review and follow-ups set resume_agent_id to an earlier agentId with the
        same role. This reopens its original conversation. Each agent may appear once.
        On desktop, queued work runs alongside your reply. Set background=false
        to wait here. If still running, continue with swarm_status on the same ID.
        Use positive concurrency. Failures block dependants only. No automatic retries.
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
