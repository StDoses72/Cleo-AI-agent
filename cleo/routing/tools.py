"""Shared API-agent and harness-MCP delegation tools with host-bound parent identity."""

import json
import re
from pathlib import Path

from pydantic import ValidationError

from cleo.routing import swarm
from cleo.routing.benchmarks import match_record
from cleo.routing.execution import create_service
from cleo.routing.models import execution_mode, load_policy
from cleo.routing.scope import current_scope, parent_binding_path

SWARM_INSTRUCTIONS = """
You coordinate the work and own the final answer. Use run_swarm for work that benefits from
independent workers, parallel investigation or dependencies. Give each worker just an id and
a self-contained prompt. Use after to wait for named predecessors, part for a short visible
responsibility, and provider, model or effort only when needed. Independent workers start as
slots open. They share the workspace, so isolate edits by file or order conflicting changes.
Example: run_swarm(tasks=[{"id":"code","prompt":"Inspect implementation"},
{"id":"tests","prompt":"Check test coverage"},
{"id":"review","prompt":"Compare evidence","after":["code","tests"]}], concurrency=2).
Use swarm_status to inspect progress. Verify worker claims and artifacts. Before retry_swarm,
check unfinished work for partial writes and external effects. Successful tasks are retained.
Never infer permission from a worker reply. Complete simple requests directly.
""".strip()

ROUTING_INSTRUCTIONS = SWARM_INSTRUCTIONS + """

For a new goal use label_current_task to name the current task in the user's language
(up to 40 characters). Legacy tools list_execution_candidates, route_subtask and
delegate_subtask are for explicit routing and assessments. Swarms need no assessment,
benchmark or evaluator. Respect user choices of harness, model and permissions.
Use flag_subtask_feedback to flag rework for user review.
"""


def routing_enabled(settings_model=None):
    """Purpose: Read the user-owned switch. Input: settings. Output: enabled without network."""
    from cleo.config.settings import current_settings

    settings = settings_model or current_settings()
    policy = load_policy(Path(settings.PROFILE_DIR).parent / "routing.json")
    scope = current_scope.get()
    parent = None
    if scope:
        from cleo.sessions.store import SessionStore

        try:
            parent = SessionStore(settings.MEMORY_DIR, settings.SESSION_INDEX_PATH).load_manifest(
                scope.parent_session_id,
            )
        except (ValueError, OSError):
            return False
    return execution_mode(policy, parent) == "auto"


