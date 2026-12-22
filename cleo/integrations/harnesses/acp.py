from __future__ import annotations

import asyncio
import os
import secrets
import shutil
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from acp import (
    PROTOCOL_VERSION,
    ReadTextFileResponse,
    RequestPermissionResponse,
    WriteTextFileResponse,
    spawn_agent_process,
    text_block,
)
from acp.schema import (
    AllowedOutcome,
    ClientCapabilities,
    DeniedOutcome,
    FileSystemCapabilities,
    Implementation,
)

from cleo.harnesses.approvals import PermissionBroker
from cleo.harnesses.capabilities import PROVIDER_CAPABILITIES
from cleo.harnesses.control import HarnessModel, SessionOptions
from cleo.harnesses.models import AgentEvent, EventCallback, emit_event
from cleo.harnesses.provider import ProviderSession, ProviderTurn
from cleo.i18n import tr
from cleo.integrations.harnesses.memory import MemoryMcp
from cleo.routing.scope import can_delegate, current_swarm_role


class SessionResumeUnsupported(ValueError):
    """The agent does not implement session/load; no prompt has been sent."""


@dataclass(frozen=True, slots=True)
class AcpAgentSpec:
    """一个 ACP(agent-client-protocol) agent 的启动规格描述。

    由 ``create_provider``(cleo/integrations/harnesses/factory.py) 根据
    settings 中的 ``acp`` 类型配置构造, 传入 ``AcpProvider.__init__``。
    """

    command: str
    args: tuple[str, ...] = ()
    env: dict[str, str] = field(default_factory=dict)
    auth_method: str | None = None
    auto_approve: bool = False
    model_config_id: str | None = None
    replace_env: bool = False
    approval_mode: str | None = None


