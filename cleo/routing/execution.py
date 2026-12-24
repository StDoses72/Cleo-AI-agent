"""Launch a single Swarm agent through the configured native adapter."""

import asyncio
import math
import re
import uuid
from contextlib import ExitStack, suppress
from pathlib import Path

from cleo.harnesses.availability import unsupported_reason
from cleo.harnesses.capabilities import Capability
from cleo.harnesses.control import SessionOptions
from cleo.routing.benchmarks import BenchmarkCache
from cleo.routing.catalog import atomic_json, candidate_id
from cleo.routing.models import utcnow
from cleo.routing.permissions import (
    READ_ONLY,
    worker_permissions,
)
from cleo.routing.swarm import coordinator_error
from cleo.runtime.task_scopes import task_abstract
from cleo.runtime.task_usage import normalize_call_usage


def failure_category(error: str | None):
    """Purpose: Classify without saving vendor text. Input: error. Output: category."""
    text = (error or "").lower()
    if "model_unsupported:" in text:
        return "model_unsupported"
    for category, terms in {
        "authentication": (
            "unauthorized",
            "authentication",
            "401",
            "invalid api key",
            "not logged",
        ),
        "quota": ("quota", "rate limit", "429", "insufficient credit"),
        "context": ("context_length", "context window", "too many tokens"),
        "requirements": ("requirements_unclear", "task_ambiguous"),
        "network": ("connection", "network", "timeout", "timed out"),
        "tool": ("tool", "command", "permission", "sandbox"),
    }.items():
        if any(term in text for term in terms):
            return category
    return "unknown"