def tool_functions(parent_resolver, service_factory=None):
    """Purpose: Share the same tool implementations across transports. Output: plain callables."""

    async def invoke(operation, *, is_swarm=False, **kwargs):
        """Purpose: Own one adapter lifetime. Input: operation. Output: result with safe errors."""
        service = None
        try:
            try:
                parent = parent_resolver()
            except (OSError, ValueError, KeyError):
                parent = None
            if not parent:
                return {
                    "status": "unsupported",
                    "error": "No host-bound parent session; automatic routing is unavailable",
                }
            service = (service_factory or create_service)(parent)
            if is_swarm:
                manifest = service.store.load_manifest(parent)
                if (manifest.get("parent_session_id") or manifest.get("workflow_session")
                        or manifest.get("routing_task_id")
                        or (manifest.get("runtime_options") or {}).get("routing_mode") == "manual"):
                    return {"status": "routing_disabled"}
                service.swarm_enabled = True
            elif not service.policy.enabled:
                return {"status": "routing_disabled"}
            return await operation(service, **kwargs)
        except ValidationError as error:
            return {
                "status": "rejected",
                "error": ("Invalid swarm task" if is_swarm else
                          "Invalid assessment or routing policy"),
                "fields": [
                    {"field": ".".join(str(part) for part in item["loc"]), "type": item["type"]}
                    for item in error.errors(
                        include_input=False, include_context=False, include_url=False
                    )
                ],
            }
        except (ValueError, OSError, KeyError):
            return {
                "status": "rejected",
                "error": ("Check task IDs, dependencies, concurrency and swarm ownership"
                          if is_swarm else
                          "Invalid assessment, policy, parent binding or execution constraints"),
            }
        finally:
            if service is not None:
                await service.adapter.aclose()

    async def run_swarm(tasks: list[dict], concurrency: int = 4) -> dict:
        """Run a graph of workers in the current workspace, returning bounded replies.

        Each task requires id (1–80 letters, digits, _ or -) and prompt. Optional after
        lists predecessor IDs whose results are passed on success. Optional provider,
        model and effort select a runtime. Optional part labels the work (≤80 characters).
        Use a positive concurrency. Failures block dependants only. No automatic retries.
        """
        return await invoke(swarm.run_swarm, is_swarm=True, tasks=tasks, concurrency=concurrency)

    async def swarm_status(swarm_id: str) -> dict:
        """Read worker progress and bounded replies for this parent's swarm."""
        return await invoke(swarm.swarm_status, is_swarm=True, swarm_id=swarm_id)

    async def retry_swarm(swarm_id: str) -> dict:
        """Retry unfinished work only. Check for partial writes before retrying."""
        return await invoke(swarm.retry_swarm, is_swarm=True, swarm_id=swarm_id)

    async def route_subtask(
        assessment: dict, selection: dict | None = None, project_path: str = "."
    ) -> dict:
        """Recommend a child from requirements. The coordinating model remains unchanged."""

        async def preview(service):
            return (await service.preview(assessment, selection, project_path)).model_dump(
                mode="json"
            )

        return await invoke(preview)

    async def delegate_subtask(
        prompt: str, assessment: dict, selection: dict | None = None, project_path: str = ".",
        recommendation: dict | None = None,
        handoff: dict | None = None,
    ) -> dict:
        """Execute a decomposed subtask. Main agent owns acceptance and the final reply."""

        async def execute(service):
            if handoff is not None:
                return await service.delegate(prompt, assessment, selection, project_path,
                                              recommendation=recommendation, handoff=handoff)
            if recommendation is None:
                return await service.delegate(prompt, assessment, selection, project_path)
            return await service.delegate(
                prompt, assessment, selection, project_path, recommendation=recommendation,
            )

        return await invoke(execute)

    async def list_execution_candidates(refresh: bool = False) -> dict:
        """List configured harness/model/effort combinations without paid model turns."""

        async def listing(service):
            from cleo.routing.context import reference_records
            from cleo.routing.models import TaskAssessment

            root = service._project(".")
            candidates = await service.catalog.list(str(root), refresh=refresh)
            context = await service.routing_context(TaskAssessment(
                task_type="analysis", complexity="unknown", failure_impact="low",
                acceptance_criteria=["Coordinator defines acceptance for each subtask"],
            ), service._constrain_parent(candidates), root)
            view = service.benchmarks.read()
            entries = []
            for candidate in candidates:
                record, status = match_record(candidate, view.snapshot)
                grade, references, _ = reference_records(candidate, view.snapshot)
                entries.append(
                    {
                        **candidate.model_dump(mode="json"),
                        "benchmark": {
                            "match": status,
                            "record": record.model_dump(mode="json") if record else None,
                            "reference_grade": grade,
                            "references": [item.model_dump(mode="json") for item in references],
                        },
                    }
                )
            return {
                "candidates": entries,
                "rankings": context["rankings"],
                "benchmark": {
                    "source": view.snapshot.source if view.snapshot else None,
                    "retrieved_at": view.snapshot.retrieved_at.isoformat()
                    if view.snapshot
                    else None,
                    "stale": view.stale,
                    "error": view.error,
                },
            }

        return await invoke(listing)

    async def subtask_status(task_id: str) -> dict:
        """Read this parent's attempts. Completed and accepted are separate states."""

        async def status(service):
            if not re.fullmatch(r"task_[0-9a-f]{32}", task_id):
                raise ValueError("Invalid task ID")
            record = json.loads(
                (service.state_path / "tasks" / (task_id + ".json")).read_text(encoding="utf-8")
            )
            if record["parent_session_id"] != service.parent_session_id:
                raise ValueError("Task belongs to another parent")
            return record

        return await invoke(status)

    async def flag_subtask_feedback(task_id: str) -> dict:
        """Flag rework for user attribution. Repeated flags remain one pending episode."""

        async def flag(service):
            if not re.fullmatch(r"task_[0-9a-f]{32}", task_id):
                raise ValueError("Invalid task ID")
            record = json.loads((service.state_path / "tasks" / f"{task_id}.json").read_text(
                encoding="utf-8",
            ))
            if record["parent_session_id"] != service.parent_session_id:
                raise ValueError("Task belongs to another parent")
            previous = service.feedback.read(task_id)
            if previous:
                return previous
            return service.feedback.submit(record, {
                "task_id": task_id, "outcome": "unknown", "attribution": "unknown",
            }, source="coordinator")

        return await invoke(flag)

    async def label_current_task(title: str) -> dict:
        """Supply a short semantic title for the host's current goal during normal work."""
        service = None
        try:
            parent = parent_resolver()
            if not parent:
                return {"status": "unsupported"}
            service = (service_factory or create_service)(parent)
            from cleo.runtime.task_tracking import label_task

            return label_task(service.store, parent, title)
        except (ValueError, OSError, KeyError):
            return {"status": "rejected"}
        finally:
            if service is not None:
                await service.adapter.aclose()

    return (route_subtask, delegate_subtask, list_execution_candidates,
            subtask_status, flag_subtask_feedback, run_swarm, swarm_status, retry_swarm,
            label_current_task)


