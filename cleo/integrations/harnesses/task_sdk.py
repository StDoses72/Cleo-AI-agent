"""Turn-scoped SDK clients. Only the vendor session ID survives a process restart."""

from __future__ import annotations

import asyncio
import importlib.util
import secrets
import shutil
from dataclasses import dataclass, field, replace
from pathlib import Path

from cleo.harnesses.approvals import PermissionBroker
from cleo.harnesses.control import SessionOptions
from cleo.harnesses.models import AgentEvent, EventCallback, emit_event
from cleo.harnesses.provider import ProviderSession, ProviderTurn
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.routing.scope import can_delegate, current_swarm_role

_DRAFT = "cleo-draft-"


class TurnInterrupted(Exception):
    """The client stopped the turn after an explicit refusal."""


@dataclass
class TaskSession:
    handle: str
    cwd: str
    native: str | None
    options: SessionOptions
    approvals: PermissionBroker
    key: str = field(default_factory=lambda: secrets.token_hex(16))
    role: str = field(default_factory=current_swarm_role.get)
    running: asyncio.Task | None = None
    events: list[AgentEvent] = field(default_factory=list)
    callback: EventCallback | None = None
    cancelling: bool = False

    @property
    def model(self) -> str | None:
        value = self.options.model
        return None if value == "default" else value

    def identify(self, identifier: str | None) -> None:
        if not identifier:
            return
        if self.native and self.native != identifier:
            raise RuntimeError("Harness resumed a different session. Stop and check its history.")
        self.native = identifier

    async def publish(self, event: AgentEvent) -> None:
        self.events.append(event)
        await emit_event(self.callback, event)

    async def emit(self, kind: str, text: str, **data) -> None:
        await self.publish(
            AgentEvent(
                provider=self.approvals.provider,
                type=kind,
                text=text,
                data={"schema_version": 1, "provider_event_type": kind, "payload": data},
            )
        )

    async def permission(self, command: str, details: dict) -> bool:
        if self.cancelling or not self.running:
            return False
        request = self.approvals.request(
            threadId=self.native or self.handle,
            cwd=self.cwd,
            command=command,
            permissions=details,
            title=command,
            reason="Requested by the coding harness",
        )
        policy = self.options.approval_mode
        if policy == "user":
            decision = await self.approvals.ask(request)
        else:
            decision = "accept" if policy == "auto_allow" else "decline"
            await self.approvals.record(request, decision, source="policy", policy=policy)
        return decision == "accept" and not self.cancelling


