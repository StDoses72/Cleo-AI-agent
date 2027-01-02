from __future__ import annotations

import asyncio
import base64
import json
import os
import secrets
import subprocess
import sys
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Literal

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    HookMatcher,
    PermissionResultAllow,
    PermissionResultDeny,
    ResultMessage,
    StreamEvent,
    SystemMessage,
    TextBlock,
    ThinkingBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from cleo.harnesses.approvals import PermissionBroker
from cleo.harnesses.capabilities import PROVIDER_CAPABILITIES
from cleo.harnesses.control import HarnessModel, SessionOptions, SteerRejected, SteerViaPaths
from cleo.harnesses.events import context_usage_data, request_input_tokens
from cleo.harnesses.guidance import HostContext, host_guidance, with_local_files
from cleo.harnesses.models import AgentEvent, EventCallback, emit_event
from cleo.harnesses.provider import ProviderSession, ProviderTurn, TurnRejectedError
from cleo.harnesses.questions import QuestionBroker, normalize_questions
from cleo.harnesses.rewind import CLAUDE_TRANSCRIPT_SCRIPT, locate_turn
from cleo.i18n import tr
from cleo.integrations.harness_home import (
    CLAUDE_LOGIN_HINT,
    claude_environment,
    claude_session_is_external,
)
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.integrations.runtime_diagnostics import CLAUDE_MESSAGE_BUFFER_BYTES, diagnostic_text
from cleo.routing.scope import can_delegate, current_swarm_role, swarm_role

ClaudePermissionMode = Literal[
    "default",
    "acceptEdits",
    "plan",
    "bypassPermissions",
    "dontAsk",
    "auto",
]
"""Claude Agent SDK 支持的 permission mode 取值集合。"""

CLAUDE_EFFORTS = ("low", "medium", "high", "xhigh", "max")
"""Claude Agent SDK 公开的 effort 档位。"""

BACKGROUND_WAIT_ENV = "CLEO_CLAUDE_BACKGROUND_WAIT_SECONDS"
DEFAULT_BACKGROUND_WAIT_SECONDS = 600.0
# How long a finished turn waits for a follow-up turn to open when the only thing outstanding
# is a completion notice that arrived while the turn was running (see ``absorbable_wakeups``).
ABSORBED_SETTLE_SECONDS = 3.0
"""How long a turn keeps waiting, after a stage result, for background tasks to wake Claude.

A Claude Code turn ends with a ``ResultMessage`` even while ``Bash(run_in_background=True)``
or background agents keep running. When one of them finishes, the CLI wakes the model for a
follow-up turn on the same stream (no new user input). The wait is counted between frames;
any frame restarts it. ``0`` disables waiting: such a turn ends at its first result and the
background tasks end with the stream so their later output can never be attributed to a
later user turn.
"""

# How long a finished turn waits for the turn that messages added to it (``steer``) open when
# Claude had not read them yet. The CLI opens that turn at once; this only bounds a stream that
# never does.
STEER_OPEN_SECONDS = 10.0

# How long a stopped turn is given to end after the interrupt. It ends in well under a second;
# a stream that has not said so by then is dropped, as every stopped stream used to be.
INTERRUPT_SECONDS = 5.0

_TERMINAL_TASK_STATUSES = {"completed", "failed", "stopped", "killed", "cancelled"}
# ``ResultMessage.terminal_reason`` of a turn ended by an interrupt.
_ABORTED_REASONS = {"aborted_streaming", "aborted_tools"}


async def _discard(_event: AgentEvent) -> None:
    """Purpose: Take an event nobody is shown: the run it belongs to was stopped."""


def background_wait_seconds() -> float:
    """Purpose: Read the background wait ceiling from the environment, with a safe default."""
    raw = os.environ.get(BACKGROUND_WAIT_ENV, "").strip()
    if not raw:
        return DEFAULT_BACKGROUND_WAIT_SECONDS
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_BACKGROUND_WAIT_SECONDS
    return value if value >= 0 else DEFAULT_BACKGROUND_WAIT_SECONDS


@dataclass(slots=True)
class _ClaudeRuntime:
    """单个 Claude session 的运行时状态(SDK client / 原生 session id / 锁)。

    由 ``ClaudeProvider._connect`` 创建并存入 ``ClaudeProvider._sessions``,
    在 ``prompt`` / ``cancel`` / ``close`` 中消费。
    """

    client: ClaudeSDKClient
    options: SessionOptions
    cwd: str
    native_session_id: str | None = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    active: bool = False
    needs_reconnect: bool = False
    context_binding: Any = None
    questions: QuestionBroker = field(default_factory=lambda: QuestionBroker("claude"))
    approvals: PermissionBroker = field(default_factory=lambda: PermissionBroker("claude"))
    permission_verified: bool = False
    # Sessions created before isolation keep resuming from the user's own Claude directory.
    external_home: bool = False
    # Identifies this session's computer MCP server to the desktop broker.
    computer_client: str = ""
    swarm_role: str = field(default_factory=current_swarm_role.get)
    # Native background tasks (task_id -> description/type) still running for this turn.
    background: dict[str, dict[str, Any]] = field(default_factory=dict)
    # True between a stage ResultMessage and the follow-up turn its background tasks owe.
    waiting: bool = False
    # task_notification frames whose follow-up ResultMessage has not arrived yet. Each
    # completion produces one result; batched completions yield empty ``num_turns: 0``
    # results first and the last one carries the reply, so the task set alone cannot say
    # whether the final reply was received.
    owed_wakeups: int = 0
    # task_notification frames that arrived while a turn was running. Claude reads such a
    # completion inside that turn (no result of its own) unless the turn ends first, in which
    # case it opens a follow-up turn at once. Which of the two happened is only known after
    # the running turn's result: a follow-up either opens within the settle window or not.
    absorbable_wakeups: int = 0
    # Tasks whose completion notice owes no wake-up. One the CLI reported starting in the
    # foreground is a tool call the turn itself waits for: the turn gets the outcome as that
    # tool's result. One stopped with its run opens no turn: the CLI hands its notice to the
    # model with the next user message. Kept across prompts of one stream, since such a
    # notice may trail the turn or the run it belongs to.
    unowed: set[str] = field(default_factory=set)
    # Set by cancel/close while waiting: the stream was dropped on purpose, not by a crash.
    wait_abandoned: bool = False
    # The model's context window as Claude reports it, and the occupancy last published.
    context_window: int | None = None
    context_reported: tuple[int, int | None] | None = None
    # Names the prompt whose stream takes added messages (``steer``); None when none can.
    steer_turn: str | None = None
    # Messages written to the running stream that Claude has not read into the conversation
    # yet, by the uuid they were sent under. The CLI replays each one when it reads it.
    steers: dict[str, asyncio.Future[None]] = field(default_factory=dict)
    # Set by cancel: the turn was asked to stop, so nothing is read after its result.
    stopping: bool = False