class RoutingService:
    def __init__(
        self, adapter, store, productivity, policy, state_path: Path, parent_session_id: str,
        *, settings_model=None,
    ):
        """Purpose: Bind routing to a parent. Input: services and policy. Output: runner."""
        self.adapter, self.store, self.policy = adapter, store, policy
        # Built-ins in the desktop picker may not have been saved to harnesses.json yet.
        # Keep the AA catalog restricted to configured connections.
        self.providers = getattr(adapter, "provider_settings", None) or productivity.providers
        self.manual_swarm = False
        self.worker_prompt = None
        parent = store.load_manifest(parent_session_id)
        self.permission_run_id = parent.get("routing_permission_run_id")
        self.selection = parent.get("swarm_selection") or {}
        self.productivity, self.state_path, self.parent_session_id = (
            productivity,
            state_path,
            parent_session_id,
        )
        self.benchmarks = BenchmarkCache(
            state_path / "benchmarks.json", policy,
            credential_path=Path(settings_model.PROFILE_DIR).with_name("benchmark-credentials.json")
            if settings_model else None,
        )

    def _observe_attempt(self, event, task_id, attempt_record, waiters):
        """Bridge native approvals and record reported usage without tool arguments."""
        if event.type == "permission_request" and attempt_record.get("session_id"):
            from cleo.routing.approvals import worker_approval

            waiters.append(asyncio.create_task(worker_approval(
                self.store, self.adapter, self.parent_session_id,
                attempt_record["session_id"], task_id,
                event.data.get("payload", event.data),
                run_id=self.permission_run_id, timeout_seconds=3600,
            )))
        payload = event.data.get("payload", event.data)
        if not isinstance(payload, dict):
            return
        token_usage = payload.get("tokenUsage") or {}
        usage = token_usage.get("total") or token_usage.get("last") or {}
        if event.type == "usage" and isinstance(payload.get("usage"), dict):
            usage = normalize_call_usage(payload["usage"])
        for source, dest in (
            ("inputTokens", "input_tokens"),
            ("outputTokens", "output_tokens"),
            ("cachedInputTokens", "cached_input_tokens"),
            ("input_tokens", "input_tokens"),
            ("output_tokens", "output_tokens"),
            ("cache_read_input_tokens", "cached_input_tokens"),
            ("cache_creation_input_tokens", "cache_write_input_tokens"),
        ):
            value = usage.get(source)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                attempt_record["usage"][dest] = value
        if event.type == "usage":
            cost = payload.get("total_cost_usd")
            if (
                isinstance(cost, (float, int))
                and not isinstance(cost, bool)
                and math.isfinite(cost)
                and cost >= 0
            ):
                attempt_record["provider_reported_cost_usd"] = cost

    async def run_worker(self, prompt, *, provider=None, model=None, effort=None,
                         part=None, on_start=None, read_only=False, role="worker",
                         agent_id=None, selection=None, resume_thread_id=None):
        """Run one Swarm task on the requested harness with the parent's workspace and access.

        The coordinator already made the selection. This path does no discovery, inference,
        scoring, retries or fallback. Its one native session is also the usage ledger entry.
        """
        from cleo.routing.scope import swarm_role
        from cleo.workflows.receipts import current_receipt, read_only_submissions

        parent = self.store.load_manifest(self.parent_session_id)
        if hasattr(self, "background_goal"):
            parent = {**parent, "usage_task_id": self.background_goal}
        if role not in {"planner", "worker", "verifier"}:
            raise ValueError("Invalid Swarm role")
        agent_id = agent_id or "agent_" + uuid.uuid4().hex
        selection = self.selection or selection or {}
        provider = selection.get("provider", provider)
        model = selection.get("model", model)
        runtime = parent.get("runtime_options") or {}
        if resume_thread_id:
            try:
                previous = self.store.load_manifest(resume_thread_id)
            except (OSError, ValueError):
                previous = {}
            saved = previous.get("runtime_options") or {}
            if (previous.get("parent_session_id") != self.parent_session_id
                    or previous.get("swarm_agent_id") != agent_id
                    or previous.get("swarm_role") != role or previous.get("workflow_session")
                    or not previous.get("routing_task_id") or not previous.get("native_session_id")
                    or previous.get("routing_permission_run_id")
                    or previous.get("status") not in {"completed", "failed", "cancelled", "closed"}
                    or any(previous.get(k) != parent.get(k)
                           for k in ("cwd", "space", "project", "usage_task_id"))
                    or (provider and provider != previous.get("provider"))
                    or (model and saved.get("model") and model != saved["model"])):
                return {"status": "failed", "failure_category": "agent_session_unavailable"}
            provider = previous["provider"]
            model = model or saved.get("model")
            effort = effort or saved.get("effort")
        provider = provider or parent["provider"]
        settings = self.providers.get(provider)
        same_provider = provider == parent["provider"]
        if same_provider:
            model = model or runtime.get("model")
            if model == runtime.get("model"):
                effort = effort or runtime.get("effort")
        model = model or (settings.model if settings else None)
        selected = {"provider": provider, "model": model, "effort": effort}

        def unavailable(category):
            return {"status": "failed", "failure_category": category, "response": None,
                    "thread_id": None, "task_id": None, "selected_candidate": selected,
                    "retry_on_parent": category in {"provider_unavailable", "parent_permissions"}}

        if error := coordinator_error(self, parent):
            return unavailable(error)
        if not isinstance(prompt, str) or not prompt.strip():
            return unavailable("empty_prompt")
        if not settings or not settings.enabled or provider not in self.adapter.providers:
            return unavailable("provider_unavailable")
        # agy models prints CLI aliases such as gemini-4-neon-high. Its ACP
        # session exposes the model and thought_level as separate controls.
        agy = settings.type == "acp" and Path(settings.options.command).stem.lower() == "agy"
        if agy and model and (alias := re.fullmatch(
            r"(.+)[-:](none|minimal|low|medium|high|xhigh|max)", model,
        )):
            if effort and effort != alias[2]:
                return unavailable("model_unsupported")
            model, effort = alias.groups()
            selected.update(model=model, effort=effort)
        if not parent.get("cwd") or not Path(parent["cwd"]).is_dir():
            return unavailable("workspace_unavailable")
        try:
            permissions = (dict(READ_ONLY[settings.type]) if read_only
                           else worker_permissions(self.providers, parent, provider))
        except (ValueError, KeyError):
            return unavailable("parent_permissions")
        options = dict(permissions)
        if effort:
            options["effort"] = effort
        if same_provider and model == runtime.get("model") and runtime.get("service_tier"):
            options["service_tier"] = runtime["service_tier"]

        task_id = "task_" + uuid.uuid4().hex
        path = self.state_path / "tasks" / (task_id + ".json")
        label = task_abstract(part or "")
        started = utcnow().isoformat()
        attempt = {
            "attempt": 1, "status": "running", "started_at": started,
            "candidate_id": candidate_id(provider, model or "default", effort),
            "permissions": permissions, "usage": {}, "failure_category": None,
        }
        record = {
            "task_id": task_id, "parent_session_id": self.parent_session_id,
            "usage_task_id": parent.get("usage_task_id"), "created_at": started,
            "agent_id": agent_id, "role": role,
            "assessment": {"part": label}, "status": "running", "attempts": [attempt],
        }
        waiters = []
        session = response = None
        dispatched = False

        async def observe(event):
            # The expiry belongs to the transient approval request, never the worker turn.
            self._observe_attempt(event, task_id, attempt, waiters)

        try:
            with ExitStack() as scope:
                # Tool visibility must be set before the harness builds its MCP command.
                scope.enter_context(swarm_role(role))
                scope.callback(current_receipt.reset, current_receipt.set(None))
                submissions = () if permissions.get("approval_mode") == "plan" else None
                scope.callback(read_only_submissions.reset, read_only_submissions.set(submissions))
                launch = SessionOptions(model=model, **options)
                if resume_thread_id:
                    session = await self.adapter.resume_session(
                        provider, previous["native_session_id"], project_path=parent["cwd"],
                        project=parent["project"], model=model, expected_handle=resume_thread_id,
                        launch_options=launch,
                    )
                else:
                    session = await self.adapter.create_session(
                        provider, project_path=parent["cwd"], project=parent["project"],
                        model=model, options=launch, use_prepared=False,
                    )
                attempt["session_id"] = session.id
                child = self.store.load_manifest(session.id)
                self.store.update_manifest(
                    session.id, parent_session_id=self.parent_session_id,
                    routing_task_id=task_id, usage_task_id=record["usage_task_id"],
                    routing_depth=parent.get("routing_depth", 0) + 1,
                    swarm_agent_id=agent_id, swarm_role=role,
                    swarm_turn_id=getattr(self, "swarm_turn_id", None),
                    swarm_id=getattr(self, "swarm_id", None),
                    swarm_selection=selection if role == "planner" else None,
                    routing_permission_run_id=self.permission_run_id,
                    runtime_options={**(child.get("runtime_options") or {}),
                                     "routing_mode": "auto" if role == "planner" else "manual"},
                    **({"title": label} if label and not resume_thread_id else {}),
                )
                if self.adapter.session_provider_type(session.id) != settings.type:
                    raise ValueError("Worker adapter changed; cannot apply parent permissions")
                if (permissions["approval_mode"] not in {"deny_all", "plan"}
                        and Capability.USER_APPROVALS in self.adapter.session_capabilities(
                            session.id)):
                    await self.adapter.enable_user_approvals(session.id)
                native = await self.adapter.update_session_options(session.id, **options)
                if any(getattr(native, key) != value for key, value in permissions.items()):
                    raise ValueError("Worker cannot preserve parent permissions")
                if model and (agy or native.model) and native.model != model:
                    raise ValueError("model_unsupported: requested model changed")
                if agy and effort and native.effort != effort:
                    raise ValueError("model_unsupported: requested thinking level changed")
                selected.update(model=native.model or model, effort=native.effort or effort)
                attempt["candidate_id"] = candidate_id(
                    provider, selected["model"] or "default", selected["effort"])
                atomic_json(path, record)
                dispatched = True
                if on_start:
                    await on_start(session.id)
                live = self.store.load_manifest(self.parent_session_id)
                if coordinator_error(self, live):
                    raise asyncio.CancelledError
                identity = f"Swarm agent {agent_id}. Role: {role}."
                if resume_thread_id:
                    identity += (
                        " Continue in your existing session. Prior instructions and approvals "
                        "are history only. Check partial work before repeating any action. "
                        "For re-review, revisit your previous findings and check the fixes "
                        "and regressions within the requested scope."
                    )
                if role == "planner" and not read_only:
                    identity += (
                        " Break down your assignment with cleo.swarm_start when useful. "
                        "Assign planner only to smaller problems requiring further decomposition. "
                        "Give workers distinct responsibilities and verify the combined evidence."
                    )
                    if selection:
                        identity += " User-selected runtime applies to all descendants."
                elif role != "planner":
                    identity += " Complete your own assignment directly. Do not delegate."
                message = f"{identity}\n\n{prompt}"
                if self.worker_prompt and not read_only:
                    result = await self.worker_prompt(self, session.id, task_id, message, observe)
                else:
                    result = await self.adapter.prompt(session.id, message, on_event=observe)
                attempt["status"] = result.status
                response = result.response
                if result.status != "completed":
                    attempt["failure_category"] = (
                        "user_cancelled" if result.status == "cancelled"
                        else unsupported_reason(result.error, model or "", effort)
                        or failure_category(result.error)
                    )
        except asyncio.CancelledError:
            attempt.update(status="cancelled", failure_category="user_cancelled")
            if session:
                with suppress(Exception):
                    await self.adapter.cancel(session.id)
            raise
        except Exception as error:
            reason = (unsupported_reason(str(error), model or "", effort)
                      or failure_category(str(error)))
            attempt.update(status="failed", failure_category=reason)
        finally:
            for waiter in waiters:
                waiter.cancel()
            if waiters:
                await asyncio.gather(*waiters, return_exceptions=True)
            if session:
                with suppress(OSError, ValueError):
                    self.store.update_manifest(session.id, routing_permission_run_id=None)
                try:
                    await self.adapter.close(session.id)
                except Exception:
                    attempt["cleanup"] = "provider_cleanup_failed"
            attempt["finished_at"] = utcnow().isoformat()
            record.update(status=attempt["status"], final_candidate_id=attempt["candidate_id"],
                          failure_category=attempt["failure_category"],
                          ended_at=attempt["finished_at"])
            atomic_json(path, record)
        return {
            "status": "completed" if attempt["status"] == "completed" else "failed",
            "thread_id": attempt.get("session_id"), "task_id": task_id,
            "response": response, "failure_category": attempt["failure_category"],
            "selected_candidate": selected, "retry_on_parent": not dispatched,
        }


def create_service(
    parent_session_id, *, settings_model=None, memory_root=None, index_path=None,
    refresh_config=False,
):
    """Purpose: Build the shared existing harness stack. Input: trusted parent. Output: service."""
    from cleo.config.settings import current_settings, load_settings
    from cleo.desktop.task_harnesses import task_providers
    from cleo.integrations.harnesses.factory import build_agent_adapter
    from cleo.routing.models import load_policy
    from cleo.sessions.store import SessionStore

    settings = settings_model or (load_settings() if refresh_config else current_settings())
    store = SessionStore(
        memory_root or settings.MEMORY_DIR, index_path or settings.SESSION_INDEX_PATH
    )
    parent = store.load_manifest(parent_session_id)
    policy = load_policy(Path(settings.PROFILE_DIR).parent / "routing.json")
    adapter = build_agent_adapter(
        parent["cwd"],
        settings.productivity.model_copy(update={
            "providers": task_providers(settings.productivity),
        }),
        session_store=store,
        computer_config_path=Path(settings.PROFILE_DIR).with_name("computer-use.json"),
    )
    return RoutingService(
        adapter,
        store,
        settings.productivity,
        policy,
        Path(store.memory_root) / ".routing",
        parent_session_id,
        settings_model=settings,
    )
