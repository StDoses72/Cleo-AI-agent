"""Application service for provider-neutral session orchestration."""

from __future__ import annotations

import asyncio
import os
import secrets
from collections.abc import Awaitable, Callable
from contextlib import nullcontext, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cleo.harnesses.availability import availability_store, observed_turn, provider_scope
from cleo.harnesses.capabilities import Capability, capabilities_of
from cleo.harnesses.context import (
    HANDOFF_TURN_BYTES,
    ContextBinding,
    ConversationContext,
)
from cleo.harnesses.control import (
    HarnessAccount,
    HarnessModel,
    NativeSessionDetail,
    NativeSessionPage,
    SessionOptions,
)
from cleo.harnesses.events import event_payload
from cleo.harnesses.handoff import (
    DELIVERED_EVENT,
    SWITCH_EVENT,
    checked_history,
    pending_handoff,
)
from cleo.harnesses.models import (
    AgentEvent,
    AgentResult,
    AgentSession,
    EventCallback,
    emit_event,
)
from cleo.harnesses.provider import (
    AgentProvider,
    NativeSessionNotFoundError,
    ProviderSession,
    SubmissionUncertainError,
)
from cleo.i18n import tr, tr_all
from cleo.routing.scope import bind_parent, current_swarm_role, stored_swarm_role, swarm_role
from cleo.runtime.usage import RateLimitWindowUsage
from cleo.sessions.archive import set_archived
from cleo.sessions.ports import SessionRepository

# Streamed reply text is shown at once and reaches the session log this often at most: an
# append also rewrites the manifest and the index, which is slower than deltas arrive.
STREAMED_TEXT_SAVE_SECONDS = 0.25
# Settled delivery records kept per task (#210); one still being checked is always kept.
SETTLED_DELIVERY_RECORDS = 100


def settled_tail(records: dict[str, Any], unknown: Any = None) -> dict[str, Any]:
    """Purpose: Bound a task's delivery records without losing one that is still unknown.

    Input: records, oldest first, and ``unknown(key, value)`` telling which are unsettled (by
    default a ``{"state": "unknown"}`` value). Output: the unsettled ones and the newest
    settled ones, in their order.
    """
    unknown = unknown or (lambda _key, value: value.get("state") == "unknown")
    settled = [key for key, value in records.items() if not unknown(key, value)]
    dropped = set(settled[:max(0, len(settled) - SETTLED_DELIVERY_RECORDS)])
    return {key: value for key, value in records.items() if key not in dropped}


@dataclass(slots=True)
class _SessionRoute:
    """内部路由项: 把对外 session handle 映射到 provider 侧会话。"""

    provider: AgentProvider
    provider_session_id: str
    project_path: str
    native_session_id: str | None
    project: str
    handoff: str = ""
    handoff_id: str | None = None
    context_binding: ContextBinding | None = None


# A native session opened ahead of a new task is kept this long, and only this many at once:
# each may hold a harness process and its tool servers.
PREPARED_SESSION_SECONDS = 600.0
PREPARED_SESSION_LIMIT = 2


@dataclass(slots=True)
class _PreparedSession:
    """A native session opened for a task not created yet (#183).

    ``key`` holds every argument the opening depended on, so it is handed only to a
    ``create_session`` that would have opened the same session.
    """

    key: tuple
    implementation: AgentProvider
    opening: asyncio.Task[ProviderSession]


