from __future__ import annotations

import asyncio
import json
import os
import secrets
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from enum import Enum
from typing import Any

from openai_codex import (
    ApprovalMode,
    AsyncCodex,
    AsyncThread,
    AsyncTurnHandle,
    CodexConfig,
    Input,
    LocalImageInput,
    Sandbox,
    TextInput,
)
from openai_codex.api import (
    ReasoningEffort,
    _approval_mode_override_settings,
    _normalize_run_input,
    _to_wire_input,
)
from openai_codex.errors import JsonRpcError, TransportClosedError
from openai_codex.generated.v2_all import (
    ConfigReadResponse,
    ConfigRequirementsReadResponse,
    GetAccountRateLimitsResponse,
    ThreadRevertResponse,
    ThreadTurnsListResponse,
)

from cleo.harnesses.capabilities import PROVIDER_CAPABILITIES
from cleo.harnesses.control import (
    HarnessAccount,
    HarnessModel,
    HarnessServiceTier,
    NativeSession,
    NativeSessionDetail,
    NativeSessionPage,
    SessionOptions,
    SteerRejected,
)
from cleo.harnesses.guidance import HostContext, codex_developer_instructions
from cleo.harnesses.models import AgentEvent, EventCallback, emit_event
from cleo.harnesses.provider import (
    NativeSessionBusyError,
    NativeSessionNotFoundError,
    ProviderSession,
    ProviderTurn,
    SubmissionUncertainError,
    TurnRejectedError,
)
from cleo.harnesses.questions import normalize_questions
from cleo.harnesses.rewind import locate_turn
from cleo.i18n import tr
from cleo.integrations.codex_home import isolated_codex_config
from cleo.integrations.harnesses.codex_approvals import CodexApprovalBroker
from cleo.integrations.harnesses.codex_models import max_context_override
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.routing.scope import can_delegate, current_swarm_role, swarm_role
from cleo.runtime.usage import RateLimitWindowUsage

CODEX_APPROVAL_MODES = {"deny_all", "auto_review", "user"}
CODEX_SERVICE_TIERS = ("default", "fast", "ultrafast")
# Cleo's tier for each native catalog id: the catalog names Fast "priority", older
# app-servers listed it as "fast" in additionalSpeedTiers.
_NATIVE_SERVICE_TIERS = {"priority": "fast", "fast": "fast", "ultrafast": "ultrafast"}
_SERVICE_TIER_LABELS = {"fast": "Fast", "ultrafast": "Ultrafast"}
# Item types that run as tools in a Codex turn.
_TOOL_ITEM_TYPES = {
    "commandExecution", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "serverRequest",
}


def _async_questions(item: dict) -> list[dict]:
    """Codex 0.179 sends async questions as structured agent messages, without an RPC."""
    raw = item.get("questions")
    if (item.get("delivery") != "async" or not item.get("id")
            or not isinstance(raw, list) or not 1 <= len(raw) <= 12):
        return []
    rows = []
    for index, question in enumerate(raw):
        if not isinstance(question, dict):
            return []
        options = question.get("options") or []
        if not isinstance(options, list):
            return []
        rows.append({"id": str(index), "question": question.get("title"),
                     "options": [{"label": label} for label in options]})
    try:
        return normalize_questions(rows)
    except ValueError:
        return []  # Keep the native text visible for an unsupported shape.


def _question_reply(item_id: str, questions: list[dict], answers: dict) -> str:
    """Send the native question identifiers and custom answers together as user input."""
    entries = [{
        "questionItemId": json.dumps(["request_user_input_async", item_id, index],
                                     separators=(",", ":")),
        "question": question["question"], "answer": answers[question["id"]][0],
    } for index, question in enumerate(questions)]
    payload = json.dumps(entries, ensure_ascii=False).replace("<", "\\u003c")
    return f"<send_user_message_question_reply>\n{payload}\n</send_user_message_question_reply>"


def _missing_rollout(error: JsonRpcError, native_id: str) -> bool:
    return (error.code == -32600
            and error.message == f"no rollout found for thread id {native_id}")


async def _archive_thread(client: AsyncCodex, native_id: str) -> bool:
    try:
        await client.thread_archive(native_id)
    except JsonRpcError as error:
        # Codex creates its rollout on the first native turn.
        if _missing_rollout(error, native_id):
            return False
        raise
    return True


def writer_busy(error: BaseException) -> bool:
    """Purpose: Whether a resume failed because another process holds the session's writer.

    Input: the error ``thread/resume`` raised. Output: True for Codex's ``-32600 ... already
    has an active writer``, which the app-server returns before any model call (#210).
    """
    return (isinstance(error, JsonRpcError) and error.code == -32600
            and "active writer" in str(error.message).lower())


def _catalog_service_tiers(model: Any) -> tuple[HarnessServiceTier, ...]:
    """Purpose: The speed tiers a native catalog entry offers, as Cleo's tiers.

    Input: one model from ``model/list``. Output: Fast and Ultrafast in that order, each once,
    from ``serviceTiers`` or, on app-servers without it, ``additionalSpeedTiers``.
    """
    tiers: dict[str, HarnessServiceTier] = {}
    for tier in getattr(model, "service_tiers", None) or ():
        cleo_tier = _NATIVE_SERVICE_TIERS.get(str(getattr(tier, "id", "")))
        if cleo_tier and cleo_tier not in tiers:
            tiers[cleo_tier] = HarnessServiceTier(
                cleo_tier,
                str(getattr(tier, "name", "") or _SERVICE_TIER_LABELS[cleo_tier]),
                str(getattr(tier, "description", "") or ""),
            )
    if not tiers:
        for raw in getattr(model, "additional_speed_tiers", None) or ():
            cleo_tier = _NATIVE_SERVICE_TIERS.get(str(raw))
            if cleo_tier and cleo_tier not in tiers:
                tiers[cleo_tier] = HarnessServiceTier(cleo_tier, _SERVICE_TIER_LABELS[cleo_tier])
    return tuple(tiers[tier] for tier in CODEX_SERVICE_TIERS if tier in tiers)


@dataclass(slots=True)
class _CodexRuntime:
    """单个 Codex session 的运行时状态(client / thread / 选项 / 锁)。

    由 ``CodexProvider.create_session`` / ``resume_session`` / ``fork_session``
    创建并存入 ``CodexProvider._sessions``, 在 ``prompt`` 及各会话管理方法中消费。
    """

    client: AsyncCodex
    thread: AsyncThread
    options: SessionOptions = field(default_factory=SessionOptions)
    cwd: str = ""
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    active_turn: AsyncTurnHandle | None = None
    approvals: CodexApprovalBroker = field(default_factory=CodexApprovalBroker)
    user_approvals_enabled: bool = False
    context_binding: Any = None
    legacy_home: bool = False
    permission_support: dict = field(default_factory=dict)
    has_started_turn: bool = False
    # Cleo's id for the next user message; sent as ``clientUserMessageId`` so the native history
    # can tell whether a turn whose acknowledgement was lost was submitted (#210).
    next_client_message_id: str | None = None
    # The app-server process, kept from the first close attempt until it has exited.
    app_server: Any = None
    swarm_role: str = field(default_factory=current_swarm_role.get)