class _AcpClientHost:
    """ACP client 侧宿主: 实现 agent 进程反向调用的 client 接口。

    实例被传给 ``acp.spawn_agent_process``(见 ``AcpProvider._connect``),
    agent-client-protocol 框架在处理 JSON-RPC 请求/通知时调用其
    ``session_update`` / ``request_permission`` / ``read_text_file`` /
    ``write_text_file`` 方法。
    """

    def __init__(self, provider: str, project_path: str, auto_approve: bool) -> None:
        """初始化 client host。

        参数:
            provider: provider 名称, 来自 ``AcpProvider.name``(``_connect`` 传入),
                用于标记生成事件的来源。
            project_path: 项目根目录, 来自 ``create_session`` / ``resume_session``
                的调用方(``AgentAdapter``), 用于限制文件访问范围。
            auto_approve: 是否自动批准权限请求, 来自 ``AcpAgentSpec.auto_approve``。
        """
        self._provider = provider
        self._root = Path(project_path).resolve()
        self.approval_mode = "auto_allow" if auto_approve else "deny_all"
        # Configured auto-approval and any mode chosen for the session are kept when the
        # desktop turns on user approvals; the implicit deny-all default is not (Q6).
        self.approval_mode_explicit = auto_approve
        self.approvals = PermissionBroker(provider)
        self._turn_active = False
        self._callback: EventCallback | None = None
        self.events: list[AgentEvent] = []
        self.response_parts: list[str] = []
        self._todo_tool_ids: set[str] = set()

    def begin_turn(self, callback: EventCallback | None) -> None:
        """开始一次新 turn, 重置事件与响应缓冲。

        参数:
            callback: 事件回调, 由 ``AcpProvider.prompt`` 传入(源自
                ``AgentAdapter.prompt`` 的 ``on_event``), 用于实时推送事件;
                同时清空 ``events`` / ``response_parts`` 供本次 turn 收集。
        """
        self._callback = callback
        self.events.clear()
        self.response_parts.clear()
        self._todo_tool_ids.clear()
        self._turn_active = True
        self.approvals.callback = self._permission_event
        self.approvals.reviewed_items.clear()

    async def _permission_event(self, event: AgentEvent) -> None:
        self.events.append(event)
        await emit_event(self._callback, event)

    async def end_turn(self) -> None:
        self._turn_active = False
        await self.approvals.cancel_all()
        self.approvals.callback = None
        self._callback = None

    async def session_update(self, session_id: str, update: Any, **_kwargs: Any) -> None:
        """接收 agent 的 ``session/update`` 通知并归一化为 ``AgentEvent``。

        由 agent-client-protocol 框架在 agent 进程推送 session 更新时调用。
        参数:
            session_id: ACP session id, 由框架传入。
            update: ACP schema 定义的 update 模型(pydantic model), 由框架传入。
            **_kwargs: 框架附加的扩展字段, 忽略。
        返回:
            None; 归一化后的 ``AgentEvent`` 追加到 ``self.events``(由
            ``AcpProvider.prompt`` 消费打包进 ``ProviderTurn``), 文本 chunk
            追加到 ``response_parts``, 并经 ``emit_event`` 推给上层回调。
        """
        data = update.model_dump(by_alias=True, exclude_none=True)
        native_event_type = data.get("sessionUpdate", type(update).__name__)
        event_type = {
            "agent_message_chunk": "assistant_message_chunk",
            "agent_thought_chunk": "thought",
            "tool_call": "tool_call",
            "tool_call_update": "tool_result",
            "plan": "plan_update",
            # Context occupancy is kept with the other status readings a conversation replays.
            "usage_update": "status",
        }.get(native_event_type, "provider_event")
        plan_event = None
        if native_event_type in {"tool_call", "tool_call_update"}:
            # OpenCode reports TodoWrite as a tool; later updates can omit its title.
            tool_id = data.get("toolCallId")
            if tool_id and str(data.get("title") or "").casefold() == "todowrite":
                self._todo_tool_ids.add(tool_id)
            raw_input = data.get("rawInput")
            todos = raw_input.get("todos") if isinstance(raw_input, dict) else None
            if (tool_id in self._todo_tool_ids and data.get("status") != "failed"
                    and isinstance(todos, list)):
                plan_event = AgentEvent(
                    provider=self._provider, type="plan_update", data={"plan": [
                        {"step": todo.get("content"), "status": todo.get("status")}
                        for todo in todos if isinstance(todo, dict)
                    ]},
                )
        content = data.get("content") or {}
        text = content.get("text") if isinstance(content, dict) else None
        data = {
            "provider_event_type": native_event_type,
            "schema_version": 1,
            "payload": data,
        }
        event = AgentEvent(provider=self._provider, type=event_type, text=text, data=data)
        outgoing = [event] if plan_event is None else [event, plan_event]
        self.events.extend(outgoing)
        if native_event_type == "agent_message_chunk" and text:
            self.response_parts.append(text)
        callback = self._callback
        for emitted in outgoing:
            await emit_event(callback, emitted)

    async def request_permission(
        self,
        session_id: str,
        tool_call: Any,
        options: list[Any],
        **_kwargs: Any,
    ) -> RequestPermissionResponse:
        """响应 agent 发起的 ``session/request_permission`` 请求。

        由 agent-client-protocol 框架在 agent 请求工具执行权限时同步调用。
        参数:
            session_id: ACP session id, 由框架传入。
            tool_call: 请求权限的 tool call 描述, 由框架传入(未直接使用)。
            options: agent 提供的可选权限项列表, 每项含 ``kind`` / ``option_id``。
            **_kwargs: 框架附加的扩展字段, 忽略。
        返回:
            ``RequestPermissionResponse``, 由框架回传给 agent 进程;
            ``auto_approve`` 时优先选 allow 类选项, 否则优先 reject,
            无匹配项时返回 cancelled。
        """
        if not self._turn_active:
            return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))
        native = tool_call.model_dump(by_alias=True, exclude_none=True) if tool_call else {}
        decisions = {}
        for kind, decision in (("allow_once", "accept"), ("allow_always", "acceptForSession"),
                               ("reject_once", "decline"), ("reject_always", "decline")):
            option = next((o for o in options if o.kind == kind), None)
            if option is not None:
                decisions.setdefault(decision, option)
        # Qwen reports a JSON argument preview (often just "{}") as the title.
        # Keep the actual tool identity visible when the user is asked to approve.
        command = native.get("title")
        metadata = native.get("_meta")
        if isinstance(metadata, dict) and isinstance(metadata.get("toolName"), str):
            tool_name = metadata["toolName"]
            if tool_name and tool_name not in (command or ""):
                command = f"{tool_name} {command}" if command and command != "{}" else tool_name
        request = self.approvals.request(
            method="session/request_permission", threadId=session_id,
            itemId=str(native.get("toolCallId") or ""), cwd=str(self._root),
            command=str(command or "工具请求"), permissions=native.get("rawInput"),
            title="允许此工具操作？", reason="由当前 ACP 服务请求。",
            availableDecisions=[*decisions, "cancel"],
            decisionLabels={key: option.name for key, option in decisions.items()},
        )
        if self.approval_mode == "user":
            decision = await self.approvals.ask(request)
            selected = decisions.get(decision)
            if selected is None:
                return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))
            return RequestPermissionResponse(
                outcome=AllowedOutcome(outcome="selected", option_id=selected.option_id),
            )
        kinds = ("allow_once", "allow_always") if self.approval_mode == "auto_allow" else (
            "reject_once",
            "reject_always",
        )
        selected = next(
            (option for kind in kinds for option in options if option.kind == kind),
            None,
        )
        decision = next((key for key, option in decisions.items() if option is selected), "cancel")
        await self.approvals.record(request, decision, source="policy", policy=self.approval_mode)
        if selected is None:
            return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))
        return RequestPermissionResponse(
            outcome=AllowedOutcome(outcome="selected", option_id=selected.option_id)
        )

    async def read_text_file(
        self,
        session_id: str,
        path: str,
        line: int | None = None,
        limit: int | None = None,
        **_kwargs: Any,
    ) -> ReadTextFileResponse:
        """响应 agent 的 ``fs/read_text_file`` 请求, 读取工作区内文本文件。

        由 agent-client-protocol 框架在 agent 请求读文件时调用(需 client
        capabilities 声明 ``read_text_file=True``, 见 ``_connect``)。
        参数:
            session_id: ACP session id, 由框架传入。
            path: 目标文件路径, 由 agent 提供; 经 ``_workspace_path`` 校验
                必须位于项目根目录内。
            line: 起始行号(1-based), 可选, 由 agent 提供。
            limit: 最多读取行数, 可选, 由 agent 提供。
        返回:
            ``ReadTextFileResponse``, 内容为(可选按行切片后的)文件文本,
            由框架回传给 agent 进程。
        """
        file_path = self._workspace_path(path)
        content = await asyncio.to_thread(file_path.read_text, encoding="utf-8")
        if line is not None or limit is not None:
            lines = content.splitlines(keepends=True)
            start = (line or 1) - 1
            content = "".join(lines[start:] if limit is None else lines[start : start + limit])
        return ReadTextFileResponse(content=content)

    async def write_text_file(
        self,
        session_id: str,
        path: str,
        content: str,
        **_kwargs: Any,
    ) -> WriteTextFileResponse:
        """响应 agent 的 ``fs/write_text_file`` 请求, 写入工作区内文本文件。

        由 agent-client-protocol 框架在 agent 请求写文件时调用。
        参数:
            session_id: ACP session id, 由框架传入。
            path: 目标文件路径, 由 agent 提供; 经 ``_workspace_path`` 校验
                必须位于项目根目录内, 缺失的父目录会自动创建。
            content: 要写入的完整文本, 由 agent 提供。
            **_kwargs: 框架附加的扩展字段, 忽略。
        返回:
            空的 ``WriteTextFileResponse``, 由框架回传给 agent 进程表示成功。
        """
        file_path = self._workspace_path(path)
        await asyncio.to_thread(file_path.parent.mkdir, parents=True, exist_ok=True)
        await asyncio.to_thread(file_path.write_text, content, encoding="utf-8")
        return WriteTextFileResponse()

    def _workspace_path(self, value: str) -> Path:
        """将 agent 给出的路径解析为绝对路径并限制在项目根目录内。

        参数:
            value: 来自 ``read_text_file`` / ``write_text_file`` 的 agent 侧路径。
        返回:
            已 resolve 的 ``Path``; 路径越出项目根目录时抛出 ``PermissionError``。
        """
        path = Path(value)
        if not path.is_absolute():
            path = self._root / path
        path = path.resolve()
        if not path.is_relative_to(self._root):
            raise PermissionError(f"ACP file access is outside the project: {path}")
        return path