class AgentService:
    """Coordinate harness sessions through provider and persistence ports."""

    def __init__(
        self,
        project_root: str | Path,
        *,
        session_store: SessionRepository,
        space: str = "productivity",
        owner_type: str = "agent",
    ) -> None:
        """Use caller-supplied persistence; never construct infrastructure here."""
        self._project_root = Path(project_root).expanduser().resolve()
        if not self._project_root.is_dir():
            raise ValueError(f"Project root does not exist: {self._project_root}")
        self._providers: dict[str, AgentProvider] = {}
        self._sessions: dict[str, _SessionRoute] = {}
        self._store = session_store
        self._session_locks: dict[str, asyncio.Lock] = {}
        self._sync_locks: dict[str, asyncio.Lock] = {}
        self._space = space
        self._owner_type = owner_type
        self._context = ConversationContext(session_store)
        self._prepared: list[_PreparedSession] = []
        self._releasing: set[asyncio.Task[None]] = set()

    def _context_lease(self, session_id):
        return (
            self._context.lease(session_id)
            if hasattr(self._store, "memory_root")
            else nullcontext()
        )

    @property
    def providers(self) -> tuple[str, ...]:
        """Return registered provider names in registration order."""
        return tuple(self._providers)

    def register(self, provider: AgentProvider, *, replace: bool = False) -> None:
        """注册一个 provider,重名抛 ValueError。

        ``replace=True`` swaps the instance new sessions use; live sessions keep the
        provider they were created with until they close.
        """
        if provider.name in self._providers and not replace:
            raise ValueError(f"Provider already registered: {provider.name}")
        self._providers[provider.name] = provider

    def unregister(self, name: str) -> None:
        """Stop offering a provider to new sessions; live sessions are unaffected."""
        self._providers.pop(name, None)

    def provider_control(self, name: str) -> AgentProvider:
        """Return a provider so richer clients can inspect optional capabilities."""
        return self._provider(name)

    async def create_session(
        self,
        provider: str,
        project_path: str = ".",
        model: str | None = None,
        project: str | None = None,
        *,
        options: SessionOptions | None = None,
        use_prepared: bool = True,
    ) -> AgentSession:
        """在指定 provider 上创建新会话并登记路由与持久化 manifest。

        ``options`` are the options the caller is about to apply; a provider that fixes some
        of them at launch (Claude's effort) starts with them instead of restarting later.
        Set ``use_prepared=False`` when the launch needs tools scoped to this call.
        """
        implementation = self._provider(provider)
        resolved_path = self._project_directory(project_path)
        session = None
        prepared = None
        if use_prepared:
            prepared = self._take_prepared(
                self._prepared_key(provider, implementation, resolved_path, model, options)
            )
        if prepared is not None:
            try:
                session = await prepared.opening
            except Exception:
                session = None  # Opened ahead and failed: open it now, as without one.
        if session is None:
            session = await self._open_session(implementation, resolved_path, model, options)
        return self._add_route(
            implementation,
            session.id,
            resolved_path,
            session.native_id,
            project=project,
        )

    async def prepare_session(
        self,
        provider: str,
        project_path: str = ".",
        model: str | None = None,
        *,
        options: SessionOptions | None = None,
    ) -> bool:
        """Purpose: Open a new task's native session before the task is created (#183).

        Input: The arguments the coming ``create_session`` will receive. Output: True once a
        matching session is open, False when one was already open or opening. Nothing is
        persisted: the session becomes a task only when ``create_session`` takes it, and is
        closed when it is not taken in time or other arguments push it out.
        """
        implementation = self._provider(provider)
        resolved_path = self._project_directory(project_path)
        key = self._prepared_key(provider, implementation, resolved_path, model, options)
        known = next((item for item in self._prepared if item.key == key), None)
        if known is not None:
            await asyncio.shield(known.opening)
            return False
        prepared = _PreparedSession(key, implementation, asyncio.create_task(
            self._open_session(implementation, resolved_path, model, options)))
        self._prepared.append(prepared)
        # The draft changed: what was opened for the earlier one is the first to go.
        while len(self._prepared) > PREPARED_SESSION_LIMIT:
            self._release_prepared(self._prepared.pop(0))
        def forget_failed(opening: asyncio.Task[ProviderSession]) -> None:
            # A failed opening holds nothing; a caller that gave up waiting leaves it running.
            if (opening.cancelled() or opening.exception() is not None) \
                    and prepared in self._prepared:
                self._prepared.remove(prepared)

        prepared.opening.add_done_callback(forget_failed)
        asyncio.get_running_loop().call_later(
            PREPARED_SESSION_SECONDS, self._expire_prepared, prepared)
        await asyncio.shield(prepared.opening)
        return True

    async def release_prepared_sessions(self) -> None:
        """Close every session opened ahead and not taken by a task."""
        while self._prepared:
            self._release_prepared(self._prepared.pop())
        if self._releasing:
            await asyncio.gather(*tuple(self._releasing), return_exceptions=True)

    async def _open_session(self, implementation, resolved_path, model, options) -> ProviderSession:
        launch = self._launch_arguments(implementation.create_session, options)
        return await observed_turn(
            availability_store(self, self._project_root / "memory/.routing"),
            provider_scope(implementation), model, None,
            lambda: implementation.create_session(resolved_path, model, **launch),
        )

    @staticmethod
    def _prepared_key(provider, implementation, resolved_path, model, options) -> tuple:
        # The instance counts too: a provider replaced since (new settings) opens differently.
        return (provider, id(implementation), resolved_path, model, current_swarm_role.get(),
                tuple(sorted(options.as_dict().items())) if options is not None else None)

    def _take_prepared(self, key: tuple) -> _PreparedSession | None:
        for prepared in self._prepared:
            if prepared.key == key:
                self._prepared.remove(prepared)
                return prepared
        return None

    def _expire_prepared(self, prepared: _PreparedSession) -> None:
        if prepared in self._prepared:
            self._prepared.remove(prepared)
            self._release_prepared(prepared)

    def _release_prepared(self, prepared: _PreparedSession) -> None:
        """Close a session opened ahead once its opening ends; nothing else holds it."""
        async def release() -> None:
            try:
                session = await prepared.opening
            except BaseException:
                return
            with suppress(Exception):
                await prepared.implementation.close(session.id)

        task = asyncio.create_task(release())
        self._releasing.add(task)
        task.add_done_callback(self._releasing.discard)

    async def resume_session(
        self,
        provider: str,
        native_session_id: str,
        project_path: str = ".",
        model: str | None = None,
        project: str | None = None,
        *,
        expected_handle: str | None = None,
        launch_options: SessionOptions | None = None,
    ) -> AgentSession:
        """Purpose: Resume a task, reconnecting a confirmed missing empty native draft.

        Input: Provider identity, saved native ID and optional runtime overrides.
        Output: The original Cleo handle and options; nonempty history is never discarded.
        """
        implementation = self._provider(provider)
        resolved_path = self._project_directory(project_path)
        stored = self._store.find_by_native_session(
            provider=provider,
            native_session_id=native_session_id,
            space=self._space,
        )
        if stored and stored["status"] == "archived":
            raise ValueError(tr("service.restore_before_opening"))
        stored_handle = (stored or {}).get("id")
        if expected_handle is not None and stored_handle != expected_handle:
            raise ValueError("Native session no longer belongs to the requested task")
        if stored_handle in self._sessions:
            raise ValueError(f"Session {stored_handle} is already active.")
        saved_options = launch_options or self._saved_session_options(stored_handle)
        role = stored_swarm_role(stored or {})
        selected_model = model
        if selected_model is None and saved_options is not None:
            selected_model = saved_options.model
        try:
            binding = None
            if stored_handle:
                for event in reversed(self._store.read_events(stored_handle)):
                    payload = (event.get("data") or {}).get("payload") or {}
                    if (
                        event.get("actor") == "system"
                        and isinstance(payload, dict)
                        and payload.get("context_version") == 1
                        and payload.get("snapshot_id")
                    ):
                        binding = ContextBinding(stored_handle, payload["snapshot_id"])
                        break
            resume_context = getattr(implementation, "resume_context_session", None)
            if binding:
                self._context.load(binding)
            with swarm_role(role):
                session = await (
                    resume_context(
                        native_session_id,
                        resolved_path,
                        selected_model,
                        binding,
                    )
                    if binding and callable(resume_context)
                    else implementation.resume_session(
                        self._required_text(native_session_id, "native_session_id"),
                        resolved_path,
                        selected_model,
                        **self._launch_arguments(implementation.resume_session, saved_options),
                    )
                )
        except NativeSessionNotFoundError:
            # A thread created but never used may not have a rollout on disk. Only
            # reconnect an empty local task; failures to read history stay failures.
            if not stored_handle or expected_handle is not None:
                raise
            events = self._store.read_events(stored_handle)
            manifest = self._store.load_manifest(stored_handle)
            if (
                not events
                or len(events) != manifest.get("last_event_seq")
                or any(
                    # Moving, archiving and restoring a draft add no conversation.
                    event.get("type") not in {
                        "session_created", "session_closed", "session_project_moved",
                        "session_archived", "session_unarchived",
                    }
                    for event in events
                )
            ):
                raise
            # Opened with the task's saved options, like the resume it replaces (#183).
            with swarm_role(role):
                session = await implementation.create_session(
                    resolved_path, selected_model,
                    **self._launch_arguments(implementation.create_session, saved_options),
                )
        restored = self._add_route(
            implementation,
            session.id,
            resolved_path,
            session.native_id,
            project=project or (stored or {}).get("project"),
            handle=(stored or {}).get("id"),
            persist_runtime_options=saved_options is None,
        )
        replay = getattr(implementation, "replayed_messages", None)
        observe = getattr(self._store, "observe_native_replay", None)
        if callable(replay) and callable(observe):
            observe(restored.id, replay(session.id))
        self._sessions[restored.id].context_binding = binding
        if saved_options is None:
            return restored

        update_options = getattr(implementation, "update_session_options", None)
        if not callable(update_options):
            return restored
        desired = SessionOptions(
            model=selected_model,
            effort=saved_options.effort,
            approval_mode=saved_options.approval_mode,
            sandbox=saved_options.sandbox,
            service_tier=saved_options.service_tier,
        )
        try:
            options = await update_options(
                session.id,
                model=desired.model,
                effort=desired.effort,
                approval_mode=desired.approval_mode,
                sandbox=desired.sandbox,
                **({"service_tier": desired.service_tier} if desired.service_tier else {}),
            )
        except Exception:
            self._sessions.pop(restored.id, None)
            await implementation.close(session.id)
            raise
        if isinstance(options, SessionOptions):
            self._persist_options(restored.id, options)
        return restored

    @staticmethod
    def _launch_arguments(method: Callable[..., Any], options: SessionOptions | None) -> dict:
        """Purpose: Pass launch options only to providers whose method declares them."""
        if options is None:
            return {}
        import inspect

        try:
            parameters = inspect.signature(method).parameters
        except (TypeError, ValueError):
            return {}
        return {"launch_options": options} if "launch_options" in parameters else {}

    async def switch_session(
        self,
        session_id: str,
        provider: str,
        model: str | None = None,
        *,
        prepare: Callable[[AgentProvider, str], Awaitable[None]] | None = None,
    ) -> AgentSession:
        """Prepare a fresh native session, then commit the same Cleo identity.

        A fresh target also prevents returning to stale context when switching back.
        The existing provider_event envelope stores the pending handoff checkpoint;
        older writers preserve it without knowing any new manifest fields.
        """
        session_id = self._required_text(session_id, "session_id")
        provider = self._required_text(provider, "provider")
        async with self._session_locks.setdefault(session_id, asyncio.Lock()):
            with self._context_lease(session_id):
                return await self._switch_session(session_id, provider, model, prepare=prepare)

    async def _switch_session(self, session_id, provider, model=None, *, prepare=None):
        implementation = self._provider(provider)
        self._context.reconcile(session_id)
        manifest = self._store.load_manifest(session_id)
        events = checked_history(self._store, session_id)
        project = manifest["project"]
        cwd = self._project_directory(str(manifest.get("cwd") or "."))
        prepared = self._context.prepare(session_id, events)
        context = prepared.text
        create_context = getattr(implementation, "create_context_session", None)
        if prepared.requires_reader and not callable(create_context):
            raise ValueError(
                tr("service.the_target_harness_does_not_support_controlled_a")
            )
        old = self._sessions.get(session_id)
        handoff_id = f"handoff-{secrets.token_hex(12)}"
        with swarm_role(stored_swarm_role(manifest)):
            candidate = await (
                create_context(cwd, model, prepared.binding)
                if callable(create_context)
                else implementation.create_session(cwd, model)
            )
        try:
            validate = getattr(implementation, "validate_handoff", None)
            if callable(validate):
                await validate(candidate.id)
            if prepare is not None:
                await prepare(implementation, candidate.id)
            options_method = getattr(implementation, "session_options", None)
            options = options_method(candidate.id) if callable(options_method) else None
            raw_options = manifest.get("runtime_options")
            if raw_options is not None and not isinstance(raw_options, dict):
                raise ValueError(tr("service.the_run_options_format_is_unsupported_existing_c"))
            runtime = dict(raw_options or {})
            runtime.update(
                options.as_dict()
                if isinstance(options, SessionOptions)
                else {
                    "model": model,
                    "effort": None,
                    "approval_mode": None,
                    "sandbox": None,
                    "service_tier": None,
                }
            )
            if self._store.read_events(session_id) != events:
                raise ValueError(tr("service.history_changed_while_preparing_the_handoff_retr"))
            # Applying a permission preset can reopen a never-run Codex thread with a new ID.
            get_native_id = getattr(implementation, "session_native_id", None)
            native_id = (get_native_id(candidate.id) if callable(get_native_id)
                         else candidate.native_id)
            updates = {
                "provider": provider,
                "native_history": getattr(implementation, "native_history", None),
                "native_session_id": native_id,
                "runtime_options": runtime,
            }
            self._store.append_events(
                space=self._space,
                project=project,
                session_id=session_id,
                events=[
                    {
                        "id": handoff_id,
                        "type": "provider_event",
                        "actor": "system",
                        "data": {
                            "provider_event_type": SWITCH_EVENT,
                            "payload": {
                                "version": 1,
                                "provider": provider,
                                "from_provider": manifest["provider"],
                                "native_session_id": native_id,
                                "history_seq": manifest["last_event_seq"],
                                "context_version": 1,
                                "snapshot_id": prepared.binding.snapshot_id,
                                "phase": "prepared",
                                "inline_bytes": prepared.inline_bytes,
                                "manifest_updates": updates,
                            },
                        },
                    }
                ],
                manifest_updates={**updates, "pending_runtime_permissions": None}
                if manifest.get("pending_runtime_permissions") else updates,
            )
        except BaseException:
            await implementation.close(candidate.id)
            # A complete log commit may precede a failed manifest/index update.
            # Recover it before any later user request; never keep a stale live route.
            committed = any(e.get("id") == handoff_id for e in self._store.read_events(session_id))
            if committed:
                self._sessions.pop(session_id, None)
                self._context.reconcile(session_id)
            raise
        self._sessions[session_id] = _SessionRoute(
            implementation,
            candidate.id,
            cwd,
            native_id,
            project,
            context,
            handoff_id,
            prepared.binding,
        )
        bind_parent(self._store, implementation, candidate.id, session_id)
        if old is not None:
            # Cleanup failure cannot undo an already committed selection.
            try:
                await old.provider.close(old.provider_session_id)
            except Exception:
                pass
        return AgentSession(
            id=session_id,
            provider=provider,
            project_path=cwd,
            native_session_id=native_id,
            space=self._space,
            project=project,
        )

    async def restore_session(
        self,
        session_id: str,
        *,
        prepare: Callable[[AgentProvider, str], Awaitable[None]] | None = None,
    ) -> AgentSession:
        """Restore an acknowledged native thread or rebuild a not-yet-delivered handoff."""
        with self._context_lease(session_id):
            self._context.reconcile(session_id)
        manifest = self._store.load_manifest(session_id)
        events = checked_history(self._store, session_id)
        options = self._saved_session_options(session_id)
        if pending_handoff(events, manifest["provider"]):
            return await self.switch_session(
                session_id,
                manifest["provider"],
                options.model if options else None,
                prepare=prepare,
            )
        return await self.resume_session(
            manifest["provider"],
            manifest["native_session_id"],
            str(manifest.get("cwd") or "."),
            project=manifest["project"],
        )

    async def prompt(
        self,
        session_id: str,
        prompt: str,
        on_event: EventCallback | None = None,
        *,
        steer_ids: list[str] | None = None,
        display_prompt: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
        swarm_wakeup: str | None = None,
    ) -> AgentResult:
        """Purpose: Run a model prompt while optionally presenting the user's concise request.

        Input: Model prompt, optional display text and the attachment records the
        conversation shows for this turn. Output: Provider result and saved events.
        """
        session_id = self._required_text(session_id, "session_id")
        async with self._session_locks.setdefault(session_id, asyncio.Lock()):
            with self._context_lease(session_id):
                route = self._route(session_id)
                read_options = getattr(route.provider, "session_options", None)
                options = (read_options(route.provider_session_id)
                           if callable(read_options) else None)
                model = options.model if options else None
                effort = options.effort if options else None
                evidence = availability_store(self, self._project_root / "memory/.routing")
                scope = provider_scope(route.provider)
                return await observed_turn(evidence, scope, model, effort, lambda: self._prompt(
                    session_id, prompt, on_event, steer_ids=steer_ids,
                    display_prompt=display_prompt, attachments=attachments,
                    swarm_wakeup=swarm_wakeup,
                ))

    async def _prompt(
        self,
        session_id: str,
        prompt: str,
        on_event: EventCallback | None = None,
        *,
        steer_ids: list[str] | None = None,
        display_prompt: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
        swarm_wakeup: str | None = None,
    ) -> AgentResult:
        """向已存在的会话发送一轮 prompt,并把事件/状态写入 SessionStore。"""
        session_id = self._required_text(session_id, "session_id")
        route = self._sessions.get(session_id)
        if route is None:
            raise KeyError(f"Unknown agent session: {session_id}")

        prompt = self._required_text(prompt, "prompt")
        if route.handoff_id:
            # Validate source integrity and reserve room for new input before recording a turn.
            self._context.load(route.context_binding)
            if len(prompt.encode()) + len(route.handoff.encode()) > HANDOFF_TURN_BYTES:
                raise ValueError(
                    tr("service.this_input_exceeds_the_conservative_handoff_budg")
                )
        turn_key = f"turn-{secrets.token_hex(12)}"
        # A provider that names its messages in the native history (``tag_next_turn``) gets
        # this message under ``turn_key``; the mark keeps it out of matching by text (#210).
        tagged = callable(getattr(route.provider, "tag_next_turn", None))
        self._store.append_events(
            space=self._space,
            project=route.project,
            session_id=session_id,
            events=[
                {"id": turn_key, "type": "user_message",
                 "actor": "system" if swarm_wakeup else "agent",
                 "content": display_prompt if swarm_wakeup else prompt,
                 "data": {**({"steer_ids": steer_ids} if steer_ids else {}),
                          **({"swarm_wakeup": swarm_wakeup, "swarm_local": True}
                             if swarm_wakeup else {}),
                          **({"tagged": True} if tagged else {}),
                          **({"display_prompt": display_prompt} if display_prompt else {}),
                          **({"attachments": attachments} if attachments else {})}},
                {"type": "session_running", "actor": "system"},
            ],
            manifest_updates={"status": "running"},
        )
        await emit_event(
            on_event,
            AgentEvent(
                provider=route.provider.name,
                type="turn_started",
                text=display_prompt or prompt,
                data={"turnId": turn_key,
                      **({"swarm_wakeup": swarm_wakeup} if swarm_wakeup else {}),
                      **({"attachments": attachments} if attachments else {})},
            ),
        )
        thought_number = 0
        previous_type = ""
        # Timeline id of a reply that is still arriving as text chunks.
        streaming_message: str | None = None
        live_events: set[int] = set()
        last_message: tuple[str, str] | None = None
        closing = False
        delivery_error: Exception | asyncio.CancelledError | None = None

        async def relay(event: AgentEvent) -> None:
            nonlocal thought_number, previous_type, last_message, streaming_message
            if closing:
                return
            payload = event_payload(event)
            source = payload.get("item") if isinstance(payload.get("item"), dict) else payload
            key = (
                source.get("id")
                or payload.get("itemId")
                or source.get("toolCallId")
                or source.get("tool_use_id")
            )
            data = {**event.data, "turn_id": turn_key}
            phase = source.get("phase") or payload.get("phase")
            if event.type == "agent_message":
                # The finished message takes the place of the text streamed ahead of it.
                data["timeline_id"] = (
                    streaming_message or f"{turn_key}:message:{secrets.token_hex(6)}"
                )
                streaming_message = None
                last_message = (event.text or "", data["timeline_id"])
                previous_type = event.type
            elif event.type == "assistant_message_chunk" and payload.get("stream") == "message":
                if streaming_message is None:
                    streaming_message = f"{turn_key}:message:{secrets.token_hex(6)}"
                data["timeline_id"] = streaming_message
                previous_type = event.type
            elif event.type == "thought" or phase == "commentary":
                if previous_type != "thought":
                    thought_number += 1
                data["timeline_id"] = f"{turn_key}:thought:{key or thought_number}"
                previous_type = "thought"
            else:
                previous_type = event.type
                if event.type in {"tool_call", "tool_result", "tool_call_update"}:
                    data["timeline_id"] = f"{turn_key}:tool:{key or secrets.token_hex(6)}"
                elif event.type == "plan_update":
                    data["timeline_id"] = f"{turn_key}:plan"
                elif event.type in {"approval_review", "permission_response"}:
                    approval_id = payload.get("id") or payload.get("reviewId")
                    data["timeline_id"] = f"{turn_key}:approval:{approval_id}"
                elif event.type == "assistant_message_chunk" and phase in {"final_answer", "final"}:
                    data["timeline_id"] = f"{turn_key}:answer"
            projected = event.model_copy(update={"data": data})
            stored = self._stored_provider_event(projected)
            # Providers may call back from concurrent tasks (ACP handles every notification
            # in its own task); one consumer keeps the log and the client in arrival order.
            done = asyncio.get_running_loop().create_future()
            pending.put_nowait((event, projected, stored, done))
            await done

        pending: asyncio.Queue[
            tuple[AgentEvent, AgentEvent, dict | None, asyncio.Future] | None
        ] = asyncio.Queue()

        async def deliver() -> None:
            nonlocal delivery_error
            clock = asyncio.get_running_loop().time
            # Reply text already shown and not yet in the log, and when it began to wait.
            unsaved: dict | None = None
            waiting_since = 0.0

            async def save(*records: dict) -> None:
                """Append the waiting reply text, then ``records``, in arrival order."""
                nonlocal unsaved
                waiting, unsaved = unsaved, None
                events = [*([waiting] if waiting else []), *records]
                if events:
                    await asyncio.to_thread(
                        self._store.append_events,
                        space=self._space,
                        project=route.project,
                        session_id=session_id,
                        events=events,
                    )

            while True:
                item = await pending.get()
                if item is None:
                    # An interrupted reply ends here too: what was shown reaches the log.
                    await save()
                    return
                event, projected, stored, done = item
                try:
                    if (stored is not None and stored["type"] == "assistant_fragment"
                            and event_payload(event).get("stream") == "message"):
                        # One append per delta would pace the stream at the speed of the log.
                        message = stored["data"]["timeline_id"]
                        if unsaved is not None and unsaved["data"]["timeline_id"] == message:
                            unsaved["content"] += stored["content"]
                        else:
                            await save()
                            unsaved, waiting_since = stored, clock()
                        live_events.add(id(event))
                        await emit_event(on_event, projected)
                        if clock() - waiting_since >= STREAMED_TEXT_SAVE_SECONDS:
                            await save()
                    else:
                        if stored is not None:
                            await save(stored)
                            if bound and event.type == "tool_call":
                                from cleo.routing.scope import record_swarm_call

                                await record_swarm_call(self._store, session_id, stored["data"])
                            live_events.add(id(event))
                        try:
                            await emit_event(on_event, projected)
                        except Exception:
                            # A durable answer is final even if its UI notification closes.
                            if event.type != "question_response" or stored is None:
                                raise
                except (Exception, asyncio.CancelledError) as exc:
                    # ACP notification tasks are independent of prompt: their errors
                    # must also fail the turn, even if nobody awaits that callback.
                    if delivery_error is None:
                        delivery_error = exc
                    if not done.done():
                        if isinstance(exc, asyncio.CancelledError):
                            done.cancel()
                        else:
                            done.set_exception(exc)
                else:
                    if not done.done():
                        done.set_result(None)

        consumer: asyncio.Task[None] | None = None
        prompt_error: Exception | asyncio.CancelledError | None = None
        bound = False

        try:
            from cleo.runtime.timing import phase

            phase(tr_all("service.prepare_model_context"))
            context = route.handoff
            if route.handoff_id:
                self._store.append_event(
                    space=self._space,
                    project=route.project,
                    session_id=session_id,
                    event_type="provider_event",
                    actor="system",
                    data={
                        "provider_event_type": "cleo/handoff_submitted",
                        "payload": {
                            "version": 1,
                            "switch_id": route.handoff_id,
                            "turn_id": turn_key,
                        },
                    },
                )
            phase(tr_all("service.model_run_including_tools_and_waiting"))
            # Without a listener the events are logged once, when the turn returns; a
            # provider that declares LIVE_LOG has them logged as they arrive instead.
            if on_event is not None or Capability.LIVE_LOG in capabilities_of(route.provider):
                consumer = asyncio.create_task(deliver())
            tag = getattr(route.provider, "tag_next_turn", None)
            if callable(tag):
                # The native history then names this message, so a lost acknowledgement can be
                # checked and the turn is never imported back as another client's (#210).
                tag(route.provider_session_id, turn_key)
            from cleo.runtime.timing import mark

            bound = bind_parent(self._store, route.provider, route.provider_session_id, session_id,
                                turn_id=turn_key)
            mark("handedOff")
            turn = await route.provider.prompt(
                route.provider_session_id,
                context + "\n\nCurrent user request:\n" + prompt if context else prompt,
                relay if consumer is not None else None,
            )
            if turn.response:
                # A harness that only returns the finished reply replies here; saving it below
                # is Cleo's own time and comes after this mark (#183). A repeat keeps the first.
                mark("firstEvent")
        except (Exception, asyncio.CancelledError) as exc:
            prompt_error = exc
        finally:
            if bound:
                with suppress(OSError, KeyError):
                    bind_parent(self._store, route.provider, route.provider_session_id, session_id)

        async def finalize() -> AgentResult:
            nonlocal closing
            # ACP schedules each received notification separately; give those already
            # dispatched one turn to enqueue before closing the FIFO with a sentinel.
            await asyncio.sleep(0)
            closing = True
            if consumer is not None:
                pending.put_nowait(None)
                await consumer
            if delivery_error is not None:
                raise delivery_error
            if prompt_error is not None:
                raise prompt_error
            phase(tr_all("service.save_reply_and_session_state"), previous_status=(
                "cancelled" if turn.status == "cancelled"
                else "failed" if turn.error else "completed"
            ))
            route.native_session_id = turn.native_session_id
            stored_events = [
                translated
                for event in turn.events
                if id(event) not in live_events
                if (translated := self._stored_provider_event(event)) is not None
            ]
            if turn.response:
                answer_id = f"{turn_key}:answer"
                if last_message and last_message[0] == turn.response:
                    answer_id = last_message[1]
                else:
                    last_text = next((event for event in reversed(stored_events)
                                      if event["type"] == "assistant_message"), None)
                    if last_text and last_text["content"] == turn.response:
                        last_text["data"]["timeline_id"] = answer_id
                stored_events.append(
                    {
                        "id": answer_id,
                        "type": "assistant_message",
                        "actor": route.provider.name,
                        "content": turn.response,
                    }
                )
            if route.handoff_id and turn.status == "completed":
                stored_events.append(
                    {
                        "type": "provider_event",
                        "actor": "system",
                        "data": {
                            "provider_event_type": DELIVERED_EVENT,
                            "payload": {
                                "version": 1,
                                "switch_id": route.handoff_id,
                                "context_version": 1,
                                "manifest_updates": {
                                    "status": turn.status,
                                    "error": turn.error,
                                    "native_session_id": turn.native_session_id,
                                },
                            },
                        },
                    }
                )
            stored_events.append(
                {
                    "type": f"session_{turn.status}",
                    "actor": "system",
                    "content": turn.error,
                    # Lets a later edit rewind the native conversation to this exact turn.
                    "data": {"turn_id": turn_key,
                             **({"continuation_turn_ids": list(turn.continuation_turn_ids)}
                                if getattr(turn, "continuation_turn_ids", ()) else {}),
                             **({"native_turn_id": turn.turn_id} if turn.turn_id else {})},
                }
            )
            self._store.append_events(
                space=self._space,
                project=route.project,
                session_id=session_id,
                events=stored_events,
                manifest_updates={
                    "status": turn.status,
                    "native_session_id": turn.native_session_id,
                    "error": turn.error,
                },
            )
            await asyncio.to_thread(self._store.refresh_compact, session_id, materialize=False)
            if turn.status == "completed":
                route.handoff = ""
                route.handoff_id = None
            return AgentResult(
                session_id=session_id,
                provider=route.provider.name,
                native_session_id=turn.native_session_id,
                turn_id=turn.turn_id,
                status=turn.status,
                response=turn.response,
                error=turn.error,
                events=list(turn.events),
                space=self._space,
                project=route.project,
            )

        # Own all cleanup through terminal/handoff persistence. Cancelling an outer
        # waiter must neither abandon accepted writes nor cancel a completed turn.
        finalizer = asyncio.create_task(finalize())
        try:
            while not finalizer.done():
                try:
                    await asyncio.shield(finalizer)
                except asyncio.CancelledError:
                    if not finalizer.cancelled():
                        asyncio.current_task().uncancel()
            return finalizer.result()
        except asyncio.CancelledError:
            self._store.set_status(session_id, "cancelled")
            raise
        except Exception as exc:
            if isinstance(exc, SubmissionUncertainError):
                # Keep the message's identity: a later sync settles it under this id, and the
                # state stays for a retry of the same operation (#210).
                exc.turn_key = turn_key
                pending = dict(self._store.load_manifest(session_id).get("unconfirmed_turns")
                               or {})
                pending[turn_key] = {"state": "delivered" if exc.submitted else "unknown"}
                self._store.update_manifest(
                    session_id, unconfirmed_turns=settled_tail(pending))
            self._store.set_status(session_id, "failed", error=str(exc))
            raise

    async def run(
        self,
        provider: str,
        prompt: str,
        project_path: str = ".",
        model: str | None = None,
        on_event: EventCallback | None = None,
        project: str | None = None,
    ) -> AgentResult:
        """一步到位: 创建会话并立即执行一轮 prompt。"""
        session = await self.create_session(provider, project_path, model, project)
        return await self.prompt(session.id, prompt, on_event)

    async def list_models(
        self, provider: str, project_path: str = ".",
    ) -> tuple[HarnessModel, ...]:
        """列出 provider 支持的模型(可选能力,缺失时抛 NotImplementedError)。

        ``project_path`` 是探测模型时使用的任务目录(ACP 与 Claude 需要在目录里开会话)。
        """
        implementation = self._provider(provider)
        method = self._capability(implementation, "list_models")
        return await method(project_path)

    async def list_native_sessions(
        self,
        provider: str,
        *,
        limit: int = 50,
        cursor: str | None = None,
        archived: bool | None = None,
        cwd: str | None = None,
        search_term: str | None = None,
    ) -> NativeSessionPage:
        """分页列出 provider 侧的原生会话(可选能力)。"""
        implementation = self._provider(provider)
        method = self._capability(implementation, "list_native_sessions")
        return await method(
            limit=limit,
            cursor=cursor,
            archived=archived,
            cwd=cwd,
            search_term=search_term,
        )

    async def read_native_session(
        self,
        provider: str,
        native_session_id: str,
    ) -> NativeSessionDetail:
        """读取某个原生会话的完整详情(可选能力)。"""
        implementation = self._provider(provider)
        method = self._capability(implementation, "read_native_session")
        return await method(self._required_text(native_session_id, "native_session_id"))

    async def sync_native_history(
        self, provider: str, session_id: str, *, authoritative: bool = False,
    ) -> dict[str, Any]:
        """Purpose: Bring a task's log up to date with its saved native session (#210).

        Input: the task's provider name and session id (the manifest names the native session);
        ``authoritative`` when Cleo has just resumed the session itself, so the history read is
        complete: no other process can still be saving a turn. Output: ``imported`` (finished
        turns another client ran, added whole), ``completed`` (the task's own turns whose reply,
        tools or end were missing locally, filled in) and ``unconfirmed``: for each message whose
        delivery was unknown, ``delivered``, ``not_delivered`` or still ``unknown``. These states
        are kept, so a later retry of the same operation can still be recognised. ``running``
        tells whether the history ends in a turn that has not finished.

        Reads the saved history without resuming it. A native turn is the task's own when it
        carries one of the task's message ids (``clientId``) or its native id is logged; turns
        from before message ids are matched by their text, each local message to one native turn
        once and for good. Every other finished turn is another client's and is added in native
        order. Event ids derive from native turn and item ids, and an item counts as logged per
        event kind (a tool's start and its result apart), so syncing again adds nothing.
        Syncing stops at a turn still running, and, unless ``authoritative``, at a newest turn
        that reads as interrupted: another process's running turn looks like that from outside.
        """
        implementation = self._provider(provider)
        read = self._capability(implementation, "read_native_turns")
        convert = self._capability(implementation, "native_turn_events")
        session_id = self._required_text(session_id, "session_id")
        async with self._sync_locks.setdefault(session_id, asyncio.Lock()):
            manifest = self._store.load_manifest(session_id)
            native_id = manifest.get("native_session_id")
            if not native_id:
                return {"imported": 0, "completed": 0, "unconfirmed": {}, "running": False}
            # A pre-upgrade task can receive detached turns before it is resumed.
            family = getattr(implementation, "native_history", None)
            if family and not manifest.get("native_history"):
                self._store.update_manifest(session_id, native_history=family)
            turns = list(await read(str(native_id)))
            events = self._store.read_events(session_id)
            known: set[str] = set()
            own: dict[str, str] = {}
            tagged: set[str] = set()
            complete: set[str] = set()
            present: dict[str, set[tuple[str, str]]] = {}
            last_turn = None
            for event in events:
                data = event.get("data") or {}
                key = str(data.get("turn_id") or "")
                if data.get("native_turn_id"):
                    known.add(str(data["native_turn_id"]))
                    known.update(data.get("continuation_turn_ids") or ())
                    if str(event.get("type", "")).startswith("session_") and key:
                        complete.add(key)
                if event.get("type") == "user_message" and not data.get("steer_id"):
                    last_turn = str(event.get("id") or "")
                    if event.get("id") and not data.get("imported_from"):
                        own[str(event["id"])] = str(event.get("content") or "")
                        if data.get("tagged"):
                            tagged.add(str(event["id"]))
                payload = data.get("payload") if isinstance(data.get("payload"), dict) else {}
                item = payload.get("item") if isinstance(payload.get("item"), dict) else payload
                if key and (item.get("id") or payload.get("itemId")):
                    present.setdefault(key, set()).add(
                        (str(item.get("id") or payload["itemId"]),
                         str(data.get("event_kind") or event.get("type"))))
                if event.get("type") == "assistant_message":
                    # A live reply is logged as ``<turn key>:answer`` without a turn id.
                    owner = key or str(event.get("id") or "").partition(":")[0]
                    if owner:
                        present.setdefault(owner, set()).add((":answer", "assistant_message"))
            legacy_map = manifest.get("native_legacy_turns") or {}
            if not isinstance(legacy_map, dict):
                legacy_map = {}
            known.update(legacy_map)
            sent = {item.get("clientId") for turn in turns for item in turn.get("items") or ()
                    if isinstance(item, dict) and item.get("type") == "userMessage"}
            # Messages from before Cleo sent message ids, oldest first; each matches one native
            # turn by its text, once: a message already matched never matches again. A message
            # sent with an id is found by that id or not at all: when it never arrived, the same
            # words sent from another client are that client's turn, not this message.
            claimed = set(legacy_map.values())
            pending = dict(manifest.get("unconfirmed_turns") or {})
            legacy = [key for key in own if key not in complete and key not in sent
                      and key not in claimed and key not in tagged and key not in pending
                      and own[key].strip()]
            matched: dict[str, str] = {}
            imported = completed = 0
            latest_status = None
            running = False
            for position, turn in enumerate(turns):
                record = convert(turn)
                if record is None or (not authoritative and position == len(turns) - 1
                                      and record["status"] == "cancelled"):
                    # Still running: it, and anything after it, come next time. A reader that
                    # is not the session's writer sees a turn in progress elsewhere as
                    # interrupted (found on a real machine); taken then, it would stay
                    # cancelled for good. The newest turn counts as interrupted only once it
                    # is followed by another, or Cleo holds the writer.
                    running = True
                    break
                client_id = record.get("client_id")
                if client_id in own:
                    if client_id not in complete:
                        self._store.append_events(
                            space=self._space, project=str(manifest["project"]),
                            session_id=session_id, events=self._completed_turn(
                                implementation.name, client_id, record,
                                present.get(client_id, set())),
                        )
                        complete.add(client_id)
                        completed += 1
                        if client_id == last_turn:
                            latest_status = record["status"]
                    continue
                if record["id"] in known:
                    continue
                text = " ".join(record["prompt"].split())
                match = next((key for key in legacy
                              if text.endswith(" ".join(own[key].split()))), None)
                if match is not None:
                    legacy.remove(match)
                    matched[record["id"]] = match
                    known.add(record["id"])
                    continue
                self._store.append_events(
                    space=self._space, project=str(manifest["project"]),
                    session_id=session_id,
                    events=self._imported_turn(implementation.name, record),
                )
                known.add(record["id"])
                imported += 1
                latest_status = record["status"]
            updates: dict[str, Any] = {}
            if matched:
                updates["native_legacy_turns"] = {**legacy_map, **matched}
            states: dict[str, str] = {}
            for key, entry in pending.items():
                state = entry.get("state")
                if state == "unknown" and key in sent:
                    state = "delivered"
                elif state == "unknown" and authoritative:
                    # Cleo holds the writer again from a new app-server, so the old one has let
                    # go and saved everything it took: the message never reached Codex.
                    state = "not_delivered"
                    self._store.append_events(
                        space=self._space, project=str(manifest["project"]),
                        session_id=session_id, events=[{
                            "id": f"{key}:not-delivered",
                            "type": "session_failed", "actor": "system",
                            "content": tr("codex.message_not_sent_connection_lost"),
                            "data": {"turn_id": key, "delivery": "not_delivered"},
                        }],
                    )
                if state != entry.get("state"):
                    pending[key] = {**entry, "state": state}
                    updates["unconfirmed_turns"] = pending
                states[key] = state
            if latest_status is not None:
                # The newest turn in the task ended as the native history says.
                updates.update(status=latest_status, error=None)
            if updates:
                self._store.update_manifest(session_id, **updates)
            if imported or completed or "unconfirmed_turns" in updates:
                await asyncio.to_thread(self._store.refresh_compact, session_id,
                                        materialize=False)
            return {"imported": imported, "completed": completed, "unconfirmed": states,
                    "running": running}

    def _turn_events(self, key: str, record: dict[str, Any], skip: set[tuple[str, str]],
                     origin: dict[str, Any]) -> list[dict[str, Any]]:
        """Purpose: Log events for a native turn's items, in native order, skipping ``skip``.

        Input: the Cleo turn key, a ``native_turn_events`` record, the ``(item id, event type)``
        pairs already logged (a tool's start and its result count apart) and fields to add to
        each event. Output: events whose ids derive from the native ids; their
        timeline ids are those a live turn gives the same items.
        """
        events: list[dict[str, Any]] = []
        for number, entry in enumerate(record.get("entries") or ()):
            if entry["kind"] == "input":
                if (entry["id"], "steer") in skip:
                    continue
                receipt = {"id": f"{key}-{entry['id']}", "text": entry["text"], "turnId": key,
                           "status": "received", "mode": "native", "retryable": False}
                events.append({"id": f"{key}:input:{entry['id']}", "type": "steer",
                               "actor": "user", "content": entry["text"],
                               "data": {"payload": receipt, "turn_id": key, **origin,
                                        "native_item_id": entry["id"]}})
                continue
            event = entry["event"]
            payload = event_payload(event)
            item = payload.get("item") if isinstance(payload.get("item"), dict) else payload
            data = {**event.data, "turn_id": key}
            if event.type in {"tool_call", "tool_result", "tool_call_update"}:
                data["timeline_id"] = f"{key}:tool:{entry['id']}"
            elif event.type == "thought" or item.get("phase") == "commentary":
                data["timeline_id"] = f"{key}:thought:{entry['id']}"
            elif event.type == "plan_update":
                data["timeline_id"] = f"{key}:plan"
            stored = self._stored_provider_event(event.model_copy(update={"data": data}))
            if stored is not None and (entry["id"], stored["type"]) not in skip:
                stored["data"].update(origin)
                events.append({**stored, "id": f"{key}:native:{entry['id']}:{number}"})
        return events

    def _completed_turn(self, provider: str, key: str, record: dict[str, Any],
                        present: set[tuple[str, str]]) -> list[dict[str, Any]]:
        """Purpose: The missing part of one of the task's own turns, from its saved native turn.

        Input: provider name, the turn's Cleo key, its native record and the item ids (and
        ``:answer``) already logged for it. Output: the missing tool, thought and reply events
        and the turn's end with its native id. Input added to the turn is logged by steering.
        """
        origin = {"native_turn_id": record["id"], "completed_from": provider}
        steps = {**record, "entries": tuple(entry for entry in record.get("entries") or ()
                                            if entry["kind"] == "event")}
        events = self._turn_events(key, steps, present, origin)
        if record["response"] and (":answer", "assistant_message") not in present:
            events.append({"id": f"{key}:answer", "type": "assistant_message",
                           "actor": provider, "content": record["response"]})
        events.append({
            "id": f"{key}:native-end", "type": f"session_{record['status']}", "actor": "system",
            "content": record.get("error"), "data": {"turn_id": key, **origin},
        })
        return events

    def _imported_turn(self, provider: str, record: dict[str, Any]) -> list[dict[str, Any]]:
        """Purpose: The log events of one turn another client ran, shaped like a live turn's.

        Input: provider name and a ``native_turn_events`` record. Output: events whose ids all
        derive from the native turn and item ids, so importing the turn again adds nothing.
        """
        native_turn = record["id"]
        key = f"native-{native_turn}"
        origin = {"native_turn_id": native_turn, "imported_from": provider}
        events: list[dict[str, Any]] = [{
            "id": key, "type": "user_message", "actor": "agent",
            "content": record["prompt"] or "", "data": dict(origin),
        }]
        events += self._turn_events(key, record, set(), origin)
        if record["response"]:
            events.append({"id": f"{key}:answer", "type": "assistant_message",
                           "actor": provider, "content": record["response"]})
        events.append({
            "id": f"{key}:end", "type": f"session_{record['status']}", "actor": "system",
            "content": record.get("error"), "data": {"turn_id": key, **origin},
        })
        return events

    async def account_status(self, provider: str) -> HarnessAccount:
        """查询 provider 账号登录状态(可选能力)。"""
        implementation = self._provider(provider)
        method = self._capability(implementation, "account_status")
        return await method()

    async def account_rate_limits(
        self,
        session_id: str,
    ) -> tuple[RateLimitWindowUsage, ...]:
        """Read account usage windows through the active session's provider."""
        route = self._route(session_id)
        method = self._capability(route.provider, "account_rate_limits")
        return await method(route.provider_session_id)

    async def account_usage(self, provider: str) -> tuple[RateLimitWindowUsage, ...]:
        """Read the usage windows of the account a provider is signed in to (optional).

        No session is needed; a provider without such a reading raises NotImplementedError.
        """
        method = self._capability(self._provider(provider), "account_usage")
        return await method()

    def session_options(self, session_id: str) -> SessionOptions:
        """读取会话当前的运行时选项(model/effort/approval/sandbox)。"""
        route = self._route(session_id)
        method = self._capability(route.provider, "session_options")
        return method(route.provider_session_id)

    def permission_capabilities(self, session_id: str) -> dict:
        """Purpose: Read cached native permission support for a connected session.

        Input: Cleo session handle. Output: Provider report or an empty unverified report.
        """
        route = self._route(session_id)
        method = getattr(route.provider, "permission_capabilities", None)
        return method(route.provider_session_id) if callable(method) else {}

    async def update_session_options(
        self,
        session_id: str,
        *,
        model: str | None = None,
        effort: str | None = None,
        approval_mode: str | None = None,
        sandbox: str | None = None,
        service_tier: str | None = None,
    ) -> SessionOptions:
        """更新会话运行时选项并同步到 SessionStore manifest。"""
        route = self._route(session_id)
        method = self._capability(route.provider, "update_session_options")
        options = await method(
            route.provider_session_id,
            model=model,
            effort=effort,
            approval_mode=approval_mode,
            sandbox=sandbox,
            **({"service_tier": service_tier} if service_tier is not None else {}),
        )
        self._persist_options(session_id, options)
        bind_parent(self._store, route.provider, route.provider_session_id, session_id)
        native_id = getattr(route.provider, "session_native_id", None)
        if callable(native_id):
            route.native_session_id = native_id(route.provider_session_id)
            self._store.update_manifest(session_id, native_session_id=route.native_session_id)
        return options

    async def resolve_approval(
        self,
        session_id: str,
        approval_id: str,
        decision: str,
    ) -> dict[str, Any]:
        route = self._route(session_id)
        method = self._capability(route.provider, "resolve_approval")
        return await method(route.provider_session_id, approval_id, decision)

    async def steer(self, session_id: str, text: str, expected_turn_id: str, *, attachments=None):
        """Purpose: Add a user message to the session's running turn.

        Input: Session, message and the native turn it is meant for. Output: None when the
        harness has taken the message into that turn; or, from a harness that tells later
        when the model reads it (Claude), a future that resolves then and fails when the turn
        ends, stops or breaks first. Raises SteerRejected when nothing was handed over.
        """
        route = self._route(session_id)
        method = self._capability(route.provider, "steer")
        return await method(route.provider_session_id, text, expected_turn_id,
                            **({"attachments": attachments} if attachments else {}))

    async def enable_user_approvals(self, session_id: str) -> None:
        """Route permission requests to the user; save the options if that changed them."""
        route = self._route(session_id)
        method = self._capability(route.provider, "enable_user_approvals")
        read_options = getattr(route.provider, "session_options", None)
        before = read_options(route.provider_session_id) if callable(read_options) else None
        await method(route.provider_session_id)
        if callable(read_options):
            after = read_options(route.provider_session_id)
            if after != before:
                self._persist_options(session_id, after)

    async def resolve_question(self, session_id: str, question_id: str, answers: dict) -> dict:
        route = self._route(session_id)
        method = self._capability(route.provider, "resolve_question")
        return await method(route.provider_session_id, question_id, answers)

    def pending_questions(self, session_id: str) -> list[dict]:
        route = self._route(session_id)
        method = getattr(route.provider, "pending_questions", None)
        return method(route.provider_session_id) if method else []

    async def enable_questions(self, session_id: str) -> None:
        route = self._route(session_id)
        method = getattr(route.provider, "enable_questions", None)
        if method is not None:
            await method(route.provider_session_id)

    async def fork_session(self, session_id: str) -> AgentSession:
        """分叉现有会话,新会话记录 parent_session_id。"""
        route = self._route(session_id)
        method = self._capability(route.provider, "fork_session")
        with swarm_role(stored_swarm_role(self._store.load_manifest(session_id))):
            forked = await method(route.provider_session_id)
            return self._add_route(
                route.provider,
                forked.id,
                route.project_path,
                forked.native_id,
                project=route.project,
                parent_session_id=session_id,
            )

    def session_capabilities(self, session_id: str) -> frozenset[Capability]:
        """Return the capabilities of the provider actually bound to this session."""
        return capabilities_of(self._route(session_id).provider)

    def session_provider_type(self, session_id: str) -> str:
        """Return the bound provider type, even after its configuration is replaced."""
        return self._route(session_id).provider.provider_type

    def can_rewind(self, session_id: str) -> bool:
        """Purpose: Report whether earlier user messages can be edited in place.

        Input: Session handle. Output: True for live routes whose provider can rewind.
        """
        route = self._sessions.get(session_id)
        return (route is not None and not route.handoff_id
                and callable(getattr(route.provider, "rewind", None)))

    async def rewind(self, session_id: str, *, prompt: str, later: list[str],
                     native_turn_id: str | None = None) -> None:
        """Purpose: Rewind the native conversation to just before one earlier user turn.

        Input: Session, the turn's model prompt, later turns' prompts oldest first, and the
        recorded native turn ID when known. Output: None; the route and manifest keep the
        native session that now continues the conversation.
        """
        route = self._route(session_id)
        if route.handoff_id:
            raise ValueError(tr("service.the_handoff_is_incomplete_earlier_messages_canno"))
        method = self._capability(route.provider, "rewind")
        async with self._session_locks.setdefault(session_id, asyncio.Lock()):
            native = await method(route.provider_session_id, prompt=prompt, later=later,
                                  native_turn_id=native_turn_id)
            route.native_session_id = native
            self._store.update_manifest(session_id, native_session_id=native)

    async def rename_session(self, session_id: str, name: str) -> None:
        """重命名会话(provider 侧与本地 manifest 同步)。"""
        route = self._route(session_id)
        name = self._required_text(name, "name")
        method = self._capability(route.provider, "rename_session")
        await method(route.provider_session_id, name)
        self._store.update_manifest(session_id, title=name)

    async def compact_session(self, session_id: str) -> None:
        """触发 provider 侧上下文压缩,并记录事件、刷新本地 compact 摘要。"""
        route = self._route(session_id)
        method = self._capability(route.provider, "compact_session")
        await method(route.provider_session_id)
        self._store.append_event(
            space=self._space,
            project=route.project,
            session_id=session_id,
            event_type="provider_event",
            actor=route.provider.name,
            data={"provider_event_type": "thread/compact", "native": True},
        )
        self._store.refresh_compact(session_id)

    async def archive_session(self, session_id: str, *, owner: str | None = None) -> None:
        """Archive a live route or a persisted native thread without resuming it."""
        manifest = self._store.load_manifest(session_id)
        if manifest["status"] == "archived":
            return
        if manifest["status"] == "running":
            raise ValueError(tr("service.archive_busy"))
        native = False
        route = self._sessions.get(session_id)
        if route is not None:
            if self.pending_questions(session_id):
                raise ValueError(tr("service.archive_busy"))
            archive = getattr(route.provider, "archive_session", None)
            if archive:
                native = await archive(route.provider_session_id) is not False
            else:
                await route.provider.close(route.provider_session_id)
            self._sessions.pop(session_id, None)
        else:
            provider = self._providers.get(manifest["provider"])
            archive_native = getattr(provider, "archive_native_session", None)
            if archive_native and manifest.get("native_session_id"):
                native = await archive_native(manifest["native_session_id"]) is not False
        set_archived(self._store, session_id, True, owner=owner, native=native)

    async def unarchive_session(self, session_id: str) -> None:
        """Restore by native id even after restart. Open the route only on the next turn."""
        manifest = self._store.load_manifest(session_id)
        if manifest["status"] != "archived":
            return
        provider = self._providers.get(manifest["provider"])
        restore = getattr(provider, "unarchive_session", None)
        if restore and manifest.get("native_session_id") and manifest.get("native_archived", True):
            await restore(manifest["native_session_id"])
        set_archived(self._store, session_id, False)

    def computer_owner(self, client_key: str) -> str | None:
        """Purpose: Find the session whose computer MCP server uses a key. Output: handle."""
        for handle, route in self._sessions.items():
            finder = getattr(route.provider, "computer_session", None)
            if callable(finder) and finder(client_key) == route.provider_session_id:
                return handle
        return None

    async def cancel(self, session_id: str) -> None:
        """取消进行中的 turn,状态置 cancelled。"""
        route = self._route(session_id)
        await route.provider.cancel(route.provider_session_id)
        self._store.set_status(session_id, "cancelled")

    async def close(self, session_id: str) -> None:
        """关闭会话并释放 provider 资源;未达终态的会话状态置 closed。"""
        session_id = self._required_text(session_id, "session_id")
        route = self._sessions.get(session_id)
        if route is not None:
            await route.provider.close(route.provider_session_id)
            manifest = self._store.load_manifest(session_id)
            if manifest["status"] not in {"completed", "failed", "cancelled"}:
                self._store.set_status(session_id, "closed")
            self._sessions.pop(session_id, None)

    async def aclose(self) -> None:
        """关闭所有活跃会话,以及为新任务提前打开、未被取用的会话。"""
        await self.release_prepared_sessions()
        for session_id in tuple(self._sessions):
            await self.close(session_id)

    async def __aenter__(self) -> AgentService:
        """async with 入口;返回自身供调用方在块内使用。"""
        return self

    async def __aexit__(self, _exc_type, _exc, _tb) -> None:
        """async with 出口;统一调用 aclose 释放全部会话。"""
        await self.aclose()

    def _add_route(
        self,
        provider: AgentProvider,
        provider_session_id: str,
        project_path: str,
        native_session_id: str | None,
        *,
        project: str | None = None,
        handle: str | None = None,
        parent_session_id: str | None = None,
        persist_runtime_options: bool = True,
    ) -> AgentSession:
        handle = handle or f"agent_{secrets.token_hex(6)}"
        project = project or Path(project_path).name
        self._sessions[handle] = _SessionRoute(
            provider=provider,
            provider_session_id=provider_session_id,
            project_path=project_path,
            native_session_id=native_session_id,
            project=project,
        )
        try:
            self._store.load_manifest(handle)
        except FileNotFoundError:
            self._store.create_session(
                session_id=handle,
                space=self._space,
                project=project,
                provider=provider.name,
                owner_type=self._owner_type,
                native_session_id=native_session_id,
                cwd=project_path,
                parent_session_id=parent_session_id,
            )
            if (role := current_swarm_role.get()) != "root":
                self._store.update_manifest(handle, swarm_role=role)
        else:
            self._store.update_manifest(
                handle,
                native_session_id=native_session_id,
                status="active",
                cwd=project_path,
            )
        if family := getattr(provider, "native_history", None):
            self._store.update_manifest(handle, native_history=family)
        options_method = getattr(provider, "session_options", None)
        if persist_runtime_options and callable(options_method):
            options = options_method(provider_session_id)
            if isinstance(options, SessionOptions):
                self._persist_options(handle, options)
        bind_parent(self._store, provider, provider_session_id, handle)
        return AgentSession(
            id=handle,
            provider=provider.name,
            project_path=project_path,
            native_session_id=native_session_id,
            space=self._space,
            project=project,
        )

    def _persist_options(self, session_id: str, options: SessionOptions) -> None:
        manifest = self._store.load_manifest(session_id)
        current = manifest.get("runtime_options")
        if current is not None and not isinstance(current, dict):
            raise ValueError(tr("service.the_run_options_format_is_unsupported_existing_c"))
        if current and options.model and current.get("model") != options.model:
            self._store.append_event(
                session_id=session_id, space=manifest["space"], project=manifest["project"],
                event_type="context_model_changed", actor="system", data={"model": options.model},
            )
        self._store.update_manifest(
            session_id,
            runtime_options={**(current or {}), **options.as_dict()},
        )

    def _saved_session_options(self, handle: Any) -> SessionOptions | None:
        if not isinstance(handle, str) or not handle:
            return None
        try:
            manifest = self._store.load_manifest(handle)
        except FileNotFoundError:
            return None
        raw = manifest.get("runtime_options")
        if not isinstance(raw, dict):
            return None

        def optional_text(key: str) -> str | None:
            value = raw.get(key)
            return str(value) if value is not None else None

        return SessionOptions(
            model=optional_text("model"),
            effort=optional_text("effort"),
            approval_mode=optional_text("approval_mode"),
            sandbox=optional_text("sandbox"),
            service_tier=optional_text("service_tier"),
        )

    @staticmethod
    def _stored_provider_event(event) -> dict[str, Any] | None:
        event_type = event.type
        if event_type == "runtime_turn_started":
            return None
        if event_type == "assistant_message_completed":
            payload = event.data.get("payload")
            payload = payload if isinstance(payload, dict) else event.data
            item = payload.get("item")
            item = item if isinstance(item, dict) else payload
            if item.get("phase") != "commentary" or not event.text:
                return None
            event_type = "thought"
        if event_type == "agent_message":
            event_type = "assistant_message"
        if (
            event_type == "assistant_message_chunk"
            and event_payload(event).get("phase") == "commentary"
        ):
            event_type = "thought"
        elif event_type == "assistant_message_chunk" and (
            event_payload(event).get("phase") in {"final_answer", "final"}
            or (event_payload(event).get("stream") == "message" and event.data.get("timeline_id"))
        ):
            event_type = "assistant_fragment"
        if event_type in {
            "agent_message_chunk",
            "assistant_message_chunk",
        }:
            return None
        canonical_type = {
            "tool_call_update": "tool_result",
            "plan": "plan_update",
        }.get(event_type, event_type)
        known_types = {
            "tool_call",
            "tool_result",
            "permission_request",
            "permission_response",
            "approval_review",
            "file_change",
            "terminal_output",
            "plan_update",
            "thought",
            "status",
            "error",
            "question_request",
            "question_response",
            "assistant_fragment",
            "assistant_message",
        }
        if canonical_type not in known_types:
            canonical_type = "provider_event"
        result = {
            "type": canonical_type,
            "actor": event.provider,
            "content": event.text,
            "data": {
                "provider": event.provider,
                "schema_version": event.data.get("schema_version", 1),
                "provider_event_type": event.data.get("provider_event_type", event.type),
                "payload": event.data.get("payload", event.data),
                "turn_id": event.data.get("turn_id"),
                "timeline_id": event.data.get("timeline_id"),
            },
        }
        if event_type in {"question_request", "question_response"}:
            result["id"] = f"{event_payload(event)['id']}:{event_type}"
        return result

    def _provider(self, name: str) -> AgentProvider:
        name = self._required_text(name, "provider")
        provider = self._providers.get(name)
        if provider is None:
            raise KeyError(f"Unknown agent provider: {name}")
        return provider

    @staticmethod
    def _capability(provider: AgentProvider, name: str):
        method = getattr(provider, name, None)
        if not callable(method):
            raise NotImplementedError(
                f"Provider {provider.name!r} does not support {name.replace('_', ' ')}."
            )
        return method

    def _route(self, session_id: str) -> _SessionRoute:
        session_id = self._required_text(session_id, "session_id")
        route = self._sessions.get(session_id)
        if route is None:
            raise KeyError(f"Unknown agent session: {session_id}")
        return route

    @staticmethod
    def _required_text(value: str, field_name: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError(f"{field_name} cannot be empty")
        return value

    def _project_directory(self, project_path: str) -> str:
        expanded = os.path.expanduser(self._required_text(project_path, "project_path"))
        drive, _ = os.path.splitdrive(expanded)
        if os.name == "nt" and expanded.startswith(("/", "\\")) and not drive:
            path = self._project_root / expanded.lstrip("/\\")
        else:
            path = Path(expanded)
            if not path.is_absolute():
                path = self._project_root / path

        path = path.resolve()
        if not path.is_dir():
            raise ValueError(f"Project directory does not exist: {path}")
        return os.path.normcase(str(path))