class CodexProvider:
    """基于 openai_codex SDK 的 provider, 实现 ``AgentProvider`` 协议及扩展能力。

    由 ``create_provider``(factory.py) 按 ``codex_sdk`` 类型配置实例化,
    也可由兼容门面 ``CodexAdapter``(cleo/integrations/codex.py) 直接构造;
    上层通过 ``AgentAdapter`` 调用其会话与扩展(list/fork/rename 等)方法。
    """

    name = "codex"
    provider_type = "codex_sdk"
    native_history = "codex"
    capabilities = PROVIDER_CAPABILITIES["codex_sdk"]

    def __init__(
        self,
        default_model: str | None,
        *,
        name: str = "codex",
        approval_mode: str | ApprovalMode = ApprovalMode.deny_all,
        sandbox: Sandbox = Sandbox.workspace_write,
        memory_mcp: MemoryMcp | None = None,
    ) -> None:
        """初始化 provider。

        参数:
            default_model: 默认模型 id, 来自 settings 中该 provider 的
                ``model`` 字段(由 ``create_provider`` 或 ``CodexAdapter`` 传入)。
            name: provider 名称, 来自 settings providers 字典的 key。
            approval_mode: 审批模式, 来自配置 ``options.approval_mode``。
            sandbox: 沙箱模式, 来自配置 ``options.sandbox``。
        """
        self.name = name
        self._memory_mcp = memory_mcp
        self._default_model = default_model
        self._approval_mode = (
            approval_mode.value if isinstance(approval_mode, ApprovalMode) else approval_mode
        )
        if self._approval_mode not in CODEX_APPROVAL_MODES:
            raise ValueError(f"Unsupported Codex approval mode: {self._approval_mode}")
        self._sandbox = sandbox
        self._sessions: dict[str, _CodexRuntime] = {}
        # Speed tiers per model from the last catalog read; "" keys the catalog's default model.
        self._model_tiers: dict[str, frozenset[str]] = {}
        # Models a turn already read the catalog for, so a model it lacks is not read again.
        self._tier_reads: set[str] = set()

    def _launch(self, model: str | None, launch_options: SessionOptions | None) -> SessionOptions:
        """Purpose: The options a session opens with: the saved or requested ones where given.

        Input: model and the options the caller will apply (``launch_options``). Output: the
        options to launch with. Opening with them spares the reconnect a later approval change
        would need (a second app-server and a second wait for Cleo's MCP servers, #183).
        """
        launch = launch_options or SessionOptions()
        approval = (launch.approval_mode if launch.approval_mode in CODEX_APPROVAL_MODES
                    else self._approval_mode)
        sandbox = self._sandbox.value
        if launch.sandbox:
            try:
                sandbox = Sandbox(launch.sandbox).value
            except ValueError:
                pass
        return SessionOptions(model=model or launch.model or self._default_model,
                              approval_mode=approval, sandbox=sandbox)

    def _launch_client(self, approvals, options: SessionOptions, **kwargs) -> AsyncCodex:
        if options.approval_mode != self._approval_mode:
            kwargs["approval_mode"] = options.approval_mode
        return self._client_with_approvals(approvals, **kwargs)

    async def _open_thread(self, client, operation, project_path, options, thread_id=None):
        config = await self._context_config(client, project_path, options.model)
        # A fork or reconnect can open outside the role scope that configured this client.
        host = getattr(client, "_cleo_host_context", HostContext())
        instructions = codex_developer_instructions(context=host)
        if options.approval_mode == "user":
            return await self._manual_thread(
                client, operation, project_path, options, thread_id, config=config,
                instructions=instructions,
            )
        method = getattr(client, operation)
        return await method(
            *([thread_id] if thread_id else []),
            approval_mode=(self._sdk_approval_mode(options.approval_mode)
                           if options.approval_mode else None),
            cwd=project_path, model=options.model,
            sandbox=Sandbox(options.sandbox) if options.sandbox else None,
            # The user's own developer instructions, then Cleo's guidance (ADR 0028).
            developer_instructions=instructions,
            **({"config": config} if config else {}),
        )

    @staticmethod
    async def _context_config(client, cwd: str, model: str | None) -> dict[str, int]:
        """Use the advertised maximum when native settings leave capacity to the model."""
        if os.environ.get("OPENAI_BASE_URL"):
            return {}
        maximum = max_context_override(model) if model else None
        if model and maximum is None:
            return {}
        initialize = getattr(client, "_ensure_initialized", None)
        request = getattr(getattr(client, "_client", None), "request", None)
        if not callable(initialize) or not callable(request):
            return {}
        try:
            await initialize()
            response = await request("config/read", {"cwd": cwd}, response_model=ConfigReadResponse)
        except (JsonRpcError, TransportClosedError, OSError, ValueError):
            return {}
        native = response.config
        if (native.model_context_window is not None
                or native.model_provider not in (None, "openai")
                or (native.model_extra or {}).get("model_catalog_json")):
            return {}
        if not model:
            maximum = max_context_override(native.model)
        return {"model_context_window": maximum} if maximum is not None else {}

    async def create_session(
        self,
        project_path: str,
        model: str | None = None,
        *,
        context=None,
        launch_options: SessionOptions | None = None,
    ) -> ProviderSession:
        """创建 AsyncCodex client 并启动新 thread。

        由 ``AgentAdapter.create_session`` 调用(亦经 ``CodexAdapter.start``
        间接触发)。
        参数:
            project_path: 项目工作目录, 由 AgentAdapter 传入, 作为 thread cwd。
            model: 可选模型 id, 由 AgentAdapter 传入, 覆盖 ``default_model``。
        返回:
            ``ProviderSession``, id 与 native_id 均为 thread id; 由
            AgentAdapter 记录并用于后续 ``prompt`` 路由。启动失败时关闭
            client 并向上抛出异常。
        """
        approvals = CodexApprovalBroker(self.name)
        options = self._launch(model, launch_options)
        client = self._launch_client(approvals, options,
                                     **({"context": context} if context else {}))
        await client.__aenter__()
        try:
            thread = await self._open_thread(client, "thread_start", project_path, options)
        except BaseException:
            await client.close()
            raise
        self._sessions[thread.id] = _CodexRuntime(
            client, thread, options, project_path, approvals=approvals, context_binding=context
        )
        return ProviderSession(id=thread.id, native_id=thread.id)

    async def create_context_session(self, project_path, model, binding):
        if self._memory_mcp is None:
            raise ValueError("Codex context reader is not configured")
        return await self.create_session(project_path, model, context=binding)

    async def resume_context_session(self, native_id, project_path, model, binding):
        if self._memory_mcp is None:
            raise ValueError("Codex context reader is not configured")
        return await self.resume_session(native_id, project_path, model, context=binding)

    async def resume_session(
        self,
        native_session_id: str,
        project_path: str,
        model: str | None = None,
        *,
        context=None,
        _legacy: bool = False,
        launch_options: SessionOptions | None = None,
    ) -> ProviderSession:
        """创建 client 并通过 ``thread_resume`` 恢复既有 thread。

        由 ``AgentAdapter.resume_session`` 调用(亦经 ``CodexAdapter.reply``
        间接触发)。
        参数:
            native_session_id: 原生 thread id, 由 AgentAdapter 从 session
                store 取出传入。
            project_path: 项目工作目录, 由 AgentAdapter 传入。
            model: 可选模型 id, 由 AgentAdapter 传入。
        返回:
            ``ProviderSession``(id == 恢复后的 thread id), 由 AgentAdapter 消费。
        """
        from cleo.integrations.harness_migration import check_resume_migration

        check_resume_migration("codex", native_session_id)
        approvals = CodexApprovalBroker(self.name)
        options = self._launch(model, launch_options)
        client = self._launch_client(
            approvals, options, **({"context": context} if context else {}),
            **({"legacy": True} if _legacy else {}),
        )
        await client.__aenter__()
        try:
            thread = await self._open_thread(
                client, "thread_resume", project_path, options, native_session_id,
            )
        except JsonRpcError as error:
            await client.close()
            if _missing_rollout(error, native_session_id):
                raise NativeSessionNotFoundError(str(error)) from error
            if writer_busy(error):
                raise NativeSessionBusyError(tr("codex.session_in_use_elsewhere")) from error
            raise
        except BaseException:
            await client.close()
            raise
        self._sessions[thread.id] = _CodexRuntime(
            client, thread, options, project_path, approvals=approvals, context_binding=context,
            legacy_home=_legacy,
            has_started_turn=True,
        )
        return ProviderSession(id=thread.id, native_id=thread.id)

    async def prompt(
        self,
        session_id: str,
        prompt: str | Input,
        on_event: EventCallback | None = None,
    ) -> ProviderTurn:
        """在 thread 上执行一次 turn 并流式处理 notification 直至完成。

        由 ``AgentAdapter.prompt`` 调用; 同一 session 通过锁串行执行。
        参数:
            session_id: ``create_session`` / ``resume_session`` 返回的 thread id。
            prompt: 用户输入文本, 由 AgentAdapter 传入; turn 的
                approval/effort/model/sandbox 取自当前 ``SessionOptions``。
            on_event: 实时事件回调, 由 AgentAdapter 传入, 每个 notification
                转换出的 ``AgentEvent`` 都会推送给它。
        返回:
            ``ProviderTurn``, response 取最终 agentMessage(缺失时拼接
            chunk), status 由 ``turn/completed`` 映射; 由 AgentAdapter
            持久化并返回给 CLI。
        """
        runtime = self._sessions[session_id]
        events: list[AgentEvent] = []
        response_parts: list[str] = []
        final_response: str | None = None
        status = "failed"
        error: str | None = None
        async with runtime.lock:

            async def approval_event(event: AgentEvent) -> None:
                events.append(event)
                await emit_event(on_event, event)

            runtime.approvals.bind(
                asyncio.get_running_loop(),
                approval_event if runtime.user_approvals_enabled else None,
            )
            runtime.approvals.questions.bind(
                approval_event if runtime.approvals.questions.enabled and on_event else None,
            )
            turn_started = asyncio.Event()
            stopping = False
            followups: list[str] = []
            waiting: list[asyncio.Task[str | None]] = []

            async def answer(turn, item_id: str, questions: list[dict]) -> str | None:
                if stopping:
                    return None
                answers = await runtime.approvals.questions.ask(questions, native_id=item_id)
                if not answers or stopping:
                    return None
                message = _question_reply(item_id, questions, answers)
                if runtime.active_turn is turn:
                    try:
                        await self.steer(session_id, message, turn.id)
                        return None
                    except SteerRejected:
                        # The native turn ended first. A lost acknowledgement, by
                        # contrast, must propagate rather than send the answer twice.
                        pass
                return message

            async def stream(turn: AsyncTurnHandle) -> None:
                nonlocal final_response, status, error
                runtime.active_turn = turn
                await emit_event(on_event, AgentEvent(
                    provider=self.name, type="runtime_turn_started",
                    data={"native_turn_id": turn.id},
                ))
                message_phases: dict[str, str] = {}
                question_ids: set[str] = set()
                async for notification in turn.stream():
                    data = self._notification_data(notification.payload)
                    started_item = data.get("item")
                    if (
                        isinstance(started_item, dict)
                        and started_item.get("type") == "agentMessage"
                    ):
                        if runtime.approvals.questions.callback and (
                            questions := _async_questions(started_item)
                        ):
                            item_id = str(started_item["id"])
                            if item_id not in question_ids:
                                question_ids.add(item_id)
                                reply = answer(turn, item_id, questions)
                                waiting.append(asyncio.create_task(reply))
                            continue
                        message_phases[str(started_item.get("id"))] = str(
                            started_item.get("phase") or "",
                        )
                    if notification.method == "item/agentMessage/delta":
                        if data.get("itemId") in question_ids:
                            continue
                        data["phase"] = message_phases.get(str(data.get("itemId")), "")
                    if notification.method == "item/completed":
                        item = data.get("item")
                        if isinstance(item, dict) and item.get("type") == "agentMessage":
                            text = item.get("text")
                            phase = item.get("phase")
                            if isinstance(text, str) and phase in {None, "final_answer"}:
                                final_response = text
                    elif notification.method == "turn/completed":
                        completed_turn = data.get("turn")
                        if isinstance(completed_turn, dict):
                            status = self._turn_status(completed_turn.get("status"))
                            turn_error = completed_turn.get("error")
                            if isinstance(turn_error, dict):
                                error = str(turn_error.get("message") or "") or None

                    event = self._event_from_notification(notification.method, data)
                    if event is None:
                        continue
                    events.append(event)
                    if (
                        event.type == "assistant_message_chunk"
                        and event.text
                        and data.get("phase") in {"final_answer", "final"}
                    ):
                        response_parts.append(event.text)
                    await emit_event(on_event, event)
                runtime.active_turn = None

            async def run_turn() -> AsyncTurnHandle:
                nonlocal final_response, status, error
                client_id, runtime.next_client_message_id = runtime.next_client_message_id, None
                try:
                    first = await self._start_turn(runtime, prompt, client_id)
                except JsonRpcError as refused:
                    raise TurnRejectedError(str(refused)) from refused
                except (TransportClosedError, OSError, TimeoutError) as lost:
                    raise await self._uncertain_submission(runtime, client_id, lost) from lost
                finally:
                    turn_started.set()
                await stream(first)
                while waiting and status == "completed" and not stopping:
                    # Keep the picker alive even when the model finished before the
                    # user answered. Continue in the same thread and Cleo turn.
                    replies = await asyncio.gather(*waiting)
                    waiting.clear()
                    message = "\n".join(reply for reply in replies if reply)
                    if stopping or not message:
                        break
                    final_response, status, error = None, "failed", None
                    response_parts.clear()
                    turn_started.clear()
                    try:
                        next_turn = await self._start_turn(runtime, message)
                    finally:
                        turn_started.set()
                    followups.append(next_turn.id)
                    await stream(next_turn)
                return first

            turn_task = asyncio.create_task(run_turn())
            try:
                # SDK reads use blocking worker threads. Keep the reader alive
                # until interruption delivers turn/completed and drains it.
                turn = await asyncio.shield(turn_task)
            except asyncio.CancelledError:
                stopping = True
                await runtime.approvals.questions.cancel_all()
                await runtime.approvals.cancel_pending()
                await turn_started.wait()
                if not turn_task.done() and runtime.active_turn is not None:
                    await runtime.active_turn.interrupt()
                await turn_task
                raise
            finally:
                if not turn_task.done():
                    await runtime.approvals.cancel_pending()
                    await runtime.client.close()
                    await asyncio.gather(turn_task, return_exceptions=True)
                runtime.active_turn = None
                stopping = True
                await runtime.approvals.questions.cancel_all()
                if waiting:
                    await asyncio.gather(*waiting, return_exceptions=True)
                runtime.approvals.questions.callback = None
                await runtime.approvals.cancel_pending()
                runtime.approvals.unbind()

        response = final_response or "".join(response_parts) or None
        return ProviderTurn(
            native_session_id=runtime.thread.id,
            turn_id=turn.id,
            continuation_turn_ids=tuple(followups),
            status=status,
            response=response,
            error=error,
            events=tuple(events),
        )

    def session_options(self, session_id: str) -> SessionOptions:
        """读取 session 当前的 ``SessionOptions``。

        由 ``AgentAdapter.session_options``(经 ``_capability`` 反射)调用,
        CLI productivity 界面(cleo/cli/productivity.py)用其展示当前选项。
        参数:
            session_id: 目标 session(thread)id。
        返回:
            该 session 的 ``SessionOptions`` 副本引用。
        """
        return self._sessions[session_id].options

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
        """Purpose: Validate native requirements before changing this session's options.

        Input: Session ID and optional overrides; None retains the existing value.
        Output: Accepted options. MCP authorization changes reconnect the idle native session;
        file access and review selection apply to the next turn, including after restore.
        """
        runtime = self._sessions[session_id]
        if service_tier is not None and service_tier not in CODEX_SERVICE_TIERS:
            raise ValueError(tr("codex.unsupported_codex_speed_tier"))
        if effort is not None:
            ReasoningEffort(effort)
        if approval_mode is not None:
            if approval_mode not in CODEX_APPROVAL_MODES:
                raise ValueError(f"Unsupported Codex approval mode: {approval_mode}")
        if sandbox is not None:
            Sandbox(sandbox)
        if approval_mode is not None or sandbox is not None:
            await self._refresh_permission_support(runtime)
            for field, value in (("access", sandbox), ("approval", approval_mode)):
                reason = runtime.permission_support.get(field, {}).get(value)
                if reason:
                    raise ValueError(reason)
        current = runtime.options
        desired = SessionOptions(
            model=current.model if model is None else model,
            effort=current.effort if effort is None else effort,
            approval_mode=(current.approval_mode if approval_mode is None else approval_mode),
            sandbox=current.sandbox if sandbox is None else sandbox,
            service_tier=current.service_tier if service_tier is None else service_tier,
        )
        if desired.approval_mode != current.approval_mode or (
            desired.model != current.model
            and (not current.model
                 or max_context_override(desired.model) != max_context_override(current.model))
        ):
            await self._reconnect_computer_permissions(runtime, desired)
        runtime.options = desired
        return runtime.options

    def session_native_id(self, session_id: str) -> str:
        """Purpose: Expose the active native ID. Input: Stable handle. Output: Native ID."""
        return self._sessions[session_id].thread.id

    async def _reconnect_computer_permissions(self, runtime, options):
        """Purpose: Reopen an idle thread when its MCP grants or context config change.

        Input: Idle runtime and validated next options. Output: Connected replacement retaining
        history. Only a brand-new, never-run thread may be recreated before its rollout exists.
        """
        context_changed = (
            options.model != runtime.options.model
            and await self._context_config(runtime.client, runtime.cwd, options.model)
            != await self._context_config(runtime.client, runtime.cwd, runtime.options.model)
        )
        mcp_changed = False
        client_key = getattr(runtime.client, "_cleo_computer_client", None)
        if self._memory_mcp is not None:
            # Compare the same session bindings the replacement will launch.
            memory = self._memory_mcp
            if runtime.context_binding:
                memory = memory.for_context(runtime.context_binding)
            with swarm_role(runtime.swarm_role):
                before = memory.codex_config(approval_mode=runtime.options.approval_mode,
                                             computer_client=client_key)
                after = memory.codex_config(approval_mode=options.approval_mode,
                                            computer_client=client_key)
            mcp_changed = before.config_overrides != after.config_overrides
        if not context_changed and not mcp_changed:
            return
        if runtime.active_turn is not None:
            raise ValueError(tr("codex.wait_for_the_current_run_to_finish_before_changi"))
        def replacement(broker, mode):
            # A transport change (including rollback) retains this session's host binding.
            with swarm_role(runtime.swarm_role):
                return self._client_with_approvals(
                    broker, context=runtime.context_binding, legacy=runtime.legacy_home,
                    approval_mode=mode,
                    computer_client=client_key,
                )

        broker = CodexApprovalBroker(self.name)
        client = replacement(broker, options.approval_mode)
        await client.__aenter__()
        async def connect(target, selected):
            """Purpose: Resume native history or replace a never-run thread; return its handle."""
            try:
                return await self._open_thread(
                    target, "thread_resume", runtime.cwd, selected, runtime.thread.id,
                )
            except JsonRpcError as error:
                if runtime.has_started_turn or "no rollout found" not in error.message.lower():
                    raise
                return await self._open_thread(target, "thread_start", runtime.cwd, selected)

        # The native rollout permits only one writer, including between turns.
        # Keep the old policy available to restore if the new native resume is rejected.
        await runtime.client.close()
        try:
            thread = await connect(client, options)
        except BaseException:
            await client.close()
            previous = replacement(runtime.approvals, runtime.options.approval_mode)
            await previous.__aenter__()
            try:
                runtime.thread = await connect(previous, runtime.options)
            except BaseException:
                await previous.close()
                raise
            runtime.client = previous
            raise
        broker.questions.enabled = runtime.approvals.questions.enabled
        runtime.client, runtime.thread, runtime.approvals = client, thread, broker

    async def resolve_approval(
        self,
        session_id: str,
        approval_id: str,
        decision: str,
    ) -> dict[str, Any]:
        runtime = self._sessions[session_id]
        return await runtime.approvals.resolve(approval_id, decision)

    async def steer(self, session_id: str, text: str, expected_turn_id: str, *,
                    attachments=None) -> None:
        turn = self._sessions[session_id].active_turn
        if turn is None or turn.id != expected_turn_id:
            raise SteerRejected(tr("service.the_target_run_ended_the_instruction_was_not_del"))
        try:
            inputs = ([TextInput(text), *(LocalImageInput(item["path"]) for item in attachments)]
                      if attachments else text)
            response = await turn.steer(inputs)
        except JsonRpcError as error:
            if error.code == -32601:
                raise SteerRejected(tr(
                    "codex.this_codex_client_does_not_support_steering_duri",
                )) from error
            if error.code == -32602 or (
                error.code == -32600 and any(part in error.message.lower() for part in (
                    "no active turn", "expected turn", "turn id mismatch", "turn_id mismatch",
                ))
            ):
                raise SteerRejected(str(error)) from error
            raise
        if response.turn_id != expected_turn_id:
            raise RuntimeError("Steering acknowledgement referred to a different turn")

    async def enable_user_approvals(self, session_id: str) -> None:
        await self._refresh_permission_support(self._sessions[session_id])
        self._sessions[session_id].user_approvals_enabled = True

    def permission_capabilities(self, session_id: str) -> dict:
        """Purpose: Expose native restrictions. Input: Session ID. Output: Cached report."""
        return self._sessions[session_id].permission_support

    async def _refresh_permission_support(self, runtime: _CodexRuntime) -> None:
        """Purpose: Check the connected CLI's effective administrator requirements.

        Input: Live runtime. Output: Cached reasons for modes disallowed by native policy.
        Errors propagate so a permission change cannot be reported as saved without a check.
        """
        response = await runtime.client._client.request(
            "configRequirements/read", None, response_model=ConfigRequirementsReadResponse,
        )
        rules = (response.requirements.model_dump(mode="json", by_alias=True)
                 if response.requirements is not None else {})
        support = {"access": {}, "approval": {},
                   "reason": tr("codex.codex_management_policies_loaded_your_selection_")}
        allowed_sandbox = rules.get("allowedSandboxModes")
        for value in ("read-only", "workspace-write", "full-access"):
            native = "danger-full-access" if value == "full-access" else value
            if allowed_sandbox is not None and native not in allowed_sandbox:
                support["access"][value] = tr(
                    "codex.device_management_policy_does_not_allow_the_sele",
                )
        allowed_approval = rules.get("allowedApprovalPolicies")
        for value in CODEX_APPROVAL_MODES:
            policy = "never" if value == "deny_all" else "on-request"
            if allowed_approval is not None and policy not in allowed_approval:
                support["approval"][value] = tr(
                    "codex.device_management_policy_does_not_allow_the_sele_2",
                )
        if (rules.get("featureRequirements") or {}).get("guardian_approval") is False:
            support["approval"]["auto_review"] = tr(
                "codex.device_management_policy_does_not_enable_automat",
            )
        runtime.permission_support = support

    async def resolve_question(self, session_id: str, question_id: str, answers: dict) -> dict:
        return await self._sessions[session_id].approvals.questions.resolve(question_id, answers)

    def pending_questions(self, session_id: str) -> list[dict]:
        return self._sessions[session_id].approvals.questions.list_pending()

    async def enable_questions(self, session_id: str) -> None:
        self._sessions[session_id].approvals.questions.enabled = True

    async def list_models(self, project_path: str = ".") -> tuple[HarnessModel, ...]:
        """查询 Codex 账号可用的模型列表。

        由 ``AgentAdapter.list_models`` 调用(开发任务的 ``/model`` 命令)。``project_path``
        只为与其他 provider 接口一致, Codex 按账号列出模型, 与目录无关。
        返回:
            ``HarnessModel`` 元组, 含 display name、默认/支持的
            reasoning effort 等; 使用临时 client, 不依赖活动 session。
        """
        async with self._client() as client:
            response = await client.models()
        from cleo.integrations.harnesses.codex_models import account_model_ids

        self._remember_model_tiers(response.data)
        allowed = await account_model_ids()
        return tuple(
            HarnessModel(
                id=str(model.model),
                display_name=str(model.display_name),
                description=str(model.description),
                is_default=bool(model.is_default),
                default_effort=self._scalar(model.default_reasoning_effort),
                supported_efforts=tuple(
                    self._scalar(option.reasoning_effort)
                    for option in model.supported_reasoning_efforts
                ),
                available=(False if getattr(model, "hidden", False)
                           or getattr(model, "availability_nux", None) is not None
                           else str(model.model) in allowed if allowed is not None else None),
                availability_source="account_catalog" if allowed is not None else "catalog_only",
                service_tiers=_catalog_service_tiers(model),
            )
            for model in response.data
        )

    def _remember_model_tiers(self, models: Any) -> None:
        """Purpose: Keep each model's speed tiers so a turn sends only one its model offers.

        Input: the ``model/list`` entries. Output: none; replaces the cached tiers.
        """
        tiers: dict[str, frozenset[str]] = {}
        for model in models:
            offered = frozenset(tier.id for tier in _catalog_service_tiers(model))
            tiers[str(model.model)] = offered
            if getattr(model, "is_default", False):
                tiers[""] = offered
        self._model_tiers = tiers

    async def _effective_service_tier(self, runtime: _CodexRuntime) -> str | None:
        """Purpose: The speed tier a turn actually runs at.

        Input: the session. Output: its saved tier when the model offers it (or the catalog cannot
        say), otherwise "default". The app-server silently runs an unoffered tier at standard
        speed, so Cleo sends standard itself and keeps the saved choice for a model that offers it.
        """
        requested = runtime.options.service_tier
        if requested in (None, "default"):
            return requested
        model = runtime.options.model or self._default_model or ""
        if model not in self._model_tiers and model not in self._tier_reads:
            self._tier_reads.add(model)
            read_models = getattr(runtime.client, "models", None)
            if callable(read_models):
                try:
                    self._remember_model_tiers((await read_models()).data)
                except Exception:
                    pass
        offered = self._model_tiers.get(model)
        if offered is None:
            return requested
        return requested if requested in offered else "default"

    async def list_native_sessions(
        self,
        *,
        limit: int = 50,
        cursor: str | None = None,
        archived: bool | None = None,
        cwd: str | None = None,
        search_term: str | None = None,
    ) -> NativeSessionPage:
        """分页列出 Codex 原生 thread(session)列表。

        由 ``AgentAdapter.list_native_sessions`` 调用, CLI productivity
        界面(cleo/cli/productivity.py)用其展示可恢复的历史会话。
        参数:
            limit / cursor / archived / cwd / search_term: 分页与过滤条件,
                全部由 AgentAdapter 透传自 CLI 用户输入。
        返回:
            ``NativeSessionPage``, 含本页 ``NativeSession`` 元组与
            ``next_cursor`` 翻页游标。
        """
        async with self._client() as client:
            response = await client.thread_list(
                archived=archived,
                cursor=cursor,
                cwd=cwd,
                limit=limit,
                search_term=search_term,
            )
        return NativeSessionPage(
            sessions=tuple(self._native_session(thread) for thread in response.data),
            next_cursor=response.next_cursor,
        )

    async def read_native_session(
        self,
        native_session_id: str,
        *,
        _legacy: bool = False,
    ) -> NativeSessionDetail:
        """读取某个原生 thread 的详情(含全部 turn 记录)。

        由 ``AgentAdapter.read_native_session`` 调用, CLI productivity 界面
        (cleo/cli/productivity.py:417)用其展示历史会话内容。
        参数:
            native_session_id: 原生 thread id, 由 AgentAdapter 透传。
        返回:
            ``NativeSessionDetail``, 含归一化的 session 信息与按 JSON
            序列化的 turns 元组。
        """
        from cleo.integrations.harness_migration import check_resume_migration

        check_resume_migration("codex", native_session_id)
        # Reading never resumes: ``thread/read`` takes no writer lock, so another client that is
        # using this session keeps it (#210). A session this provider has open is read through
        # its own app-server, which also sees what has not reached the rollout yet.
        live = next((runtime for runtime in self._sessions.values()
                     if runtime.thread.id == native_session_id), None)
        if live is not None:
            response = await live.client._client.thread_read(native_session_id, include_turns=True)
        else:
            async with self._client() as client:
                response = await client._client.thread_read(native_session_id, include_turns=True)
        native = self._native_session(response.thread)
        turns = tuple(
            turn.model_dump(mode="json", by_alias=True, exclude_none=True)
            for turn in response.thread.turns
        )
        return NativeSessionDetail(session=native, turns=turns)

    async def read_native_turns(self, native_session_id: str) -> tuple[dict[str, Any], ...]:
        """Purpose: The saved turns of a native thread, oldest first, without taking its writer.

        Input: native thread id. Output: each turn as the app-server's JSON (id, status, items).
        A thread this process started and has not sent to yet has nothing saved, and the
        app-server refuses to read it (``thread not loaded``, ``list_turns is not supported
        yet``): it has no turns, and a first message must not wait on that read.
        """
        live = next((runtime for runtime in self._sessions.values()
                     if runtime.thread.id == native_session_id), None)
        if live is not None and not live.has_started_turn:
            return ()
        return (await self.read_native_session(native_session_id)).turns

    def native_turn_events(self, turn: dict[str, Any]) -> dict[str, Any] | None:
        """Purpose: What one saved native turn holds, in the shape a live turn reports it.

        Input: a turn from ``read_native_turns``. Output: ``None`` while the turn still runs;
        otherwise its ``id``, ``status``, ``error``, the first user message (``prompt`` and its
        ``client_id``, Cleo's id when Cleo sent it), the final ``response``, and ``entries`` in
        native order: ``{"kind": "input", "id", "text", "client_id"}`` for each later user
        message (input added while the turn ran) and ``{"kind": "event", "id", "event"}`` for
        each other item, as ``item/completed`` would have reported it. ``events`` lists the
        events alone.
        """
        status = self._turn_status(turn.get("status"))
        if status == "running":
            return None
        prompt, client_id, response = None, None, None
        entries: list[dict[str, Any]] = []
        for number, item in enumerate(turn.get("items") or ()):
            if not isinstance(item, dict):
                continue
            kind = item.get("type")
            item_id = str(item.get("id") or number)
            if kind == "userMessage":
                text = "\n".join(
                    str(part.get("text") or "") for part in item.get("content") or ()
                    if isinstance(part, dict) and part.get("type") == "text"
                )
                if prompt is None:
                    prompt, client_id = text, item.get("clientId")
                else:
                    entries.append({"kind": "input", "id": item_id, "text": text,
                                    "client_id": item.get("clientId")})
                continue
            if kind == "agentMessage" and item.get("phase") in {None, "final_answer"}:
                response = str(item.get("text") or "") or response
                continue
            data = {"item": item, "turnId": turn.get("id")}
            if kind in _TOOL_ITEM_TYPES:
                started = self._event_from_notification("item/started", data)
                if started is not None:
                    entries.append({"kind": "event", "id": item_id, "event": started})
            event = self._event_from_notification("item/completed", data)
            if event is not None and kind == "reasoning" and not event.text:
                summary = item.get("summary") or item.get("content") or ()
                text = "\n".join(str(part) for part in summary if part)
                event = event.model_copy(update={"text": text or None})
            if event is not None:
                entries.append({"kind": "event", "id": item_id, "event": event})
        error = turn.get("error")
        return {
            "id": str(turn.get("id") or ""), "status": status, "prompt": prompt or "",
            "client_id": client_id, "response": response, "entries": tuple(entries),
            "events": tuple(entry["event"] for entry in entries if entry["kind"] == "event"),
            "error": str(error.get("message") or "") or None if isinstance(error, dict) else None,
        }

    def tag_next_turn(self, session_id: str, client_message_id: str) -> None:
        """Purpose: Name the next user message so it can be found in the native history.

        Input: session and Cleo's id for the message (its turn key). Output: none.
        """
        runtime = self._sessions.get(session_id)
        if runtime is not None:
            runtime.next_client_message_id = client_message_id

    async def _uncertain_submission(
        self, runtime: _CodexRuntime, client_id: str | None, lost: BaseException,
    ) -> SubmissionUncertainError:
        """Purpose: After ``turn/start`` lost its answer, look for the message in saved history.

        Input: the runtime, the id the message was sent with and the transport error. Output: the
        error to raise: ``submitted`` True when the saved history already holds the message,
        otherwise None. Absence is not proof: the app-server that took the request may not have
        saved it yet. Only a read made after Cleo holds the session's writer again (a new
        app-server, so the old one has let go) settles it; see ``AgentAdapter.sync_native_history``.
        The broken connection is not used for this read. Nothing is resent here (#210).
        ``running`` and ``connected`` tell the caller when the turn was taken and is still in
        progress on a process that only answered late: that process is left to finish it.
        """
        native_turn = None
        running = False
        if client_id:
            try:
                async with self._client() as client:
                    response = await client._client.thread_read(
                        runtime.thread.id, include_turns=True)
                for turn in response.thread.turns:
                    data = turn.model_dump(mode="json", by_alias=True, exclude_none=True)
                    if any(isinstance(item, dict) and item.get("type") == "userMessage"
                           and item.get("clientId") == client_id
                           for item in data.get("items") or ()):
                        native_turn = str(data.get("id") or "") or None
                        running = self._turn_status(data.get("status")) == "running"
                        break
            except Exception:
                native_turn, running = None, False
        found = native_turn is not None
        message = (tr("codex.message_reached_codex_reply_lost") if found
                   else tr("codex.message_delivery_unknown"))
        # A late answer (a timeout) leaves the connection up; a closed transport does not.
        connected = isinstance(lost, TimeoutError)
        return SubmissionUncertainError(f"{message} ({lost})", submitted=True if found else None,
                                        native_turn_id=native_turn, running=running,
                                        connected=connected)

    async def account_status(self) -> HarnessAccount:
        """查询当前 Codex 账号的认证状态与套餐信息。

        由 ``AgentAdapter.account_status`` 调用, CLI productivity 界面
        (cleo/cli/productivity.py:448)用其展示账号信息。
        返回:
            ``HarnessAccount``; 未认证时仅 ``authenticated=False``。
        """
        async with self._client() as client:
            response = await client.account()
        if response.account is None:
            return HarnessAccount(authenticated=False)
        data = response.account.model_dump(
            mode="json",
            by_alias=True,
            exclude_none=True,
        )
        if not isinstance(data, dict):
            return HarnessAccount(authenticated=True)
        return HarnessAccount(
            authenticated=True,
            account_type=self._scalar(data.get("type")),
            email=self._optional_text(data.get("email")),
            plan=self._optional_text(data.get("planType")),
        )

    async def account_rate_limits(
        self,
        session_id: str,
    ) -> tuple[RateLimitWindowUsage, ...]:
        """Read the active Codex account's short and weekly usage windows."""
        runtime = self._sessions[session_id]
        async with runtime.lock:
            response = await runtime.client._client.request(
                "account/rateLimits/read",
                None,
                response_model=GetAccountRateLimitsResponse,
            )
        return self._usage_windows(response.rate_limits)

    async def account_usage(self) -> tuple[RateLimitWindowUsage, ...]:
        """Purpose: The signed-in account's usage windows, without a task session.

        Input: None; a temporary client asks app-server. Output: short and weekly windows.
        """
        async with self._client() as client:
            response = await client._client.request(
                "account/rateLimits/read",
                None,
                response_model=GetAccountRateLimitsResponse,
            )
        return self._usage_windows(response.rate_limits)

    @staticmethod
    def _usage_windows(snapshot: Any) -> tuple[RateLimitWindowUsage, ...]:
        return tuple(
            RateLimitWindowUsage(
                used_percent=max(0, min(int(window.used_percent), 100)),
                window_minutes=window.window_duration_mins,
                resets_at=window.resets_at,
            )
            for window in (snapshot.primary, snapshot.secondary)
            if window is not None
        )

    async def fork_session(self, session_id: str) -> ProviderSession:
        """从既有 session fork 出一个继承其上下文的新 thread。

        由 ``AgentAdapter.fork_session`` 调用, CLI productivity 界面
        (cleo/cli/productivity.py:456)触发。
        参数:
            session_id: 源 session(thread)id; 新 thread 沿用源 session 的
                options 与 cwd。
        返回:
            ``ProviderSession``(id == 新 thread id), 由 AgentAdapter 登记为
            新会话。
        """
        source = self._sessions[session_id]
        options = source.options
        approvals = CodexApprovalBroker(self.name)
        with swarm_role(source.swarm_role):
            client = self._client_with_approvals(
                approvals,
                **({"context": source.context_binding} if source.context_binding else {}),
                **({"legacy": True} if source.legacy_home else {}),
                approval_mode=options.approval_mode,
            )
        await client.__aenter__()
        try:
            thread = await self._open_thread(
                client, "thread_fork", source.cwd, options, source.thread.id,
            )
        except BaseException:
            await client.close()
            raise
        self._sessions[thread.id] = _CodexRuntime(
            client,
            thread,
            options,
            source.cwd,
            approvals=approvals,
            context_binding=source.context_binding,
            legacy_home=source.legacy_home,
            has_started_turn=True,
            swarm_role=source.swarm_role,
        )
        return ProviderSession(id=thread.id, native_id=thread.id)

    async def rewind(self, session_id: str, *, prompt: str, later: list[str],
                     native_turn_id: str | None = None) -> str:
        """Purpose: Drop one earlier turn and every later turn from the Codex thread.

        Input: Session, the edited turn's prompt, later prompts (oldest first), and its
        recorded native turn ID when known. Output: The unchanged native thread ID.
        """
        runtime = self._sessions[session_id]
        if runtime.active_turn is not None:
            raise RuntimeError(tr("codex.codex_is_still_running_earlier_messages_cannot_b"))
        async with runtime.lock:
            target = native_turn_id or await self._turn_for_prompt(runtime, prompt, later)
            await runtime.client._client.request(
                "thread/revert", {"threadId": runtime.thread.id, "beforeTurnId": target},
                response_model=ThreadRevertResponse,
            )
        return runtime.thread.id

    @staticmethod
    async def _turn_for_prompt(runtime: _CodexRuntime, prompt: str, later: list[str]) -> str:
        """Purpose: Match a Cleo turn to a Codex turn when its native ID was not recorded.

        Input: Live runtime, the turn's prompt and later prompts. Output: Codex turn ID.
        """
        entries: list[tuple[str, str]] = []
        cursor = None
        while True:
            page = await runtime.client._client.request(
                "thread/turns/list",
                {"threadId": runtime.thread.id, "itemsView": "summary", "limit": 100,
                 **({"cursor": cursor} if cursor else {})},
                response_model=ThreadTurnsListResponse,
            )
            for turn in page.data:
                # The first user message is the prompt; later ones are native steers.
                first = next((item for item in turn.model_dump(mode="json", by_alias=True)
                              .get("items") or [] if item.get("type") == "userMessage"), None)
                if first:
                    entries.append((turn.id, "\n".join(
                        part.get("text", "") for part in first.get("content") or []
                        if part.get("type") == "text")))
            cursor = page.next_cursor
            if not cursor or len(entries) > 10_000:
                break
        return locate_turn(entries, prompt, later)

    async def rename_session(self, session_id: str, name: str) -> None:
        """重命名 thread(原生侧名称)。

        由 ``AgentAdapter.rename_session`` 调用, CLI productivity 界面
        (cleo/cli/productivity.py:476)触发。
        参数:
            session_id: 目标 session id。
            name: 新名称, 由 CLI 用户输入透传。
        """
        runtime = self._sessions[session_id]
        async with runtime.lock:
            await runtime.thread.set_name(name)

    async def compact_session(self, session_id: str) -> None:
        """压缩 thread 上下文(compaction), 降低 token 占用。

        由 ``AgentAdapter.compact_session`` 调用, CLI productivity 界面
        (cleo/cli/productivity.py:484)触发。
        参数:
            session_id: 目标 session id。
        """
        runtime = self._sessions[session_id]
        async with runtime.lock:
            await runtime.thread.compact()

    async def archive_session(self, session_id: str) -> bool:
        """Archive an idle thread. A failed archive leaves its route usable."""
        runtime = self._sessions[session_id]
        async with runtime.lock:
            if runtime.active_turn is not None:
                raise ValueError(tr("service.archive_busy"))
            archived = await _archive_thread(runtime.client, runtime.thread.id)
            self._sessions.pop(session_id)
        await runtime.client.close()
        return archived

    async def archive_native_session(self, native_id: str) -> bool:
        """Archive after the app or idle release closed the original client."""
        async with self._client() as client:
            return await _archive_thread(client, native_id)

    async def unarchive_session(self, native_id: str) -> None:
        """Older Codex clients may only support local restoration."""
        async with self._client() as client:
            restore = getattr(client, "thread_unarchive", None)
            if restore:
                await restore(native_id)

    async def cancel(self, session_id: str) -> None:
        """中断 session 中正在运行的 turn。

        由 ``AgentAdapter.cancel`` 调用。
        参数:
            session_id: 目标 session id; 存在 active turn 时调用其
                ``interrupt``。
        """
        runtime = self._sessions[session_id]
        await runtime.approvals.questions.cancel_all()
        await runtime.approvals.cancel_pending()
        if runtime.active_turn is not None:
            await runtime.active_turn.interrupt()

    async def close(self, session_id: str) -> None:
        """关闭 session: 中断进行中的 turn 并关闭 client。

        由 ``AgentAdapter.close`` / ``AgentAdapter.aclose`` 调用。
        参数:
            session_id: 目标 session id; 不存在则静默返回。
        """
        runtime = self._sessions.get(session_id)
        if runtime is None:
            return
        await runtime.approvals.questions.cancel_all()
        await runtime.approvals.cancel_pending()
        if runtime.active_turn is not None:
            await runtime.active_turn.interrupt()
        # Forget the session only once its app-server has exited: until then that process
        # holds the native writer, and a failed close must stay retryable (#210). The SDK
        # forgets its process before stopping it, so Cleo keeps hold of it here and checks.
        if runtime.app_server is None:
            runtime.app_server = self._app_server(runtime)
        close_error = None
        try:
            await runtime.client.close()
        except Exception as error:
            close_error = error
        if not await asyncio.to_thread(self._stop_app_server, runtime.app_server):
            raise RuntimeError(
                f"Codex app-server {getattr(runtime.app_server, 'pid', '?')} is still running"
            ) from close_error
        if self._sessions.get(session_id) is runtime:
            self._sessions.pop(session_id, None)

    @staticmethod
    def _app_server(runtime: _CodexRuntime) -> Any:
        """Purpose: The session's app-server process, or None when it has none (yet)."""
        sync = getattr(getattr(runtime.client, "_client", None), "_sync", None)
        return getattr(sync, "_proc", None)

    @staticmethod
    def _stop_app_server(process: Any) -> bool:
        """Purpose: Make sure an app-server has exited. Output: True once it has.

        Waits briefly for the close to finish, then terminates, then kills.
        """
        if process is None:
            return True
        for stop in (None, "terminate", "kill"):
            if process.poll() is not None:
                return True
            try:
                if stop:
                    getattr(process, stop)()
                process.wait(timeout=2)
            except Exception:
                pass
        return process.poll() is not None

    async def _start_turn(
        self,
        runtime: _CodexRuntime,
        prompt: str | Input,
        client_id: str | None = None,
    ) -> AsyncTurnHandle:
        runtime.has_started_turn = True
        options = runtime.options
        service_tier = await self._effective_service_tier(runtime)
        # The high-level SDK call cannot carry ``clientUserMessageId``; a tagged message is sent
        # through the request below, which builds the same parameters.
        if options.approval_mode != "user" and service_tier != "default" and not client_id:
            return await runtime.thread.turn(
                prompt,
                approval_mode=(
                    self._sdk_approval_mode(options.approval_mode)
                    if options.approval_mode
                    else None
                ),
                effort=ReasoningEffort(options.effort) if options.effort else None,
                model=options.model,
                sandbox=Sandbox(options.sandbox) if options.sandbox else None,
                **({"service_tier": service_tier} if service_tier else {}),
            )
        params = {
            "approvalPolicy": "on-request", "approvalsReviewer": "user",
            "effort": options.effort, "model": options.model,
            "sandboxPolicy": self._sandbox_policy(options.sandbox),
        }
        if options.approval_mode != "user":
            policy, reviewer = _approval_mode_override_settings(
                self._sdk_approval_mode(options.approval_mode) if options.approval_mode else None,
            )
            params.pop("approvalPolicy")
            params.pop("approvalsReviewer")
            if policy is not None:
                params["approvalPolicy"] = policy.model_dump(mode="json")
            if reviewer is not None:
                params["approvalsReviewer"] = reviewer.value
        if service_tier is not None:
            # Explicit null clears Fast and Ultrafast; the high-level SDK omits None values.
            params["serviceTier"] = None if service_tier == "default" else service_tier
        if client_id:
            params["clientUserMessageId"] = client_id
        started = await runtime.client._client.turn_start(
            runtime.thread.id,
            prompt if isinstance(prompt, str) else _to_wire_input(_normalize_run_input(prompt)),
            params=params,
        )
        return AsyncTurnHandle(runtime.client, runtime.thread.id, started.turn.id)

    def computer_session(self, client_key: str) -> str | None:
        """Purpose: Find the session whose computer MCP server uses a key. Output: session id."""
        for session_id, runtime in self._sessions.items():
            if getattr(runtime.client, "_cleo_computer_client", None) == client_key:
                return session_id
        return None

    def delegation_parent_key(self, session_id: str) -> str | None:
        """Purpose: Bind child tools to their host. Input: session ID. Output: launch key."""
        if self._memory_mcp is None or not can_delegate(self._sessions[session_id].swarm_role):
            return None
        return getattr(self._sessions[session_id].client, "_cleo_computer_client", None)

    @staticmethod
    def _client(config: CodexConfig | None = None, *, legacy: bool = False) -> AsyncCodex:
        config = isolated_codex_config(config)
        # Desktop selects the CLI bundled with its validated Python SDK runtime.
        if (codex_bin := os.environ.get("CLEO_CODEX_BIN")) and not (
            config is not None and config.codex_bin
        ):
            config = config or CodexConfig()
            config.codex_bin = codex_bin
        client = AsyncCodex(config=config) if config is not None else AsyncCodex()
        # Native Codex owns its sandbox credentials. The retired isolated-home repair
        # must never copy credentials or rotate accounts in this shared directory.
        return client

    def _client_with_approvals(
        self, approvals: CodexApprovalBroker, *, context=None, legacy: bool = False,
        approval_mode: str | None = None, computer_client: str | None = None,
    ) -> AsyncCodex:
        memory = (
            self._memory_mcp.for_context(context)
            if context and self._memory_mcp
            else self._memory_mcp
        )
        # The computer broker and the bound Cleo tools share this session identity.
        computer_client = computer_client or secrets.token_hex(16)
        mode = approval_mode or self._approval_mode
        if isinstance(memory, MemoryMcp):
            config, host = memory.codex_launch(approval_mode=mode, computer_client=computer_client)
        else:
            # Subscription assessments can supply a Codex config without any Cleo tools.
            config = (memory.codex_config(approval_mode=mode, computer_client=computer_client)
                      if memory else None)
            host = HostContext(role=current_swarm_role.get())
        # In default mode Codex otherwise omits the question tool from the model's
        # catalog. Only interactive Cleo roots have a user to answer it.
        if host.memory and host.role == "root":
            config = replace(config, config_overrides=(
                *config.config_overrides, "features.default_mode_request_user_input=true",
            ))
        client = self._client(config, legacy=legacy)
        client._cleo_computer_client = computer_client
        client._cleo_host_context = host
        async_client = getattr(client, "_client", None)
        sync_client = getattr(async_client, "_sync", None)
        if sync_client is None or not hasattr(sync_client, "_approval_handler"):
            raise RuntimeError("Installed openai-codex SDK does not expose approval callbacks.")
        sync_client._approval_handler = approvals.handle
        approvals.questions.transport_alive = lambda: (
            getattr(sync_client, "_proc", None) is None or sync_client._proc.poll() is None
        )
        return client

    @staticmethod
    def _sdk_approval_mode(value: str) -> ApprovalMode:
        return ApprovalMode(value)

    @staticmethod
    async def _manual_thread(
        client, operation, cwd, options, thread_id=None, *, instructions, config=None,
    ) -> AsyncThread:
        # The high-level SDK only exposes automatic review and deny-all presets.
        await client._ensure_initialized()
        params = {
            "approvalPolicy": "on-request", "approvalsReviewer": "user", "cwd": cwd,
            "model": options.model,
            "sandbox": ("danger-full-access"
                        if options.sandbox == "full-access" else options.sandbox),
            "developerInstructions": instructions,
        }
        if config:
            params["config"] = config
        method = getattr(client._client, operation)
        result = await method(thread_id, params) if thread_id else await method(params)
        return AsyncThread(client, result.thread.id)

    @staticmethod
    def _sandbox_policy(value: str | None) -> dict[str, Any] | None:
        if value == "read-only":
            return {"type": "readOnly"}
        if value == "workspace-write":
            return {"type": "workspaceWrite"}
        if value == "full-access":
            return {"type": "dangerFullAccess"}
        return None

    @classmethod
    def _native_session(cls, thread: Any) -> NativeSession:
        """把 SDK thread 对象归一化为 ``NativeSession``。

        参数:
            thread: SDK 返回的 thread 模型, 来自 ``list_native_sessions`` /
                ``read_native_session`` 的响应。
        返回:
            ``NativeSession``, 供 CLI 展示会话列表/详情。
        """
        data = thread.model_dump(mode="json", by_alias=True, exclude_none=True)
        return NativeSession(
            id=str(data["id"]),
            name=cls._optional_text(data.get("name")),
            preview=str(data.get("preview") or ""),
            cwd=cls._scalar(data.get("cwd")),
            status=cls._scalar(data.get("status")),
            source=cls._scalar(data.get("source")),
            model_provider=str(data.get("modelProvider") or "openai"),
            created_at=cls._timestamp(data.get("createdAt")),
            updated_at=cls._timestamp(data.get("updatedAt")),
        )

    @staticmethod
    def _timestamp(value: Any) -> str:
        """把时间戳归一化为 ISO 字符串。

        参数:
            value: SDK 字段值(秒级时间戳或已是字符串), 来自 ``_native_session``。
        返回:
            ISO 格式字符串; 空值返回空串。
        """
        if isinstance(value, (int, float)):
            return datetime.fromtimestamp(value, UTC).isoformat()
        return str(value or "")

    @staticmethod
    def _optional_text(value: Any) -> str | None:
        """把任意值归一化为可选文本(空串归一为 None)。

        参数:
            value: SDK 字段值, 来自 ``_native_session`` / ``account_status``。
        返回:
            非空字符串或 None。
        """
        text = CodexProvider._scalar(value)
        return text or None

    @staticmethod
    def _scalar(value: Any) -> str:
        """把 SDK 字段(Enum / RootModel / dict 包装)展开为标量字符串。

        参数:
            value: SDK 模型字段值, 可能为 Enum、含 ``root`` 的 RootModel 或
                dict; 被 ``_native_session`` / ``list_models`` 等多处调用。
        返回:
            展开后的字符串; 空值返回空串。
        """
        if isinstance(value, Enum):
            return str(value.value)
        if isinstance(value, dict):
            root = value.get("root")
            if root is not None:
                return CodexProvider._scalar(root)
            return str(value.get("type") or value)
        root = getattr(value, "root", None)
        if root is not None:
            return CodexProvider._scalar(root)
        return str(value or "")

    @staticmethod
    def _notification_data(payload: Any) -> dict[str, Any]:
        """把 turn notification 的 payload 统一转成 JSON dict。

        参数:
            payload: SDK notification 的 payload, 可能是 pydantic 模型
                (走 ``model_dump``)或带 ``params`` 的对象, 来自 ``prompt``
                的流式循环。
        返回:
            dict; 无法得到 dict 时包装为 ``{"value": ...}``。
        """
        if hasattr(payload, "model_dump"):
            data = payload.model_dump(mode="json", by_alias=True, exclude_none=True)
            return data if isinstance(data, dict) else {"value": data}
        params = getattr(payload, "params", None)
        return params if isinstance(params, dict) else {"value": str(payload)}

    def _event_from_notification(
        self,
        method: str,
        data: dict[str, Any],
    ) -> AgentEvent | None:
        """把 Codex notification 映射为统一的 ``AgentEvent``。

        参数:
            method: notification 的 JSON-RPC method(如
                ``item/agentMessage/delta``), 来自 ``prompt`` 的流式循环。
            data: ``_notification_data`` 归一化后的 payload dict。
        返回:
            对应的 ``AgentEvent``(原始 payload 保存在 ``data.payload``,
            schema_version=2); turn 边界等不产生事件时返回 None(调用方跳过)。
        """
        if method in {"turn/started", "turn/completed"}:
            return None

        item = data.get("item")
        item_type = item.get("type") if isinstance(item, dict) else None
        event_type: str
        text: str | None = None
        if method == "item/agentMessage/delta":
            event_type = "assistant_message_chunk"
            text = str(data.get("delta") or "") or None
        elif method == "item/completed" and item_type == "agentMessage":
            event_type = "assistant_message_completed"
            text = str(item.get("text") or "") or None
        elif method in {
            "item/reasoning/summaryTextDelta",
            "item/reasoning/textDelta",
        }:
            event_type = "thought"
            text = str(data.get("delta") or "") or None
        elif method == "item/commandExecution/outputDelta":
            event_type = "terminal_output"
            text = str(data.get("delta") or "") or None
        elif method in {
            "item/fileChange/outputDelta",
            "item/fileChange/patchUpdated",
        }:
            event_type = "file_change"
            text = str(data.get("delta") or "") or None
        elif method in {"turn/plan/updated", "item/plan/delta"}:
            event_type = "plan_update"
        elif method == "turn/diff/updated":
            event_type = "file_change"
            text = str(data.get("diff") or "") or None
        elif method in {"item/autoApprovalReview/started", "item/autoApprovalReview/completed"}:
            event_type = "approval_review"
        elif method == "error":
            event_type = "error"
            error = data.get("error")
            message = error.get("message") if isinstance(error, dict) else None
            text = str(message or data.get("message") or "") or None
        elif method == "item/commandExecution/terminalInteraction":
            event_type = "terminal_output"
        elif method in {"item/started", "item/completed"}:
            tool_types = {
                "commandExecution",
                "mcpToolCall",
                "dynamicToolCall",
                "collabAgentToolCall",
                "serverRequest",
            }
            if item_type in tool_types:
                event_type = "tool_call" if method == "item/started" else "tool_result"
            elif item_type == "fileChange":
                event_type = "file_change"
            elif item_type == "plan":
                event_type = "plan_update"
            elif item_type == "reasoning":
                event_type = "thought"
            else:
                event_type = "provider_event"
        elif method in {
            "thread/tokenUsage/updated",
            "account/rateLimits/updated",
        }:
            event_type = "status"
        else:
            event_type = "provider_event"

        return AgentEvent(
            provider=self.name,
            type=event_type,
            text=text,
            data={
                "provider_event_type": method,
                "schema_version": 2,
                "payload": data,
            },
        )

    @staticmethod
    def _turn_status(value: Any) -> str:
        """把 SDK 的 turn status 归一化为内部状态词。

        参数:
            value: ``turn/completed`` payload 中的 status 字段值, 来自
                ``prompt`` 的流式循环。
        返回:
            归一化后的状态: ``inProgress``→``running``、
            ``interrupted``→``cancelled``, 其余原样, 空值为 ``failed``。
        """
        status = str(value or "failed")
        return {"inProgress": "running", "interrupted": "cancelled"}.get(status, status)