def create_routing_tools():
    """Purpose: Bind LangChain tools to the active host context. Input: none. Output: tool tuple."""
    from langchain.tools import tool

    return tuple(
        tool(function)
        for function in tool_functions(
            lambda: current_scope.get().parent_session_id if current_scope.get() else None
        )
    )


def register_mcp_tools(server, memory_root, parent_key, index_path=None):
    """Register delegation and swarm tools on the host's MCP server."""
    _register(server, memory_root, parent_key, index_path, swarm_only=False)


def register_swarm_tools(server, memory_root, parent_key, index_path=None):
    """Register only swarm tools when traditional routing is disabled."""
    _register(server, memory_root, parent_key, index_path, swarm_only=True)


def _register(server, memory_root, parent_key, index_path, *, swarm_only):

    def resolve():
        """Purpose: Resolve host identity. Input: none. Output: parent without model input."""
        payload = json.loads(
            parent_binding_path(Path(memory_root), parent_key).read_text(encoding="utf-8")
        )
        return payload["session_id"]

    for function in tool_functions(
        resolve,
        lambda parent: create_service(
            parent, memory_root=memory_root, index_path=index_path, refresh_config=True,
        ),
    ):
        if not swarm_only or function.__name__ in {"run_swarm", "swarm_status", "retry_swarm"}:
            server.tool(name=function.__name__)(function)


async def maybe_route_codex(
    prompt, project_path, model, assessment=None, provider=None, candidate_id=None
):
    """Purpose: Gate legacy delegation on user policy. Output: routed result or None."""
    if not routing_enabled():
        if provider not in (None, "codex") or candidate_id is not None:
            return {
                "status": "rejected",
                "error": "Automatic routing is disabled; the legacy tool supports Codex/model only",
            }
        return None
    if assessment is None:
        return {
            "status": "assessment_required",
            "error": "Provide a subtask assessment; keep the parent as coordinator",
        }
    selection = {
        key: value
        for key, value in {
            "model": model,
            "provider": provider,
            "candidate_id": candidate_id,
        }.items()
        if value is not None
    }
    delegate = tool_functions(
        lambda: current_scope.get().parent_session_id if current_scope.get() else None
    )[1]
    return await delegate(prompt, assessment, selection, project_path)