class TaskSdkProvider:
    """One active turn per session. Never fall back to another account or retry a prompt."""

    provider_type: str
    command: str
    module: str
    setup: str

    def __init__(self, name: str, settings, memory_mcp: MemoryMcp | None = None):
        self.name = name
        self.settings = settings
        self.memory = memory_mcp
        self.sessions: dict[str, TaskSession] = {}

    def executable(self) -> str:
        executable = shutil.which(self.command)
        if not executable:
            raise FileNotFoundError(f"Install {self.command} and add it to PATH. {self.setup}")
        return executable

    async def check_connection(self, project_path: str) -> None:
        if not importlib.util.find_spec(self.module):
            raise RuntimeError(f"Missing {self.module}. Update the Cleo runtime dependencies.")
        self.executable()

    def _model(self, model: str | None) -> str:
        chosen = model or self.settings.model or "default"
        if chosen.startswith("-") or any(c.isspace() or not c.isprintable() for c in chosen):
            raise ValueError("Invalid client model ID.")
        return chosen

    async def _open(self, path: str, model: str | None, native: str | None) -> ProviderSession:
        cwd = str(Path(path).expanduser().resolve())
        await self.check_connection(cwd)
        handle = _DRAFT + secrets.token_hex(16)
        if native and native.startswith(_DRAFT):
            native = None
        options = SessionOptions(
            model=self._model(model), approval_mode=self.settings.options.approval_mode
        )
        self.sessions[handle] = TaskSession(
            handle, cwd, native, options, PermissionBroker(self.name)
        )
        # Vendor IDs are allocated on the first query. A draft can be reopened before then.
        return ProviderSession(handle, native or handle)

    async def create_session(self, project_path: str, model: str | None = None) -> ProviderSession:
        return await self._open(project_path, model, None)

    async def resume_session(
        self, native_session_id: str, project_path: str, model: str | None = None
    ) -> ProviderSession:
        return await self._open(project_path, model, native_session_id)

    def session_options(self, session_id: str) -> SessionOptions:
        return self.sessions[session_id].options

    async def update_session_options(
        self,
        session_id: str,
        *,
        model=None,
        effort=None,
        approval_mode=None,
        sandbox=None,
        service_tier=None,
    ):
        session = self.sessions[session_id]
        if session.running:
            raise ValueError("Wait for the active turn to finish.")
        if effort or sandbox or service_tier:
            raise ValueError("This client does not support those session controls.")
        if approval_mode is not None:
            self.settings.options.model_validate({"approval_mode": approval_mode})
        session.options = replace(
            session.options,
            model=self._model(model) if model else session.options.model,
            approval_mode=approval_mode or session.options.approval_mode,
        )
        return session.options

    async def _run(self, session: TaskSession, prompt: str) -> str:
        raise NotImplementedError

    async def prompt(
        self, session_id: str, prompt: str, on_event: EventCallback | None = None
    ) -> ProviderTurn:
        s = self.sessions[session_id]
        if s.running:
            raise RuntimeError("A turn is already running.")
        s.cancelling = False
        s.callback = on_event
        s.events = []
        s.approvals.callback = s.publish
        s.running = asyncio.create_task(self._run(s, prompt))
        status, answer, error = "completed", None, None
        try:
            answer = await s.running
            if not s.native:
                raise RuntimeError("Missing native session ID")
            if not answer and any(
                e.type == "permission_response" and e.data["decision"] in {"decline", "cancel"}
                for e in s.events
            ):
                raise TurnInterrupted
            if answer and not any(e.type == "assistant_message_chunk" for e in s.events):
                await s.emit("assistant_message_chunk", answer)
        except TurnInterrupted:
            status = "cancelled"
        except asyncio.CancelledError:
            if not s.cancelling:
                raise
            status = "cancelled"
        except Exception as exc:
            # CLI stderr can contain prompt fragments, authorization URLs and credentials.
            status = "failed"
            error = f"{self.name} ({type(exc).__name__}). {self.setup}"
        finally:
            await s.approvals.cancel_all()
            s.approvals.callback = s.callback = None
            s.running = None
        return ProviderTurn(
            s.native or s.handle, secrets.token_hex(12), status, answer, error, tuple(s.events)
        )

    async def cancel(self, session_id: str) -> None:
        s = self.sessions.get(session_id)
        if s and s.running and not s.running.done() and not s.cancelling:
            s.cancelling = True
            s.running.cancel()
            await asyncio.gather(s.running, return_exceptions=True)

    async def close(self, session_id: str) -> None:
        await self.cancel(session_id)
        self.sessions.pop(session_id, None)


class InteractiveProvider(TaskSdkProvider):
    async def enable_user_approvals(self, session_id: str) -> None:
        self.sessions[session_id].approvals.enabled = True

    async def resolve_approval(self, session_id: str, approval_id: str, decision: str) -> dict:
        return await self.sessions[session_id].approvals.resolve(approval_id, decision)


class McpProvider(InteractiveProvider):
    def computer_session(self, client_key: str) -> str | None:
        return next((s.handle for s in self.sessions.values() if s.key == client_key), None)

    def delegation_parent_key(self, session_id: str) -> str | None:
        s = self.sessions[session_id]
        return s.key if self.memory and can_delegate(s.role) else None

    def servers(self, s: TaskSession) -> dict:
        return self.memory.claude_servers(s.key) if self.memory else {}


def task_sdk_provider(name: str, settings, memory_mcp: MemoryMcp | None) -> TaskSdkProvider:
    from cleo.integrations.harnesses.coding_clients import CopilotProvider
    from cleo.integrations.harnesses.glm import GlmProvider

    providers = {
        p.provider_type: p for p in (CopilotProvider, GlmProvider)
    }
    return providers[settings.type](name, settings, memory_mcp)