def _steer_needs_paths(text, attachments):
    """Check encoded size before reading the files or building the SDK replay message."""
    bedrock = os.getenv("CLAUDE_CODE_USE_BEDROCK", "").lower() in {"1", "true", "yes"}
    limit = (5 if bedrock else 10) * 1_000_000
    sizes = [4 * ((item["size"] + 2) // 3) for item in attachments]
    # Leave room for the JSON envelope when the CLI echoes the request with its UUID.
    replay_bytes = sum(sizes) + len(json.dumps(text).encode()) + 65536
    return max(sizes, default=0) > limit or replay_bytes > CLAUDE_MESSAGE_BUFFER_BYTES


def _steer_content(text, attachments):
    from PIL import Image

    if _steer_needs_paths(text, attachments):
        return with_local_files(text, attachments)
    blocks = [{"type": "text", "text": text}]
    for item in attachments:
        try:
            with Path(item["path"]).open("rb") as stream:
                if os.fstat(stream.fileno()).st_size != item["size"]:
                    raise ValueError
                with Image.open(stream) as image:
                    if max(image.size) > 8000:
                        return with_local_files(text, attachments)
                stream.seek(0)
                data = stream.read(item["size"] + 1)
                if len(data) != item["size"]:
                    raise ValueError
        except (OSError, ValueError, Image.DecompressionBombError) as error:
            raise SteerRejected(tr("steering.image_unavailable", p0=item["name"])) from error
        blocks.append({"type": "image", "source": {
            "type": "base64", "media_type": item["mimeType"],
            "data": base64.b64encode(data).decode("ascii"),
        }})
    return blocks


class ClaudeProvider:
    """基于 claude-agent-sdk 的 provider, 实现 ``AgentProvider`` 协议。

    由 ``create_provider``(factory.py) 按 ``claude_sdk`` 类型配置实例化并
    注册进 ``AgentAdapter``; 上层通过 ``AgentAdapter`` 调用其会话方法。
    """

    name = "claude"
    provider_type = "claude_sdk"
    native_history = "claude"
    capabilities = PROVIDER_CAPABILITIES["claude_sdk"]

    def __init__(
        self,
        default_model: str | None = None,
        permission_mode: ClaudePermissionMode = "acceptEdits",
        *,
        name: str = "claude",
        models: tuple[str, ...] = (),
        memory_mcp: MemoryMcp | None = None,
    ) -> None:
        """初始化 provider。

        参数:
            default_model: 默认模型 id, 来自 settings 中该 provider 的
                ``model`` 字段(由 ``create_provider`` 传入)。
            permission_mode: 权限模式, 来自配置 ``options.permission_mode``。
            name: provider 名称, 来自 settings providers 字典的 key。
        """
        self.name = name
        self._memory_mcp = memory_mcp
        self._default_model = default_model
        self._models = tuple(dict.fromkeys([*([default_model] if default_model else []), *models]))
        self._permission_mode = permission_mode
        self._sessions: dict[str, _ClaudeRuntime] = {}

    def _launch(self, launch_options: SessionOptions | None) -> dict:
        """Effort and permission mode to start the CLI with, so the session's first option
        update does not restart it (a restart spawns the CLI and its MCP servers again)."""
        if launch_options is None:
            return {}
        effort = launch_options.effort if launch_options.effort in CLAUDE_EFFORTS else None
        permission = launch_options.approval_mode
        if permission not in ClaudePermissionMode.__args__:
            permission = None
        return {"effort": effort, "permission_mode": permission}

    async def create_session(
        self,
        project_path: str,
        model: str | None = None,
        *,
        launch_options: SessionOptions | None = None,
    ) -> ProviderSession:
        """连接一个新的 Claude SDK client, 建立逻辑 session。

        由 ``AgentAdapter.create_session`` 调用。
        参数:
            project_path: 项目工作目录, 由 AgentAdapter 传入, 作为 SDK cwd。
            model: 可选模型 id, 由 AgentAdapter 传入, 覆盖 ``default_model``。
        返回:
            ``ProviderSession``, id 为本地生成的 ``claude_<hex>``(原生
            session id 需等首个 turn 的 ResultMessage 才知道); 由
            AgentAdapter 记录并用于后续 ``prompt`` 路由。
        """
        session_id = f"claude_{secrets.token_hex(6)}"
        self._sessions[session_id] = await self._connect(
            project_path, model, **self._launch(launch_options),
        )
        return ProviderSession(id=session_id)

    async def resume_session(
        self,
        native_session_id: str,
        project_path: str,
        model: str | None = None,
        *,
        launch_options: SessionOptions | None = None,
    ) -> ProviderSession:
        """以 resume 模式连接 SDK client, 恢复既有原生 session。

        由 ``AgentAdapter.resume_session`` 调用。
        参数:
            native_session_id: Claude 原生 session id, 由 AgentAdapter 从
                session store 取出传入, 透传给 SDK 的 ``resume`` 选项。
            project_path: 项目工作目录, 由 AgentAdapter 传入。
            model: 可选模型 id, 由 AgentAdapter 传入。
        返回:
            ``ProviderSession``, id 为本地生成的新逻辑 id, native_id 为传入的
            原生 session id; 由 AgentAdapter 记录并用于后续路由。
        """
        from cleo.integrations.harness_migration import check_resume_migration

        check_resume_migration("claude", native_session_id)
        runtime = await self._connect(
            project_path, model, resume=native_session_id,
            external_home=claude_session_is_external(native_session_id),
            **self._launch(launch_options),
        )
        runtime.native_session_id = native_session_id
        session_id = f"claude_{secrets.token_hex(6)}"
        self._sessions[session_id] = runtime
        return ProviderSession(id=session_id, native_id=native_session_id)

    async def validate_handoff(self, session_id: str) -> None:
        """Check the SDK's actual CLI login without submitting a model/tool turn."""
        from cleo.integrations.claude_cli import process_options, stop_process

        runtime = self._sessions[session_id]
        external = getattr(runtime, "external_home", False)
        transport = getattr(runtime.client, "_transport", None)
        cli = getattr(transport, "_cli_path", None)
        if not cli:
            raise RuntimeError(tr("claude.could_not_confirm_claude_sdk_sign_in_status_the_"))
        process = await asyncio.create_subprocess_exec(
            str(cli),
            "auth",
            "status",
            cwd=runtime.cwd,
            env=claude_environment(dict(os.environ), external=external),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **process_options(),
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), 20)
            try:
                status = json.loads(stdout)
            except (ValueError, UnicodeDecodeError):
                status = None
            if (
                process.returncode
                or not isinstance(status, dict)
                or status.get("loggedIn") is not True
            ):
                detail = diagnostic_text(stderr.decode("utf-8", errors="replace"))
                raise ValueError(
                    tr("claude.claude_sign_in_checks_failed_the_original_harnes")
                    + ("" if external else CLAUDE_LOGIN_HINT) + detail
                )
        finally:
            await stop_process(process)

    async def create_context_session(self, project_path, model, binding):
        if self._memory_mcp is None:
            raise ValueError("Claude context reader is not configured")
        session_id = f"claude_{secrets.token_hex(6)}"
        self._sessions[session_id] = await self._connect(project_path, model, context=binding)
        return ProviderSession(id=session_id)

    async def resume_context_session(self, native_id, project_path, model, binding):
        if self._memory_mcp is None:
            raise ValueError("Claude context reader is not configured")
        runtime = await self._connect(
            project_path, model, resume=native_id, context=binding,
            external_home=claude_session_is_external(native_id),
        )
        runtime.native_session_id = native_id
        session_id = f"claude_{secrets.token_hex(6)}"
        self._sessions[session_id] = runtime
        return ProviderSession(id=session_id, native_id=native_id)

    def session_options(self, session_id: str) -> SessionOptions:
        """Return the model and effort currently applied to a Claude session."""
        return self._sessions[session_id].options

    async def update_session_options(
        self,
        session_id: str,
        *,
        model: str | None = None,
        effort: str | None = None,
        approval_mode: str | None = None,
        sandbox: str | None = None,
    ) -> SessionOptions:
        """Purpose: Apply options with native startup flags when permission policy changes.

        Input: Session ID and requested options. Output: Applied options; resumed history is kept.
        """
        runtime = self._sessions[session_id]
        if effort is not None and effort not in CLAUDE_EFFORTS:
            raise ValueError(f"Unsupported Claude effort: {effort}")
        if sandbox is not None:
            raise ValueError("Claude Agent SDK does not expose a sandbox option.")

        if approval_mode is not None and approval_mode not in ClaudePermissionMode.__args__:
            raise ValueError(f"Unsupported Claude permission mode: {approval_mode}")

        async with runtime.lock:
            current = runtime.options
            next_model = current.model if model is None else model
            next_effort = current.effort if effort is None else effort
            next_permission = current.approval_mode if approval_mode is None else approval_mode
            reconnect = runtime.needs_reconnect or (
                effort is not None and effort != current.effort
            ) or (
                next_permission != current.approval_mode
                and "bypassPermissions" in {next_permission, current.approval_mode}
            )
            # Claude rejects entering bypass mode unless its process launched with that flag.
            # Leaving it also gets a fresh process without the permissive startup option.
            if reconnect:
                await self._reconnect_runtime(runtime, next_model, next_effort, next_permission)
            elif model is not None and model != current.model:
                await runtime.client.set_model(model)
            if not reconnect and approval_mode is not None \
                    and approval_mode != current.approval_mode:
                await runtime.client.set_permission_mode(approval_mode)
            runtime.options = SessionOptions(
                model=next_model,
                effort=next_effort,
                approval_mode=next_permission,
            )
        return runtime.options

    async def _reconnect_runtime(self, runtime, model, effort, permission_mode):
        """Purpose: Replace an SDK stream while retaining history, scope and UI brokers.

        Input: Existing runtime and desired launch options. Output: Fresh connected process
        with the same host-owned task identity; a failed replacement leaves it unchanged.
        """
        with swarm_role(runtime.swarm_role):
            replacement = await self._connect(
                runtime.cwd, model, effort=effort, resume=runtime.native_session_id,
                permission_mode=permission_mode,
                computer_client=runtime.computer_client,
                **({"context": runtime.context_binding} if runtime.context_binding else {}),
                **({"external_home": True} if runtime.external_home else {}),
            )
        try:
            await runtime.client.disconnect()
        except BaseException:
            await replacement.client.disconnect()
            raise
        runtime.client = replacement.client
        replacement.questions.enabled = runtime.questions.enabled
        runtime.questions = replacement.questions
        replacement.approvals.enabled = runtime.approvals.enabled
        runtime.approvals = replacement.approvals
        runtime.permission_verified = replacement.permission_verified
        runtime.context_window = replacement.context_window or runtime.context_window
        runtime.unowed.clear()
        runtime.needs_reconnect = False

    async def rewind(self, session_id: str, *, prompt: str, later: list[str],
                     native_turn_id: str | None = None) -> str | None:
        """Purpose: Continue a session from just before one earlier user message.

        Input: Session, the edited turn's prompt and later prompts, oldest first.
        Output: Native ID of a fork truncated before that message, or None when the first
        message was edited; the original transcript is kept.
        """
        runtime = self._sessions[session_id]
        if runtime.active:
            raise RuntimeError(tr("claude.claude_is_still_running_earlier_messages_cannot_"))
        async with runtime.lock:
            source = runtime.native_session_id
            if not source:
                raise ValueError(tr("claude.the_claude_session_has_not_started_earlier_messa"))
            rows = await self._transcript(runtime, {"action": "list", "session": source})
            entries = [(index, row["text"]) for index, row in reversed(list(enumerate(rows)))
                       if row.get("text")]
            index = locate_turn(entries, prompt, later)
            forked = None if index == 0 else (await self._transcript(runtime, {
                "action": "fork", "session": source, "message": rows[index - 1]["uuid"],
            }))["session"]
            runtime.native_session_id = forked
            options = runtime.options
            await self._reconnect_runtime(
                runtime, options.model, options.effort, options.approval_mode,
            )
        return forked

    async def _transcript(self, runtime: _ClaudeRuntime, request: dict[str, Any]) -> Any:
        """Purpose: Read or fork a transcript under this session's Claude directory.

        Input: Runtime and a list/fork request. Output: Parsed script result.
        """
        from cleo.integrations.claude_cli import process_options, stop_process

        process = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-c", CLAUDE_TRANSCRIPT_SCRIPT,
            cwd=runtime.cwd,
            env=claude_environment(dict(os.environ), external=runtime.external_home),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            **process_options(),
        )
        try:
            stdout, stderr = await asyncio.wait_for(
                process.communicate(json.dumps({**request, "cwd": runtime.cwd}).encode()), 60,
            )
        finally:
            await stop_process(process)
        if process.returncode:
            detail = diagnostic_text(stderr.decode("utf-8", errors="replace"))
            raise RuntimeError(tr(
                "claude.could_not_read_the_claude_conversation_record_no",
            ) + detail)
        return json.loads(stdout)

    async def account_usage(self):
        """Purpose: The signed-in account's plan usage windows, without a task session.

        Input: None. Output: ``RateLimitWindowUsage`` rows in the server's order.
        """
        from cleo.integrations.harnesses.claude_usage import read_claude_usage

        return await read_claude_usage(env=claude_environment(dict(os.environ)))

    async def list_models(self, project_path: str = ".") -> tuple[HarnessModel, ...]:
        """Purpose: Combine live Claude choices with explicitly configured model IDs.

        Input: Project directory used by the discovery session.
        Output: Selectable models; connection errors remain visible to the caller.
        """
        from cleo.integrations.harnesses.claude_models import discover_claude_models

        discovered = await discover_claude_models(
            project_path, env=claude_environment(dict(os.environ)),
        )
        models = {model.id: model for model in discovered}
        configured = tuple(
            HarnessModel(
                id=model,
                display_name=model,
                description="Configured in harnesses.json",
                is_default=model == self._default_model,
                default_effort="high",
                supported_efforts=CLAUDE_EFFORTS,
                available=None,
                availability_source="configured_only",
            )
            for model in self._models
        )
        for model in configured:
            models.setdefault(model.id, model)
        if not models:
            models["default"] = HarnessModel(
                id="default",
                display_name=tr("claude.claude_default_model"),
                is_default=True,
                description=tr("claude.claude_did_not_provide_a_model_catalog_using_its"),
                default_effort=None,
                supported_efforts=(),
            )
        return tuple(models.values())

    async def prompt(
        self,
        session_id: str,
        prompt: str,
        on_event: EventCallback | None = None,
    ) -> ProviderTurn:
        """Purpose: Consume one user turn plus the follow-up turns its background tasks wake.
        Input: Logical session ID, user prompt and optional event callback.
        Output: ProviderTurn with native ID, events and redacted terminal errors;
            raises RuntimeError if the SDK ends without a ResultMessage.

        A ``ResultMessage`` ends a Claude Code turn, not necessarily the work: background
        shells and agents keep running and, when one finishes, the CLI wakes the model for
        another turn on the same stream. Those stage results, task notifications and the
        final reply all belong to this prompt, so the loop keeps consuming until a result
        arrives with no background task left, the wait ceiling passes, or the run is
        cancelled. Questions and approvals stay answerable across stage boundaries.

        The same holds for messages added while the turn runs (``steer``): Claude reads one
        at the next tool result, or, when the turn ends first, opens a turn for it at once.
        A result that arrives before this prompt's own (a turn the CLI ran for a background
        notice before it read the prompt) is not this prompt's answer and is skipped.
        """
        runtime = self._sessions[session_id]
        events: list[AgentEvent] = []
        response_parts: list[str] = []
        result_message: ResultMessage | None = None
        last_turn_id: str | None = None
        stage = 0
        cancelled_while_waiting = False
        timed_out_reason: str | None = None
        wait_ceiling = background_wait_seconds()
        steer_turn = f"claude_steer_{secrets.token_hex(6)}"
        # Whether the stream has answered this prompt yet; steering opens with its first frame.
        announced = False
        # Within the CLI turn now running: whether Claude has written anything, and whether a
        # steered message opened it (then its result answers that message, not a wake-up).
        turn_output = False
        steer_opened = False
        # Whether the CLI has a turn under way: from the frame that opens one to its result.
        turn_open = False
        # Model of the conversation's own latest request; its window is the one that fills.
        context_model: str | None = None

        async with runtime.lock:
            if runtime.needs_reconnect:
                try:
                    await self._reconnect_runtime(runtime, runtime.options.model,
                                                  runtime.options.effort,
                                                  runtime.options.approval_mode)
                except Exception as error:
                    # Nothing reached Claude: the message may be sent again (#183).
                    raise TurnRejectedError(str(error)) from error
            runtime.active = True
            runtime.background.clear()
            runtime.owed_wakeups = 0
            runtime.absorbable_wakeups = 0
            runtime.waiting = False
            runtime.wait_abandoned = False
            runtime.stopping = False
            runtime.context_reported = None

            async def question_event(event):
                events.append(event)
                await emit_event(on_event, event)

            async def publish(event: AgentEvent) -> None:
                events.append(event)
                await emit_event(on_event, event)

            async def publish_context(used: int) -> None:
                # One request can arrive as several messages; publish each reading once.
                reading = (used, runtime.context_window)
                if reading == runtime.context_reported:
                    return
                runtime.context_reported = reading
                await publish(AgentEvent(
                    provider=self.name, type="status", data=context_usage_data(*reading),
                ))

            runtime.questions.bind(
                question_event if runtime.questions.enabled and on_event else None,
            )
            runtime.approvals.callback = question_event
            runtime.approvals.reviewed_items.clear()
            try:
                await runtime.client.query(prompt)
                stream = runtime.client.receive_messages()
                loop = asyncio.get_running_loop()
                deadline = None
                # True while the wait is only for a follow-up turn that may never open.
                settling = False
                # Thinking already shown delta by delta; its finished block is not sent again.
                streamed_thinking = False
                while True:
                    if runtime.waiting:
                        remaining = max(deadline - loop.time(), 0)
                        try:
                            async with asyncio.timeout(remaining):
                                message = await anext(stream)
                        except TimeoutError:
                            if settling:
                                # No follow-up opened: the running turn read the notices
                                # itself, so its result was the final one.
                                break
                            timed_out_reason = tr(
                                "claude.background_tasks_exceeded_the_wait_limit",
                                p0=int(wait_ceiling),
                            )
                            await self._abandon_background(runtime, publish, timed_out_reason)
                            break
                        except (StopAsyncIteration, Exception) as exc:
                            if settling and (runtime.wait_abandoned
                                             or isinstance(exc, StopAsyncIteration)):
                                # The reply was already complete; only the stream is gone.
                                runtime.waiting = False
                                runtime.needs_reconnect = True
                                break
                            if not runtime.wait_abandoned:
                                if isinstance(exc, StopAsyncIteration):
                                    raise RuntimeError(
                                        "Claude Agent SDK stream ended while background tasks "
                                        "still owed a reply"
                                    ) from None
                                raise
                            cancelled_while_waiting = True
                            await self._abandon_background(
                                runtime, publish,
                                tr("claude.background_task_ended_with_the_run"), disconnect=False,
                            )
                            break
                        # Any frame while waiting (progress, notification, wake-up turn)
                        # restarts the ceiling; the wait counts silence, not total time.
                        # A settle window is not extended: only a follow-up turn ends it.
                        if not settling:
                            deadline = loop.time() + wait_ceiling
                    else:
                        try:
                            message = await anext(stream)
                        except StopAsyncIteration:
                            if result_message is None:
                                # The CLI went away mid-turn (first turn or a follow-up): the
                                # stream is dead, so the next prompt must reconnect.
                                raise RuntimeError(
                                    "Claude Agent SDK did not return a ResultMessage"
                                ) from None
                            break
                    if not announced:
                        # The CLI is answering: from here on it takes messages for this turn.
                        announced = True
                        runtime.steer_turn = steer_turn
                        await emit_event(on_event, AgentEvent(
                            provider=self.name, type="runtime_turn_started",
                            data={"native_turn_id": steer_turn},
                        ))
                    if isinstance(message, SystemMessage):
                        if message.subtype == "init":
                            turn_open = True
                            native_id = message.data.get("session_id")
                            if isinstance(native_id, str) and native_id:
                                runtime.native_session_id = native_id
                            if runtime.waiting:
                                # A second init on the same stream opens the follow-up turn.
                                # Its result is now the one that counts: a stream that ends
                                # before it must not pass the stage result off as final.
                                runtime.waiting = False
                                settling = False
                                result_message = None
                        else:
                            await self._track_background(runtime, message, publish)
                    elif isinstance(message, StreamEvent):
                        # A subagent's partial output belongs to its own tool item, not here.
                        if message.parent_tool_use_id is not None:
                            continue
                        if runtime.waiting:
                            runtime.waiting = False
                            settling = False
                            result_message = None
                        turn_output = turn_open = True
                        partial = self._partial_event(message.event)
                        if partial is not None:
                            streamed_thinking = streamed_thinking or partial.type == "thought"
                            events.append(partial)
                            await emit_event(on_event, partial)
                    elif isinstance(message, AssistantMessage):
                        if runtime.waiting:
                            runtime.waiting = False
                            settling = False
                            result_message = None
                        turn_output = turn_open = True
                        # A subagent's requests fill its own window, not this conversation's.
                        used = (request_input_tokens(getattr(message, "usage", None))
                                if message.parent_tool_use_id is None else None)
                        if used is not None:
                            context_model = message.model
                            await publish_context(used)
                        for block in message.content:
                            if (isinstance(block, ThinkingBlock) and streamed_thinking
                                    and message.parent_tool_use_id is None):
                                streamed_thinking = False
                                continue
                            event = self._block_event(block)
                            if event is None:
                                continue
                            events.append(event)
                            if event.type == "agent_message" and event.text:
                                response_parts.append(event.text)
                            await emit_event(on_event, event)
                            if isinstance(block, ToolUseBlock) and block.name == "TodoWrite":
                                todos = block.input.get("todos")
                                if isinstance(todos, list):
                                    plan = AgentEvent(
                                        provider=self.name, type="plan_update", data={"plan": [
                                            {"step": todo.get("content"),
                                             "status": todo.get("status")}
                                            for todo in todos if isinstance(todo, dict)
                                        ]},
                                    )
                                    events.append(plan)
                                    await emit_event(on_event, plan)
                    elif isinstance(message, UserMessage) and message.uuid in runtime.steers:
                        # The CLI replays a message when it reads it into the conversation:
                        # at a tool result inside the running turn, or as the first thing of
                        # a turn it opens for the message once the running one has ended.
                        read = runtime.steers.pop(message.uuid)
                        if runtime.waiting:
                            runtime.waiting = False
                            settling = False
                            result_message = None
                        steer_opened = steer_opened or not turn_output
                        turn_open = True
                        if not read.done():
                            read.set_result(None)
                    elif isinstance(message, UserMessage) and isinstance(message.content, list):
                        # SDK tool results arrive as user messages, not assistant blocks.
                        for block in message.content:
                            if isinstance(block, ToolResultBlock):
                                event = self._block_event(block)
                                reviewed = block.tool_use_id in runtime.approvals.reviewed_items
                                if not block.is_error and not reviewed:
                                    event.data["permission"] = {
                                        "source": tr("claude.claude_backend"),
                                        "policy": runtime.options.approval_mode,
                                        "decision": "accept",
                                    }
                                events.append(event)
                                await emit_event(on_event, event)
                    elif isinstance(message, ResultMessage):
                        origin = getattr(message, "origin", None)
                        origin_kind = origin.get("kind") if isinstance(origin, dict) else None
                        runtime.native_session_id = message.session_id
                        turn_open = False
                        if stage == 0 and origin_kind not in (None, "human"):
                            # The result of this prompt's own turn is a user's, and it has
                            # not arrived yet: the CLI ran this turn for something else before
                            # it read the prompt. A resumed session whose background task
                            # ended with the previous stream reports that end first (#253).
                            # Taken for the answer, it would end the turn with no reply and
                            # leave the real one to be read by the next prompt.
                            if runtime.absorbable_wakeups > 0:
                                runtime.absorbable_wakeups -= 1
                            turn_output = steer_opened = False
                            continue
                        result_message = message
                        last_turn_id = message.uuid or last_turn_id
                        # The result names each model's window; a model switch changes it.
                        entry = (getattr(message, "model_usage", None) or {}).get(context_model)
                        window = entry.get("contextWindow") if isinstance(entry, dict) else None
                        if isinstance(window, int) and window > 0:
                            runtime.context_window = window
                            if runtime.context_reported is not None:
                                await publish_context(runtime.context_reported[0])
                        # Zero-turn background notification results are bookkeeping frames.
                        # Preserve any nonzero telemetry, even if the CLI reports no turns.
                        has_activity = message.num_turns or message.total_cost_usd or any(
                            (message.usage or {}).get(field) for field in (
                                "input_tokens", "output_tokens", "total_tokens",
                                "cache_read_input_tokens", "cache_creation_input_tokens",
                            )
                        )
                        if has_activity and (
                            message.usage or message.total_cost_usd is not None
                        ):
                            usage_event = AgentEvent(provider="claude", type="usage", data={
                                "usage": message.usage,
                                "call_id": getattr(message, "uuid", None) or secrets.token_hex(16),
                                "total_cost_usd": message.total_cost_usd,
                            })
                            events.append(usage_event)
                            await emit_event(on_event, usage_event)
                        for denial in message.permission_denials or []:
                            if not isinstance(denial, dict):
                                continue
                            item_id = str(denial.get("tool_use_id") or "")
                            if item_id and item_id in runtime.approvals.reviewed_items:
                                continue
                            request = runtime.approvals.request(
                                itemId=item_id, command=str(denial.get("tool_name") or tr(
                                    "claude.tool",
                                )),
                                permissions=denial.get("tool_input"),
                                reason=tr(
                                    "claude.the_backend_permission_policy_denied_this_reques",
                                ),
                            )
                            await runtime.approvals.record(
                                request, "decline", source="native_policy",
                                policy=runtime.options.approval_mode,
                            )
                        # A turn opened by a steered message answers that message; any
                        # other follow-up turn is a background task waking the model.
                        if origin_kind == "task-notification" or (
                            stage > 0 and origin_kind is None and not steer_opened
                        ):
                            # One result per task_notification; empty ``num_turns: 0`` results
                            # precede the reply when completions are answered together.
                            if runtime.owed_wakeups > 0:
                                runtime.owed_wakeups -= 1
                            elif runtime.absorbable_wakeups > 0:
                                runtime.absorbable_wakeups -= 1
                        turn_output = steer_opened = False
                        ended = (message.is_error or message.stop_reason == "cancelled"
                                 or runtime.stopping)
                        if not runtime.background and runtime.owed_wakeups <= 0:
                            noticed = runtime.absorbable_wakeups > 0 and wait_ceiling > 0
                            if ended or not (noticed or runtime.steers):
                                # A stopped or failed turn does not go on into the messages
                                # Claude had not read: they end with the stream (see finally).
                                break
                            # Every notice left arrived while a turn was running. The turn
                            # that just ended may have read them all; a follow-up turn, if
                            # one is queued, opens at once. So does the turn for a steered
                            # message the ended one never read.
                            if stage == 0:
                                stage = 1
                            settling = True
                            runtime.waiting = True
                            deadline = loop.time() + (
                                STEER_OPEN_SECONDS if runtime.steers else ABSORBED_SETTLE_SECONDS
                            )
                            continue
                        settling = False
                        if message.is_error or message.stop_reason == "cancelled":
                            # The turn ended abnormally while tasks still run: their later
                            # wake-ups must not be read as the next user turn's reply.
                            await self._abandon_background(
                                runtime, publish, tr("claude.background_task_ended_with_the_run"),
                            )
                            break
                        if message.num_turns or message.result:
                            stage += 1
                            await publish(AgentEvent(
                                provider=self.name, type="status",
                                text=tr(
                                    "claude.this_reply_stage_ended_background_tasks_still_r",
                                    p0=len(runtime.background),
                                ),
                                data={
                                    "provider_event_type": "claude/stage_completed",
                                    "payload": {
                                        "stage": stage,
                                        "result": message.result,
                                        "origin": origin if isinstance(origin, dict) else None,
                                        "owed_wakeups": runtime.owed_wakeups,
                                        "tasks": [
                                            {"id": task_id, **info}
                                            for task_id, info in runtime.background.items()
                                        ],
                                    },
                                },
                            ))
                        elif stage == 0:
                            stage = 1
                        if wait_ceiling <= 0:
                            await self._abandon_background(
                                runtime, publish,
                                tr("claude.background_tasks_exceeded_the_wait_limit", p0=0),
                            )
                            break
                        runtime.waiting = True
                        deadline = loop.time() + wait_ceiling
            except asyncio.CancelledError:
                # The run was stopped. Interrupting the turn and reading the stream to its
                # result ends it in milliseconds and leaves the process for the next message;
                # dropping the process took seconds, and as long again to resume the session.
                runtime.steer_turn = None
                clean = False
                try:
                    clean = await self._stop_turn(
                        runtime, turn_open=turn_open,
                        awaiting_own_result=stage == 0 and result_message is None,
                    )
                finally:
                    if not clean:
                        runtime.needs_reconnect = True
                        await runtime.client.disconnect()
                raise
            except BaseException:
                # A broken stream may retain denials and its final ResultMessage.
                # A later query must resume history on a new stream, never consume that tail.
                runtime.steer_turn = None
                runtime.needs_reconnect = True
                await runtime.client.disconnect()
                raise
            finally:
                # No message is taken from here on: one written now would open a turn that
                # nobody reads, and its reply would be the next prompt's first frames.
                runtime.steer_turn = None
                unread, runtime.steers = runtime.steers, {}
                runtime.waiting = False
                runtime.background.clear()
                runtime.owed_wakeups = 0
                runtime.absorbable_wakeups = 0
                try:
                    if unread and not runtime.needs_reconnect:
                        # Claude still holds messages it never read into this turn and would
                        # run them on its own. They end with the stream instead.
                        runtime.needs_reconnect = True
                        await runtime.client.disconnect()
                finally:
                    for read in unread.values():
                        if not read.done():
                            read.set_exception(RuntimeError(
                                "The Claude turn ended before it read this message"
                            ))
                    await runtime.questions.cancel_all()
                    runtime.questions.callback = None
                    await runtime.approvals.cancel_all()
                    runtime.approvals.callback = None
                    runtime.active = False

        turn_id = last_turn_id or f"claude_turn_{secrets.token_hex(6)}"
        if timed_out_reason is not None:
            # The stage reply stays in the timeline, but the work never produced its final
            # reply: a "completed" turn here would present a partial answer as the whole.
            return ProviderTurn(
                native_session_id=runtime.native_session_id, turn_id=turn_id,
                status="failed", response=None, error=timed_out_reason, events=tuple(events),
            )
        if cancelled_while_waiting:
            return ProviderTurn(
                native_session_id=runtime.native_session_id, turn_id=turn_id,
                status="cancelled", response=None, error=None, events=tuple(events),
            )
        if result_message is None:
            raise RuntimeError("Claude Agent SDK did not return a ResultMessage")
        response = result_message.result or "".join(response_parts) or None
        error = None
        if result_message.is_error:
            error = diagnostic_text(
                "; ".join(result_message.errors or [])
                or result_message.result
                or f"Claude SDK result: {result_message.subtype}",
                prompt=prompt,
            )
        status = "failed" if result_message.is_error else "completed"
        # Why the CLI says the turn ended; older ones do not say.
        reason = getattr(result_message, "terminal_reason", None)
        if result_message.stop_reason == "cancelled":
            status = "cancelled"
        elif runtime.stopping and (
            reason in _ABORTED_REASONS if reason else result_message.is_error
        ):
            # The interrupt ends the turn with an execution error; it was stopped, not broken.
            status, error = "cancelled", None
        if status != "completed":
            response = None
        return ProviderTurn(
            native_session_id=result_message.session_id,
            turn_id=turn_id,
            status=status,
            response=response,
            error=error,
            events=tuple(events),
        )

    async def _track_background(
        self, runtime: _ClaudeRuntime, message: SystemMessage, publish,
    ) -> None:
        """Purpose: Mirror the CLI's background-task frames into the turn's tool items.

        Input: A non-init ``SystemMessage`` and the turn's event publisher. Output: None.
        ``task_started`` (backgrounded) and ``background_tasks_changed`` register tasks as
        running tool items; ``task_notification`` and a terminal ``task_updated`` close them
        with the CLI's summary. Other system frames (progress, hooks, token counts) are ignored.
        """
        data = message.data if isinstance(message.data, dict) else {}
        subtype = message.subtype
        # Ambient tasks (session-wide watchers) are not this turn's work: the CLI reports them
        # in the same frames, but a turn must not wait for them.
        if data.get("ambient") is True:
            return
        if subtype == "task_started":
            task_id = str(data.get("task_id") or "")
            if data.get("is_backgrounded") and task_id and task_id not in runtime.background:
                runtime.unowed.discard(task_id)
                await self._background_started(runtime, publish, data)
            elif data.get("is_backgrounded") is False and task_id:
                runtime.unowed.add(task_id)
        elif subtype == "background_tasks_changed":
            tasks = data.get("tasks")
            if not isinstance(tasks, list):
                return
            live = {str(task["task_id"]): task for task in tasks
                    if isinstance(task, dict) and task.get("task_id")
                    and task.get("ambient") is not True}
            for task_id, task in live.items():
                if task_id not in runtime.background:
                    # Listed here it runs in the background, whatever it started as.
                    runtime.unowed.discard(task_id)
                    await self._background_started(runtime, publish, task)
            for task_id in [task_id for task_id in runtime.background if task_id not in live]:
                await self._background_finished(
                    runtime, publish, task_id,
                    runtime.background[task_id].get("status") or "completed",
                    tr("claude.background_task_finished"),
                )
        elif subtype == "task_notification":
            task_id = str(data.get("task_id") or "")
            if task_id in runtime.unowed:
                # A foreground task: the turn that ran it already has its outcome as the
                # tool's result. Counted as a notice that may open a follow-up turn, it held
                # every turn with a longer command open for the settle window after its
                # reply. Or a task stopped with its run, which opens no turn either.
                runtime.unowed.discard(task_id)
                if task_id in runtime.background:
                    status = str(data.get("status") or "stopped")
                    await self._background_finished(
                        runtime, publish, task_id, status, str(data.get("summary") or status),
                    )
                return
            # A notice that reaches an idle session wakes the model for a turn of its own,
            # whether or not the task was seen start. One that arrives while a turn runs is
            # usually read inside that turn and then has no result of its own.
            if runtime.waiting:
                runtime.owed_wakeups += 1
            else:
                runtime.absorbable_wakeups += 1
            if task_id in runtime.background:
                status = str(data.get("status") or "completed")
                await self._background_finished(
                    runtime, publish, task_id, status, str(data.get("summary") or status),
                )
        elif subtype == "task_updated":
            patch = data.get("patch")
            status = patch.get("status") if isinstance(patch, dict) else None
            task_id = str(data.get("task_id") or "")
            if (isinstance(patch, dict) and patch.get("is_backgrounded")
                    and task_id not in runtime.background):
                runtime.unowed.discard(task_id)
            if status in _TERMINAL_TASK_STATUSES and task_id in runtime.background:
                # The notification (with the CLI's summary) or the next snapshot closes
                # the item; until then the task still owes the model a wake-up turn.
                runtime.background[task_id]["status"] = str(status)

    async def _background_started(self, runtime, publish, task: dict[str, Any]) -> None:
        task_id = str(task["task_id"])
        info = {
            "description": str(task.get("description") or ""),
            "task_type": str(task.get("task_type") or ""),
            "tool_use_id": str(task.get("tool_use_id") or ""),
        }
        runtime.background[task_id] = info
        await publish(AgentEvent(provider=self.name, type="tool_call", data={
            "id": task_id,
            "name": tr("claude.background_task"),
            "input": info["description"] or info["task_type"] or task_id,
            "task_type": info["task_type"],
            "tool_use_id": info["tool_use_id"],
            "provider_event_type": "task_started",
        }))

    async def _background_finished(
        self, runtime, publish, task_id: str, status: str, summary: str,
    ) -> None:
        info = runtime.background.pop(task_id, {})
        failed = status not in {"completed", "success"}
        await publish(AgentEvent(provider=self.name, type="tool_result", data={
            "tool_use_id": task_id,
            "output": summary,
            "status": "failed" if failed else "completed",
            "task_status": status,
            "task_type": info.get("task_type", ""),
            "provider_event_type": "task_notification",
        }))

    async def _abandon_background(
        self, runtime, publish, reason: str, *, disconnect: bool = True,
    ) -> None:
        """Purpose: End a turn whose background tasks will not be waited for any longer.

        Input: Runtime with tasks still registered and the user-facing reason. Output: None.
        The remaining tasks are closed as failed tool items and the stream is dropped (unless
        cancel/close already did) so the CLI's later wake-ups cannot leak into a later prompt;
        the next prompt resumes the native history on a fresh process.
        """
        for task_id in list(runtime.background):
            await self._background_finished(runtime, publish, task_id, "stopped", reason)
        await publish(AgentEvent(
            provider=self.name, type="status", text=reason,
            data={"provider_event_type": "claude/background_abandoned", "payload": {}},
        ))
        runtime.waiting = False
        runtime.needs_reconnect = True
        if disconnect:
            await runtime.client.disconnect()

    async def _stop_turn(
        self, runtime: _ClaudeRuntime, *, turn_open: bool, awaiting_own_result: bool,
    ) -> bool:
        """Purpose: End a stopped run on a stream the next prompt can use.

        Input: Runtime, whether the CLI has a turn under way, and whether the prompt's own
        turn has yet to end. Output: True when nothing of this run is left on the stream: its
        background tasks were stopped, the running turn was interrupted and its result read.
        This is what Claude Code does itself: Esc interrupts the turn, and tasks are stopped
        one by one; neither ends the process. False when the stream must be dropped instead:
        unread messages or a finished task's notice would still open a turn on it, the
        prompt may not have been read yet (an interrupt would miss it), a request failed, or
        the stream did not show in time that the tasks and the turn had ended.

        A stopped task opens no turn: the CLI hands its notice to the model with the next
        user message.
        """
        if runtime.steers or runtime.owed_wakeups > 0 or runtime.absorbable_wakeups > 0:
            return False
        if not turn_open and awaiting_own_result:
            return False

        def running() -> set[str]:
            # The CLI may report a stopped task's end by its status alone.
            return {task_id for task_id, task in runtime.background.items()
                    if task.get("status") not in _TERMINAL_TASK_STATUSES}

        try:
            async with asyncio.timeout(INTERRUPT_SECONDS):
                # A tool waiting for the user's answer cannot be interrupted until it has one.
                await runtime.questions.cancel_all()
                await runtime.approvals.cancel_all()
                asked = running()
                for task_id in asked:
                    runtime.unowed.add(task_id)
                    await runtime.client.stop_task(task_id)
                if turn_open:
                    await runtime.client.interrupt()
                if not turn_open and not asked:
                    return True
                async for message in runtime.client.receive_messages():
                    if isinstance(message, SystemMessage) and message.subtype != "init":
                        await self._track_background(runtime, message, _discard)
                        # A task the turn started as it was being stopped ends with it too.
                        for task_id in running() - asked:
                            asked.add(task_id)
                            runtime.unowed.add(task_id)
                            await runtime.client.stop_task(task_id)
                    elif isinstance(message, ResultMessage):
                        origin = getattr(message, "origin", None)
                        kind = origin.get("kind") if isinstance(origin, dict) else None
                        if awaiting_own_result and kind not in (None, "human"):
                            continue  # A turn from before the prompt (#253), not the stopped one.
                        runtime.native_session_id = message.session_id
                        turn_open = False
                    if not turn_open and not running():
                        return True
        except TimeoutError:
            return False
        except Exception:
            return False
        return False

    async def steer(
        self, session_id: str, text: str, expected_turn_id: str, *, attachments=None,
    ) -> asyncio.Future[None] | SteerViaPaths:
        """Purpose: Write a user message into the running turn.

        Input: Session, the message, and the turn id ``prompt`` announced for this run.
        Output: Once the message is written, a future that resolves when Claude has read it:
        the CLI then replays it, and it is in the native transcript, read at a tool result of
        the running turn or as the start of the turn the CLI opens for it when the running one
        ended first. The future fails when the turn ends, stops or breaks with the message
        unread: whether Claude took it is then unknown, and it is never written again.
        Raises SteerRejected when that turn is not taking messages (nothing was written).
        """
        runtime = self._sessions[session_id]
        if runtime.steer_turn is None or runtime.steer_turn != expected_turn_id:
            raise SteerRejected(tr("service.the_target_run_ended_the_instruction_was_not_del"))
        content = text
        if attachments:
            # Keep image bytes out of receipts and logs. Claude expects image
            # blocks in the user message, with base64 only on the SDK transport.
            content = await asyncio.to_thread(_steer_content, text, attachments)
            if runtime.steer_turn != expected_turn_id:
                raise SteerRejected(tr("service.the_target_run_ended_the_instruction_was_not_del"))
        identifier = str(uuid.uuid4())
        read = asyncio.get_running_loop().create_future()
        # A caller that stopped waiting leaves the outcome unread; that is not an error to log.
        read.add_done_callback(lambda done: done.cancelled() or done.exception())
        # Registered before the write: a result that arrives meanwhile must wait for it.
        runtime.steers[identifier] = read

        async def message():
            yield {"type": "user", "message": {"role": "user", "content": content},
                   "parent_tool_use_id": None, "uuid": identifier}

        try:
            await runtime.client.query(message())
        except BaseException:
            if runtime.steers.pop(identifier, None) is not None:
                read.cancel()
            raise
        if attachments and isinstance(content, str):
            return SteerViaPaths(read)
        return read

    async def cancel(self, session_id: str) -> None:
        """中断 session 中正在运行的 turn。

        由 ``AgentAdapter.cancel`` 调用。
        参数:
            session_id: 目标逻辑 session id; 仅当 turn 处于 active 时调用
                SDK 的 ``interrupt``。
        """
        runtime = self._sessions[session_id]
        await runtime.questions.cancel_all()
        await runtime.approvals.cancel_all()
        if runtime.active and runtime.waiting:
            # No turn is running to interrupt; the stream only owes a background wake-up.
            # Dropping it ends the wait and keeps that wake-up out of the next prompt.
            await self._drop_waiting_stream(runtime)
        elif runtime.active:
            # Messages Claude has not read would open a turn of their own after the interrupt.
            runtime.stopping = True
            await runtime.client.interrupt()

    async def _drop_waiting_stream(self, runtime: _ClaudeRuntime) -> None:
        runtime.wait_abandoned = True
        runtime.waiting = False
        runtime.needs_reconnect = True
        await runtime.client.disconnect()

    async def close(self, session_id: str) -> None:
        """断开 SDK client 连接并移除 session。

        由 ``AgentAdapter.close`` / ``AgentAdapter.aclose`` 调用。
        参数:
            session_id: 目标逻辑 session id; 不存在则静默返回, turn 运行中
                则先 interrupt 再 disconnect。
        """
        runtime = self._sessions.pop(session_id, None)
        if runtime is None:
            return
        await runtime.questions.cancel_all()
        await runtime.approvals.cancel_all()
        if runtime.active and runtime.waiting:
            runtime.wait_abandoned = True
        elif runtime.active:
            await runtime.client.interrupt()
        await runtime.client.disconnect()

    async def resolve_question(self, session_id: str, question_id: str, answers: dict) -> dict:
        return await self._sessions[session_id].questions.resolve(question_id, answers)

    def pending_questions(self, session_id: str) -> list[dict]:
        return self._sessions[session_id].questions.list_pending()

    async def enable_questions(self, session_id: str) -> None:
        self._sessions[session_id].questions.enabled = True

    async def enable_user_approvals(self, session_id: str) -> None:
        self._sessions[session_id].approvals.enabled = True

    def permission_capabilities(self, session_id: str) -> dict:
        """Purpose: Describe native verification without inventing a supported-mode list.

        Input: Connected session ID. Output: A note distinguishing current mode from auto support.
        """
        verified = self._sessions[session_id].permission_verified
        return {"reason": (tr(
            "claude.claude_s_current_permissions_were_verified",
        ) if verified else "") +
                tr("claude.claude_checks_permissions_when_switching_automat")}

    async def resolve_approval(self, session_id: str, approval_id: str, decision: str) -> dict:
        return await self._sessions[session_id].approvals.resolve(approval_id, decision)

    async def _connect(
        self,
        project_path: str,
        model: str | None,
        effort: str | None = None,
        resume: str | None = None,
        permission_mode: ClaudePermissionMode | None = None,
        context=None,
        external_home: bool = False,
        computer_client: str | None = None,
    ) -> _ClaudeRuntime:
        """Purpose: Connect a Claude SDK transport with host-scoped MCP tools.

        Input:
            project_path, model, effort, permission_mode: Native launch configuration.
            resume: Optional native history to resume.
            context: Optional host-bound context reader scope.
            external_home: Compatibility flag; sessions use the configured native home.
            computer_client: Existing host key for a transport replacement; omitted for
                a newly registered session, which receives its own random identity.
        Output:
            Connected runtime for the caller to register; no host ownership is changed.
        """
        questions = QuestionBroker(self.name)
        approvals = PermissionBroker(self.name)

        async def ask_hook(input_data, _tool_use_id, _context):
            # AskUserQuestion must reach the callback even under permissive tool policies.
            return {
                "hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask"}
            }

        from cleo.workflows.receipts import (
            ITEMS_TOOL,
            VERDICT_TOOL,
            current_receipt,
            read_only_submissions,
        )
        # Capture the attempt at connection time. The SDK invokes the callback on its own
        # task, and the node may switch to plan mode only after the connection opens.
        required = read_only_submissions.get()
        names = (ITEMS_TOOL, VERDICT_TOOL) if required is None else required
        receipt_tools = [f"mcp__cleo__{name}" for name in names
                         if current_receipt.get() and self._memory_mcp]

        async def can_use_tool(tool_name, input_data, context):
            if tool_name in receipt_tools:
                return PermissionResultAllow(updated_input=input_data)
            if (
                memory
                and memory.context
                and tool_name
                in {
                    "mcp__cleo__handoff_read",
                    "mcp__cleo__handoff_search",
                }
            ):
                # The process-bound reader validates scope and arguments. This grant
                # neither changes general memory access nor authorizes file/command tools.
                return PermissionResultAllow(updated_input=input_data)
            if tool_name != "AskUserQuestion":
                request = approvals.request(
                    itemId=str(getattr(context, "tool_use_id", "") or ""), cwd=project_path,
                    title=getattr(context, "title", None) or tr(
                        "claude.allow_use_of_value",
                        p0=tool_name,
                    ),
                    command=str(input_data.get("command") or input_data.get("file_path")
                                or json.dumps(input_data, ensure_ascii=False)),
                    permissions=input_data,
                    reason=getattr(context, "decision_reason", None)
                    or getattr(context, "description", None) or tr(
                        "claude.claude_requests_your_confirmation",
                    ),
                )
                if tool_name == "ExitPlanMode" and required is not None:
                    # A read-only workflow step has no plan approver. An unavailable
                    # approval would cancel the turn before it can return its work.
                    await approvals.record(request, "decline", source="policy", policy="plan")
                    message = ("This workflow step is read-only. Stay in plan mode and "
                               "complete the task directly without requesting plan approval.")
                    if required:
                        message += f" Before replying, call {' and '.join(required)}."
                    return PermissionResultDeny(message=message, interrupt=False)
                decision = await approvals.ask(request)
                if decision == "accept":
                    return PermissionResultAllow(updated_input=input_data)
                return PermissionResultDeny(
                    message=tr(
                        "claude.the_user_denied_or_cancelled_this_request",
                    ), interrupt=decision == "cancel",
                )
            try:
                normalized = normalize_questions(input_data.get("questions"), claude=True)
            except ValueError as exc:
                return PermissionResultDeny(message=str(exc))
            answers = await questions.ask(
                normalized,
                native_id=str(getattr(context, "tool_use_id", "") or ""),
            )
            if answers is None:
                return PermissionResultDeny(message=tr(
                    "claude.the_user_did_not_submit_an_answer_ask_again_in_t",
                ))
            return PermissionResultAllow(
                updated_input={
                    **input_data,
                    "answers": {q["question"]: ", ".join(answers[q["id"]]) for q in normalized},
                }
            )

        memory = (
            self._memory_mcp.for_context(context)
            if context and self._memory_mcp
            else self._memory_mcp
        )
        # Task identity belongs to the logical runtime, not its replaceable SDK stream.
        # The bound MCP servers must retain the key already registered by bind_parent.
        computer_client = computer_client or secrets.token_hex(16)
        servers = memory.claude_servers(computer_client) if memory else {}
        host = (memory.host_context(computer="cleo_computer" in servers) if memory
                else HostContext(role=current_swarm_role.get()))
        options = ClaudeAgentOptions(
            max_buffer_size=CLAUDE_MESSAGE_BUFFER_BYTES,
            cwd=project_path,
            # Native discovery keeps explicit-only and automatic skills distinct.
            setting_sources=["user", "project"],
            # Claude Code's own system prompt, with Cleo's guidance after it (ADR 0028). Left
            # unset, the SDK would start Claude with an empty system prompt instead.
            system_prompt={"type": "preset", "preset": "claude_code",
                           "append": host_guidance(context=host)},
            model=model or self._default_model,
            effort=effort,
            permission_mode=permission_mode or self._permission_mode,
            extra_args={
                # The CLI repeats each user message when it reads it into the conversation,
                # which is how a message added to a running turn is known to have arrived.
                "replay-user-messages": None,
                **({"dangerously-skip-permissions": None}
                   if (permission_mode or self._permission_mode) == "bypassPermissions" else {}),
            },
            resume=resume,
            # The SDK overlays this onto the inherited environment.
            env=claude_environment(external=external_home),
            mcp_servers=servers,
            can_use_tool=can_use_tool,
            **({"allowed_tools": receipt_tools} if receipt_tools else {}),
            hooks={"PreToolUse": [HookMatcher(matcher="AskUserQuestion", hooks=[ask_hook])]},
            # Text and thinking arrive as they are written, the way the native client shows them.
            include_partial_messages=True,
        )
        client = ClaudeSDKClient(options=options)
        await client.connect()
        verified = False
        try:
            describe = getattr(client, "get_server_info", None)
            info = await describe() if callable(describe) else None
            actual = info.get("current_permission_mode") if isinstance(info, dict) else None
            if actual is not None and actual != options.permission_mode:
                raise ValueError(tr(
                    "claude.claude_did_not_apply_the_selected_permissions_re",
                    p0=options.permission_mode,
                    p1=actual,
                ))
            verified = actual is not None
        except BaseException:
            await client.disconnect()
            raise
        if self._memory_mcp:
            try:
                async with asyncio.timeout(30):
                    while True:
                        status = await client.get_mcp_status()
                        server = next(
                            (s for s in status["mcpServers"] if s["name"] == "cleo"), None
                        )
                        if server and server["status"] == "connected":
                            break
                        if server and server["status"] != "pending":
                            raise RuntimeError(
                                "Cleo MCP failed to connect: "
                                + diagnostic_text(
                                    str(server["status"]) + "; " + str(server.get("error") or "")
                                )
                            )
                        await asyncio.sleep(0.1)
            except BaseException:
                await client.disconnect()
                raise
        return _ClaudeRuntime(
            client=client,
            options=SessionOptions(
                model=model or self._default_model,
                effort=effort,
                approval_mode=permission_mode or self._permission_mode,
            ),
            cwd=project_path,
            questions=questions,
            approvals=approvals,
            permission_verified=verified,
            context_binding=context,
            external_home=external_home,
            computer_client=computer_client,
            context_window=await self._context_window(client),
        )

    @staticmethod
    async def _context_window(client: Any) -> int | None:
        """Purpose: The connected model's context window, as Claude's own ``/context`` reports it.

        Input: A connected SDK client. Output: tokens, or None when this runtime cannot say.
        """
        read = getattr(client, "get_context_usage", None)
        if not callable(read):
            return None
        try:
            async with asyncio.timeout(5):
                report = await read()
        except Exception:
            return None
        window = report.get("maxTokens") if isinstance(report, dict) else None
        known = isinstance(window, int) and not isinstance(window, bool) and window > 0
        return window if known else None

    def computer_session(self, client_key: str) -> str | None:
        """Purpose: Find the session whose computer MCP server uses a key. Output: session id."""
        for session_id, runtime in self._sessions.items():
            if runtime.computer_client == client_key:
                return session_id
        return None

    def delegation_parent_key(self, session_id: str) -> str | None:
        """Purpose: Bind child tools to their host. Input: session ID. Output: launch key."""
        if self._memory_mcp is None or not can_delegate(self._sessions[session_id].swarm_role):
            return None
        return self._sessions[session_id].computer_client

    def _partial_event(self, raw: Any) -> AgentEvent | None:
        """Purpose: Turn one raw API stream event into the text or thinking it adds.

        Input: ``StreamEvent.event`` (``content_block_delta`` and the frames around it).
        Output: an ``assistant_message_chunk`` for reply text (marked ``stream: message`` so the
        finished ``agent_message`` replaces it), a ``thought`` for thinking, else None.
        """
        if not isinstance(raw, dict) or raw.get("type") != "content_block_delta":
            return None
        delta = raw.get("delta")
        if not isinstance(delta, dict):
            return None
        if delta.get("type") == "text_delta" and delta.get("text"):
            return AgentEvent(
                provider=self.name, type="assistant_message_chunk", text=str(delta["text"]),
                data={"provider_event_type": "stream_event", "payload": {"stream": "message"}},
            )
        if delta.get("type") == "thinking_delta" and delta.get("thinking"):
            return AgentEvent(provider=self.name, type="thought", text=str(delta["thinking"]))
        return None

    def _block_event(self, block: object) -> AgentEvent | None:
        """把 SDK 消息 block 映射为统一的 ``AgentEvent``。

        参数:
            block: SDK AssistantMessage content 中的单个 block(TextBlock /
                ThinkingBlock / ToolUseBlock / ToolResultBlock 等), 来自
                ``prompt`` 的流式消息循环。
        返回:
            对应的 ``AgentEvent``; 未识别的 block 类型返回 None(调用方跳过)。
        """
        if isinstance(block, TextBlock):
            return AgentEvent(provider=self.name, type="agent_message", text=block.text)
        if isinstance(block, ThinkingBlock):
            return AgentEvent(provider=self.name, type="thought", text=block.thinking)
        if isinstance(block, ToolUseBlock):
            return AgentEvent(provider=self.name, type="tool_call", data=asdict(block))
        if isinstance(block, ToolResultBlock):
            return AgentEvent(provider=self.name, type="tool_result", data={
                **asdict(block), "output": block.content,
                "status": "failed" if block.is_error else "completed",
            })
        return None