@dataclass(slots=True)
class _AcpRuntime:
    """单个 ACP session 的运行时状态(connection / 进程 manager / host / 锁)。

    由 ``AcpProvider.create_session`` / ``resume_session`` 创建并存入
    ``AcpProvider._sessions``, 在 ``prompt`` / ``cancel`` / ``close`` 中消费。
    """

    connection: Any
    manager: AbstractAsyncContextManager[Any]
    host: _AcpClientHost
    config_options: tuple[Any, ...] = ()
    options: SessionOptions = field(default_factory=SessionOptions)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    active: bool = False
    # Identifies this session's computer MCP server to the desktop broker.
    computer_client: str = ""
    swarm_role: str = field(default_factory=current_swarm_role.get)


class AcpProvider:
    """基于 agent-client-protocol 的通用 provider, 实现 ``AgentProvider`` 协议。

    由 ``create_provider``(factory.py) 按 ``acp`` 类型配置实例化并注册进
    ``AgentAdapter``; 上层通过 ``AgentAdapter`` 调用其 create/prompt/close 等方法。
    """

    provider_type = "acp"
    native_history = "acp"
    capabilities = PROVIDER_CAPABILITIES["acp"]

    def __init__(
        self, name: str, spec: AcpAgentSpec, *, memory_mcp: MemoryMcp | None = None,
    ) -> None:
        """初始化 provider。

        参数:
            name: provider 名称, 来自 settings 中 providers 字典的 key
                (由 ``create_provider`` 传入)。
            spec: ACP agent 启动规格, 由 ``create_provider`` 根据配置构造。
        """
        self.name = name
        self._spec = spec
        self._client = Path(spec.command).stem.lower()
        self._memory_mcp = memory_mcp
        self._sessions: dict[str, _AcpRuntime] = {}

    async def check_connection(self, project_path: str) -> None:
        """Start the configured command and complete a short-lived ACP handshake."""
        resolved_path = str(Path(project_path).expanduser().resolve())
        if self._client == "agy":
            await self.inspect_antigravity_account(resolved_path)
            return
        _connection, manager, _host, _initialize = await self._connect(resolved_path)
        await manager.__aexit__(None, None, None)

    async def inspect_antigravity_account(self, project_path: str) -> dict:
        """Only session/new confirms login. Read its catalog without switching models."""
        connection, manager, _, _ = await self._connect(project_path)
        try:
            created = await connection.new_session(cwd=project_path, mcp_servers=[])
            option = self._config_option(
                tuple(created.config_options or ()), option_id=self._spec.model_config_id,
                category="model", fallback_id="model",
            )
            payload = self._config_payload(option) if option else {}
            choices = self._select_options(payload.get("options", []))
            if not choices:
                raise ValueError(tr("subscriptions.antigravity_no_models"))
            result = {"status": "connected", "models": [value for value, _, _ in choices]}
            # Only expose the optional plan label, never other account metadata.
            info = (getattr(created, "field_meta", None) or {}).get("antigravity")
            tier = info.get("tier") if isinstance(info, dict) else None
            if isinstance(tier, dict) and isinstance(tier.get("name"), str):
                result["plan"] = tier["name"].strip()[:100]
            return result
        finally:
            await manager.__aexit__(None, None, None)

    async def account_usage(self):
        if self._client != "agy":
            raise NotImplementedError("This ACP client has no account usage reader.")
        from cleo.integrations.harnesses.antigravity_usage import read_usage

        return await read_usage(self._spec.command, self._environment())

    async def list_models(self, project_path: str) -> tuple[HarnessModel, ...]:
        """Read model-specific effort levels from a short-lived ACP session."""
        resolved_path = str(Path(project_path).expanduser().resolve())
        connection, manager, _host, _initialize = await self._connect(resolved_path)
        try:
            created = await connection.new_session(cwd=resolved_path, mcp_servers=[])
            config_options = tuple(created.config_options or ())
            target = self._config_option(
                config_options,
                option_id=self._spec.model_config_id,
                category="model",
                fallback_id="model",
            )
            if target is None:
                if self._spec.model_config_id:
                    raise ValueError(
                        f"ACP provider {self.name!r} did not expose config option "
                        f"{self._spec.model_config_id!r}."
                    )
                return ()
            payload = self._config_payload(target)
            current = str(payload.get("currentValue") or payload.get("current_value") or "")
            model_config_id = str(payload.get("id") or "")
            models = []
            for value, label, description in self._select_options(payload.get("options", [])):
                model_options = config_options
                if value != current and self._client in {"qwen", "mcode"}:
                    # Don't cycle through the user's saved models during discovery.
                    # These clients expose effort only for the current selection.
                    model_options = ()
                elif value != current:
                    response = await connection.set_config_option(
                        model_config_id,
                        created.session_id,
                        value,
                    )
                    model_options = tuple(response.config_options or ())
                effort = self._config_option(
                    model_options,
                    category="thought_level",
                    fallback_id="effort",
                )
                effort_payload = self._config_payload(effort) if effort is not None else {}
                supported_efforts = tuple(
                    option_value
                    for option_value, _name, _description in self._select_options(
                        effort_payload.get("options", [])
                    )
                )
                default_effort = str(
                    effort_payload.get("currentValue")
                    or effort_payload.get("current_value")
                    or ""
                ) or None
                models.append(HarnessModel(
                    id=value,
                    display_name=label,
                    description=description,
                    is_default=value == current,
                    default_effort=default_effort,
                    supported_efforts=supported_efforts,
                    available=True,
                    availability_source="runtime_catalog",
                ))
            return tuple(models)
        finally:
            await manager.__aexit__(None, None, None)

    @staticmethod
    def _config_payload(option: Any) -> dict[str, Any]:
        if isinstance(option, dict):
            return option
        return option.model_dump(mode="json", by_alias=True, exclude_none=True)

    @classmethod
    def _config_option(
        cls,
        options: tuple[Any, ...],
        *,
        option_id: str | None = None,
        category: str,
        fallback_id: str,
    ) -> Any | None:
        payloads = [(option, cls._config_payload(option)) for option in options]
        if option_id:
            return next(
                (
                    option
                    for option, payload in payloads
                    if str(payload.get("id") or "") == option_id
                ),
                None,
            )
        return next(
            (
                option
                for option, payload in payloads
                if str(payload.get("category") or "") == category
                or str(payload.get("id") or "") == fallback_id
            ),
            None,
        )

    @classmethod
    def _session_options(
        cls,
        config_options: tuple[Any, ...],
        fallback: SessionOptions | None = None,
        model_config_id: str | None = None,
    ) -> SessionOptions:
        current = fallback or SessionOptions()
        model = cls._config_option(
            config_options,
            option_id=model_config_id,
            category="model",
            fallback_id="model",
        )
        effort = cls._config_option(
            config_options,
            category="thought_level",
            fallback_id="effort",
        )
        model_payload = cls._config_payload(model) if model is not None else {}
        effort_payload = cls._config_payload(effort) if effort is not None else {}
        return SessionOptions(
            model=str(
                model_payload.get("currentValue")
                or model_payload.get("current_value")
                or current.model
                or ""
            ) or None,
            effort=str(
                effort_payload.get("currentValue")
                or effort_payload.get("current_value")
                or current.effort
                or ""
            ) or None,
            approval_mode=current.approval_mode,
        )

    @classmethod
    def _select_options(cls, options: list[Any]) -> list[tuple[str, str, str]]:
        result: list[tuple[str, str, str]] = []
        for option in options:
            if not isinstance(option, dict):
                continue
            nested = option.get("options")
            if isinstance(nested, list):
                result.extend(cls._select_options(nested))
                continue
            value = str(option.get("value") or "").strip()
            if not value:
                continue
            result.append(
                (
                    value,
                    str(option.get("name") or value),
                    str(option.get("description") or ""),
                )
            )
        return result

    async def _wait_for_qwen_tools(self, connection, session_id: str, servers) -> None:
        """Qwen returns new/load before MCP discovery finishes. Check this session only."""
        if self._client != "qwen" or not servers:
            return
        names = {server.name for server in servers}
        # ACP ext_method prefixes "_" but Qwen uses an unprefixed JSON-RPC method.
        # Keep the wire-level call confined to this client extension.
        try:
            async with asyncio.timeout(30):
                while True:
                    result = await connection._conn.send_request(
                        "qwen/status/session/resources", {"sessionId": session_id},
                    )
                    mcp = result.get("mcp") or {}
                    connected = {
                        row["name"] for row in mcp.get("servers", [])
                        if row.get("mcpStatus") == "connected" and row.get("name")
                    }
                    if names <= connected:
                        return
                    if mcp.get("discoveryState") == "completed":
                        raise RuntimeError("Qwen Code failed to connect to Cleo MCP tools.")
                    await asyncio.sleep(0.1)
        except TimeoutError as error:
            raise RuntimeError("Timed out waiting for Qwen Code MCP discovery.") from error

    async def _interactive_mode(self, connection, session_id: str, options: tuple) -> tuple:
        """Route native approvals through Cleo, including after session/load."""
        key = {"qwen": "mode", "mcode": "permissionMode", "agy": "mode"}.get(self._client)
        if key is None:
            return options
        for option in options:
            payload = self._config_payload(option)
            if payload.get("id") != key:
                continue
            current = payload.get("currentValue") or payload.get("current_value")
            if current in {"default", "plan"}:
                break
            response = await connection.set_config_option(key, session_id, "default")
            return tuple(response.config_options or ())
        return options

    def _model_value(self, model: str, payload: dict) -> str:
        """Match raw Qwen IDs from earlier tasks to the client's runtime option."""
        if self._client != "qwen" or model.startswith("$runtime|"):
            return model
        choices = [v for v, _, _ in self._select_options(payload.get("options", []))]
        if model in choices:
            return model
        matches = []
        for value in choices:
            parts = value.split("|", 2)
            if len(parts) == 3 and parts[0] == "$runtime":
                if parts[2].removesuffix(f"({parts[1]})") == model:
                    matches.append(value)
        if len(matches) > 1:
            raise ValueError("Choose a specific Qwen account for this model.")
        return matches[0] if matches else model

    async def create_session(
        self,
        project_path: str,
        model: str | None = None,
    ) -> ProviderSession:
        """启动 agent 进程并创建新的 ACP session。

        由 ``AgentAdapter.create_session``(cleo/harnesses/adapter.py) 调用。
        参数:
            project_path: 项目工作目录, 由 AgentAdapter 传入, 作为 agent 进程
                的 cwd 及 session 的 cwd。
            model: 可选模型 id, 由 AgentAdapter 传入; 仅当 spec 配置了
                ``model_config_id`` 时通过 ``set_config_option`` 下发给 agent。
        返回:
            ``ProviderSession``, id 与 native_id 均为 ACP session id;
            由 AgentAdapter 记录并用于后续 ``prompt`` / ``close`` 路由。
        """
        connection, manager, host, _initialize = await self._connect(project_path)
        computer_client = secrets.token_hex(16)
        try:
            servers = self._memory_mcp.acp_servers(computer_client) if self._memory_mcp else []
            created = await connection.new_session(cwd=project_path, mcp_servers=servers)
            await self._wait_for_qwen_tools(connection, created.session_id, servers)
            config_options = await self._interactive_mode(
                connection, created.session_id, tuple(created.config_options or ()),
            )
            model_option = self._config_option(
                config_options,
                option_id=self._spec.model_config_id,
                category="model",
                fallback_id="model",
            )
            if model == "default" and self._client in {"qwen", "mcode", "agy"}:
                model = None
            if model and self._client == "agy" and model_option is None:
                raise ValueError(tr("subscriptions.antigravity_no_models"))
            if model and model_option is not None:
                payload = self._config_payload(model_option)
                model = self._model_value(model, payload)
                if (self._client not in {"qwen", "mcode", "agy"}
                        or model != payload.get("currentValue")):
                    response = await connection.set_config_option(
                        str(payload.get("id") or ""), created.session_id, model,
                    )
                    config_options = tuple(response.config_options or ())
        except BaseException:
            await manager.__aexit__(None, None, None)
            raise

        self._sessions[created.session_id] = _AcpRuntime(
            connection,
            manager,
            host,
            config_options,
            self._session_options(
                config_options,
                SessionOptions(model=model, approval_mode=host.approval_mode),
                self._spec.model_config_id,
            ),
            computer_client=computer_client,
        )
        return ProviderSession(id=created.session_id, native_id=created.session_id)

    async def resume_session(
        self,
        native_session_id: str,
        project_path: str,
        model: str | None = None,
    ) -> ProviderSession:
        """启动 agent 进程并通过 ``session/load`` 恢复既有 session。

        由 ``AgentAdapter.resume_session`` 调用。
        参数:
            native_session_id: 原生 session id, 由 AgentAdapter 从 session
                store 中取出传入。
            project_path: 项目工作目录, 由 AgentAdapter 传入。
            model: 可选模型 id(当前实现未使用, 仅为满足协议签名)。
        返回:
            ``ProviderSession``(id == native_session_id), 由 AgentAdapter 消费;
            agent 不支持 ``load_session`` capability 时抛 ``ValueError``。
        """
        connection, manager, host, initialize = await self._connect(project_path)
        capabilities = initialize.agent_capabilities
        if capabilities is None or not capabilities.load_session:
            await manager.__aexit__(None, None, None)
            raise SessionResumeUnsupported(
                f"ACP provider {self.name} does not support session/load"
            )
        computer_client = secrets.token_hex(16)
        try:
            servers = self._memory_mcp.acp_servers(computer_client) if self._memory_mcp else []
            loaded = await connection.load_session(
                cwd=project_path, session_id=native_session_id, mcp_servers=servers,
            )
            await self._wait_for_qwen_tools(connection, native_session_id, servers)
            config_options = await self._interactive_mode(
                connection, native_session_id, tuple(loaded.config_options or ()),
            )
        except BaseException:
            await manager.__aexit__(None, None, None)
            raise

        self._sessions[native_session_id] = _AcpRuntime(
            connection,
            manager,
            host,
            config_options,
            self._session_options(
                config_options,
                SessionOptions(model=model, approval_mode=host.approval_mode),
                self._spec.model_config_id,
            ),
            computer_client=computer_client,
        )
        return ProviderSession(id=native_session_id, native_id=native_session_id)

    def replayed_messages(self, session_id: str) -> list[tuple[str, str]]:
        """Read messages a provider voluntarily replayed during session/load."""
        host = self._sessions[session_id].host
        chunks = []
        roles = {"user_message_chunk": "user", "agent_message_chunk": "assistant"}
        for event in host.events:
            role = roles.get(event.data.get("provider_event_type"))
            if not role or not event.text:
                continue
            if chunks and chunks[-1][0] == role:
                chunks[-1] = (role, chunks[-1][1] + event.text)
            else:
                chunks.append((role, event.text))
        return chunks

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

    def session_options(self, session_id: str) -> SessionOptions:
        """Return the model and effort exposed by the ACP session."""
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
        """Update model or effort only when the ACP agent exposes that control."""
        if sandbox is not None:
            raise ValueError("This ACP harness does not expose sandbox controls.")
        if approval_mode is not None and approval_mode not in {"user", "auto_allow", "deny_all"}:
            raise ValueError(f"Unsupported ACP approval mode: {approval_mode}")
        runtime = self._sessions[session_id]
        async with runtime.lock:
            for value, category, fallback_id, configured_id in (
                (model, "model", "model", self._spec.model_config_id),
                (effort, "thought_level", "effort", None),
            ):
                if value is None:
                    continue
                option = self._config_option(
                    runtime.config_options,
                    option_id=configured_id,
                    category=category,
                    fallback_id=fallback_id,
                )
                if option is None:
                    raise ValueError(
                        f"ACP provider {self.name!r} does not expose a {fallback_id} control."
                    )
                payload = self._config_payload(option)
                if category == "model":
                    value = self._model_value(value, payload)
                supported = {
                    option_value
                    for option_value, _label, _description in self._select_options(
                        payload.get("options", [])
                    )
                }
                if value not in supported:
                    raise ValueError(
                        f"ACP provider {self.name!r} does not support {fallback_id} {value!r}."
                    )
                response = await runtime.connection.set_config_option(
                    str(payload.get("id") or ""),
                    session_id,
                    value,
                )
                runtime.config_options = tuple(response.config_options or ())
            runtime.options = self._session_options(
                runtime.config_options,
                runtime.options,
                self._spec.model_config_id,
            )
            if approval_mode is not None:
                runtime.host.approval_mode = approval_mode
                runtime.host.approval_mode_explicit = True
                runtime.options = replace(runtime.options, approval_mode=approval_mode)
            return runtime.options

    async def enable_user_approvals(self, session_id: str) -> None:
        """Purpose: Route permission requests to the user, as Codex and Claude do.

        Input: Session id. Output: None. A configured or chosen approval mode is kept.
        """
        runtime = self._sessions[session_id]
        runtime.host.approvals.enabled = True
        if not runtime.host.approval_mode_explicit:
            runtime.host.approval_mode = "user"
            runtime.options = replace(runtime.options, approval_mode="user")

    async def resolve_approval(self, session_id: str, approval_id: str, decision: str) -> dict:
        return await self._sessions[session_id].host.approvals.resolve(approval_id, decision)

    async def prompt(
        self,
        session_id: str,
        prompt: str,
        on_event: EventCallback | None = None,
    ) -> ProviderTurn:
        """向指定 session 发送一次 prompt 并等待 turn 完成。

        由 ``AgentAdapter.prompt`` 调用; 同一 session 通过锁串行执行。
        参数:
            session_id: ``create_session`` / ``resume_session`` 返回的 session id。
            prompt: 用户输入文本, 由 AgentAdapter 传入, 包装为 ACP text block。
            on_event: 实时事件回调, 由 AgentAdapter 传入, 转发给
                ``_AcpClientHost`` 在 ``session_update`` 中触发。
        返回:
            ``ProviderTurn``, 含聚合响应文本、本 turn 全部 ``AgentEvent`` 及
            由 stop_reason 映射的 status; 由 AgentAdapter 持久化并返回给 CLI。
        """
        runtime = self._sessions[session_id]
        async with runtime.lock:
            runtime.host.begin_turn(on_event)
            runtime.active = True
            try:
                result = await runtime.connection.prompt(session_id, [text_block(prompt)])
            except asyncio.CancelledError:
                await runtime.host.end_turn()
                await runtime.connection.cancel(session_id)
                raise
            finally:
                await runtime.host.end_turn()
                runtime.active = False

        return ProviderTurn(
            native_session_id=session_id,
            turn_id=f"acp_{secrets.token_hex(6)}",
            status="completed" if result.stop_reason == "end_turn" else result.stop_reason,
            response="".join(runtime.host.response_parts) or None,
            events=tuple(runtime.host.events),
        )

    async def cancel(self, session_id: str) -> None:
        """取消 session 中正在运行的 turn。

        由 ``AgentAdapter.cancel`` 调用。
        参数:
            session_id: 目标 session id, 由 AgentAdapter 传入; 仅当该 session
                当前处于 active(prompt 进行中)时向 agent 发送 cancel 通知。
        """
        runtime = self._sessions[session_id]
        await runtime.host.end_turn()
        if runtime.active:
            await runtime.connection.cancel(session_id)

    async def close(self, session_id: str) -> None:
        """关闭 session 并终止 agent 子进程。

        由 ``AgentAdapter.close`` / ``AgentAdapter.aclose`` 调用。
        参数:
            session_id: 目标 session id; 若 session 不存在则静默返回,
                若 turn 仍在运行则先 cancel, 再退出进程 context manager。
        """
        runtime = self._sessions.pop(session_id, None)
        if runtime is None:
            return
        await runtime.host.end_turn()
        if runtime.active:
            await runtime.connection.cancel(session_id)
        await runtime.manager.__aexit__(None, None, None)

    def _environment(self) -> dict[str, str]:
        if self._spec.replace_env:
            return self._spec.env
        if self._client == "agy":
            from cleo.integrations.subscriptions import runtime_environment

            # Use the same GUI search path and account defaults as the login check.
            return {**runtime_environment(), **self._spec.env}
        return {**os.environ, **self._spec.env}

    async def _connect(self, project_path: str) -> tuple[Any, Any, _AcpClientHost, Any]:
        """spawn agent 子进程并完成 ACP initialize/authenticate 握手。

        参数:
            project_path: 项目工作目录, 来自 ``create_session`` /
                ``resume_session``, 作为子进程 cwd 及 host 的文件访问根。
        返回:
            ``(connection, manager, host, initialized)`` 四元组: connection 为
            ACP ClientSideConnection(供 new/load/prompt 调用), manager 为子进程
            async context manager(供 close 时退出), host 为 client 宿主,
            initialized 为 initialize 响应(``resume_session`` 用其检查
            capabilities); 任一阶段失败时清理子进程并向上抛出异常。
        """
        host = _AcpClientHost(self.name, project_path, self._spec.auto_approve)
        if self._spec.approval_mode:
            host.approval_mode = self._spec.approval_mode
            host.approval_mode_explicit = True
        environment = self._environment()
        command = shutil.which(self._spec.command, path=environment.get("PATH"))
        if command is None:
            raise FileNotFoundError(
                f"ACP provider {self.name!r} command not found: {self._spec.command}. "
                "Install the CLI separately and make it available on PATH."
            )
        manager = spawn_agent_process(
            host,
            command,
            *self._spec.args,
            env=environment,
            cwd=project_path,
        )
        connection, _process = await manager.__aenter__()
        try:
            initialized = await connection.initialize(
                PROTOCOL_VERSION,
                client_capabilities=ClientCapabilities(
                    fs=FileSystemCapabilities(read_text_file=True, write_text_file=True),
                    terminal=False,
                ),
                client_info=Implementation(name="cleo", title="Cleo", version="0.1.4"),
            )
            if self._spec.auth_method:
                await connection.authenticate(self._spec.auth_method)
        except BaseException:
            await manager.__aexit__(None, None, None)
            raise
        return connection, manager, host, initialized
