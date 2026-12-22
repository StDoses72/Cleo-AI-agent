import json
import os
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Annotated, Any, Literal

from platformdirs import user_data_dir
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, SecretStr, model_validator

PROJECT_ROOT = Path(__file__).resolve().parents[2]


def _app_home(source_root: Path = PROJECT_ROOT) -> Path:
    """确定 Cleo 的应用主目录 (APP_HOME)。

    参数:
        source_root: 用于判断是否为源码检出 (source checkout) 的候选根目录;
            来源: 默认取模块常量 PROJECT_ROOT(本文件上两级),仅测试可注入。

    返回:
        解析后的绝对路径 Path;优先级: 环境变量 CLEO_HOME > 含 pyproject.toml
        的源码根目录 > platformdirs 用户数据目录。消费方: 模块级常量
        APP_HOME(本文件第 24 行),继而被 _config_path 等派生路径使用。
    """
    override = os.environ.get("CLEO_HOME")
    if override:
        candidate = Path(override).expanduser()
        if not candidate.is_absolute():
            candidate = Path.cwd() / candidate
        return candidate.resolve()
    if (source_root / "pyproject.toml").is_file():
        return source_root.resolve()
    return Path(user_data_dir("Cleo", appauthor=False)).resolve()


APP_HOME = _app_home()


def _config_path() -> Path:
    """确定主配置文件 cleo.json 的路径。

    参数: 无;读取环境变量 CLEO_CONFIG_PATH(相对路径基于 APP_HOME 解析)。

    返回:
        cleo.json 的绝对路径 Path;消费方: 模块级常量 CONFIG_PATH(本文件
        第 38 行),并被 load_settings 的默认参数及 SettingsModel.PROFILE_DIR
        使用。
    """
    override = os.environ.get("CLEO_CONFIG_PATH")
    if not override:
        return APP_HOME / "config" / "cleo.json"

    candidate = Path(override).expanduser()
    if not candidate.is_absolute():
        candidate = APP_HOME / candidate
    return candidate.resolve()


CONFIG_PATH = _config_path()


def _harnesses_config_path() -> Path:
    """确定 productivity harness 配置 harnesses.json 的路径。

    参数: 无;读取环境变量 CLEO_HARNESSES_CONFIG_PATH(相对路径基于
    APP_HOME 解析),缺省时与 CONFIG_PATH 同目录。

    返回:
        harnesses.json 的绝对路径 Path;消费方: 模块级常量
        HARNESSES_CONFIG_PATH(本文件第 52 行),被 load_settings 使用。
    """
    override = os.environ.get("CLEO_HARNESSES_CONFIG_PATH")
    if not override:
        return CONFIG_PATH.with_name("harnesses.json")

    candidate = Path(override).expanduser()
    if not candidate.is_absolute():
        candidate = APP_HOME / candidate
    return candidate.resolve()


HARNESSES_CONFIG_PATH = _harnesses_config_path()

def _resolve_path(
    path: Path | str | None,
    default: Path,
    base: Path | None = None,
) -> Path:
    candidate = Path(path) if path is not None else default
    if candidate.is_absolute():
        return candidate.resolve()
    return ((base or APP_HOME) / candidate).resolve()


class AgentProfile(BaseModel):
    """模型连接配置，供任务边界评估和连接检查使用。"""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    provider: str = Field(..., min_length=1)
    model: str = Field(..., min_length=1)
    display_name: str | None = Field(default=None, min_length=1, max_length=80)
    models: list[Annotated[str, Field(min_length=1)]] = Field(default_factory=list)
    api_key: SecretStr = SecretStr("")
    backend: Literal[
        "api", "codex", "antigravity", "gemini", "copilot", "grok", "claude_code"
    ] = "api"
    executable: str | None = None
    base_url: str | None = None
    max_tokens: int = Field(default=100000, gt=0)
    temperature: float = Field(default=0.7, ge=0, le=2)

    @model_validator(mode="after")
    def validate_connection(self) -> "AgentProfile":
        if self.backend == "api" and not self.api_key.get_secret_value().strip():
            raise ValueError("API Key is required for API profiles")
        if self.backend != "api" and (self.api_key.get_secret_value() or self.base_url):
            raise ValueError("Runtime profiles use the official CLI login, not API credentials")
        return self

    @property
    def available_models(self) -> list[str]:
        return list(dict.fromkeys([self.model, *self.models]))


class DirectoryProfile(BaseModel):
    """目录布局 profile(cleo.json 中 profiles.directories.<name>)。

    字段(均来自 cleo.json 的 profiles.directories 配置,相对路径基于
    root_dir 解析):
        root_dir: 项目根目录。
        data_dir / skills_dir / workspace_dir / memory_dir: 各功能子目录;
            经对应 *_path property 暴露给 SettingsModel 的 DATA_DIR 等。
        memory_policy_path: memory 抽取策略文件;经 MEMORY_POLICY_PATH 暴露。
        session_index_path: 会话索引 SQLite;经 SESSION_INDEX_PATH 暴露,
            消费方: cleo/cli/application.py:172 等 SessionStore 构造处。
        session_artifacts_dir: 会话产物目录;经 SESSION_ARTIFACTS_DIR 暴露。
        runtime_state_path: 运行时状态 JSON;经 RUNTIME_STATE_PATH 暴露,
            消费方: cleo/runtime/state.py:96。
    """

    model_config = ConfigDict(extra="forbid")

    root_dir: Path = Path(".")
    data_dir: Path = Path("data")
    skills_dir: Path = Path("skills")
    workspace_dir: Path = Path("workspace")
    memory_dir: Path = Path("memory")
    memory_policy_path: Path = Path("memory/MEMORY_POLICY.md")
    session_index_path: Path = Path("memory/sessions.sqlite3")
    session_artifacts_dir: Path = Path("data/session_artifacts")
    runtime_state_path: Path = Path("data/runtime.json")

    @model_validator(mode="before")
    @classmethod
    def ignore_retired_persona_path(cls, value):
        if isinstance(value, dict):
            value = {key: item for key, item in value.items() if key != "persona_path"}
        return value

    def project_path(self, path: Path) -> Path:
        """把 profile 内的相对路径解析到 root_path 之下。

        参数:
            path: 配置中的相对或绝对路径;来源: 下方各 *_path property 传入
                对应的配置字段值(如 self.data_dir)。

        返回:
            绝对路径 Path(绝对输入原样 resolve);消费方: 本类各 *_path
            property,最终经 SettingsModel 暴露给 CLI、memory、runtime 模块。
        """
        if path.is_absolute():
            return path.resolve()
        return (self.root_path / path).resolve()

    @property
    def root_path(self) -> Path:
        """项目根目录绝对路径。"""
        return _resolve_path(self.root_dir, Path("."))

    @property
    def data_path(self) -> Path:
        """data 目录绝对路径;来源: data_dir 字段;消费方: SettingsModel.DATA_DIR。"""
        return self.project_path(self.data_dir)

    @property
    def skills_path(self) -> Path:
        """skills 目录绝对路径;来源: skills_dir 字段;消费方: SettingsModel.SKILLS_DIR。"""
        return self.project_path(self.skills_dir)

    @property
    def workspace_path(self) -> Path:
        """workspace 目录绝对路径;来源: workspace_dir 字段;消费方: SettingsModel.WORKSPACE_DIR。"""
        return self.project_path(self.workspace_dir)

    @property
    def memory_path(self) -> Path:
        """memory 目录绝对路径;来源: memory_dir 字段;消费方: SettingsModel.MEMORY_DIR。"""
        return self.project_path(self.memory_dir)

    @property
    def memory_policy_file(self) -> Path:
        """memory 策略文件绝对路径。

        来源: memory_policy_path 字段; 消费方: SettingsModel.MEMORY_POLICY_PATH。
        """
        return self.project_path(self.memory_policy_path)

    @property
    def session_index_file(self) -> Path:
        """会话索引 SQLite 绝对路径。

        来源: session_index_path 字段; 消费方: SettingsModel.SESSION_INDEX_PATH。
        """
        return self.project_path(self.session_index_path)

    @property
    def session_artifacts_path(self) -> Path:
        """会话产物目录绝对路径。

        来源: session_artifacts_dir 字段; 消费方: SettingsModel.SESSION_ARTIFACTS_DIR。
        """
        return self.project_path(self.session_artifacts_dir)

    @property
    def runtime_state_file(self) -> Path:
        """运行时状态文件绝对路径。

        来源: runtime_state_path 字段; 消费方: SettingsModel.RUNTIME_STATE_PATH。
        """
        return self.project_path(self.runtime_state_path)


class ToolsProfile(BaseModel):
    """Settings for the standalone Codex MCP."""

    model_config = ConfigDict(extra="forbid")
    codex_model: str | None = Field(default=None, min_length=1)

    @model_validator(mode="before")
    @classmethod
    def ignore_retired_tools(cls, value):
        if isinstance(value, dict):
            return {k: v for k, v in value.items() if k not in {"browser", "tavily_api_key"}}
        return value


class HarnessProviderSettings(BaseModel):
    """harness provider 的公共基座(harnesses.json 中 providers.<name>)。

    字段(均来自 config/harnesses.json 的 providers 配置):
        enabled: 是否启用;消费方: cleo/integrations/harnesses/factory.py:70
            决定是否注册进 AgentAdapter。
        model: 默认模型覆盖;消费方: factory.py 构造 provider 及
            cleo/cli/productivity.py:562 的 --model 缺省值。
        models: provider 未暴露模型枚举接口时，由用户显式声明的可选模型。
    """

    model_config = ConfigDict(extra="forbid")

    enabled: bool = True
    model: str | None = Field(default=None, min_length=1)
    models: list[str] = Field(default_factory=list)


class CodexHarnessOptions(BaseModel):
    """codex_sdk harness 的专有选项(harnesses.json providers.<name>.options)。

    字段(来自 config/harnesses.json):
        approval_mode: 审批模式("deny_all"/"auto_review"/"user");消费方:
            cleo/integrations/harnesses/factory.py:29 传给 CodexProvider。
        sandbox: 沙箱级别("read-only"/"workspace-write"/"full-access");
            消费方: factory.py:30 映射为 Sandbox。
    """

    model_config = ConfigDict(extra="forbid")

    approval_mode: Literal["deny_all", "auto_review", "user"] = "deny_all"
    sandbox: Literal["read-only", "workspace-write", "full-access"] = "workspace-write"


class ClaudeHarnessOptions(BaseModel):
    """claude_sdk harness 的专有选项(harnesses.json providers.<name>.options)。

    字段(来自 config/harnesses.json):
        permission_mode: Claude SDK 权限模式;消费方:
            cleo/integrations/harnesses/factory.py:35 传给 ClaudeProvider。
    """

    model_config = ConfigDict(extra="forbid")

    permission_mode: Literal[
        "default",
        "acceptEdits",
        "plan",
        "bypassPermissions",
        "dontAsk",
        "auto",
    ] = "acceptEdits"


class AcpHarnessOptions(BaseModel):
    """acp harness 的专有选项(harnesses.json providers.<name>.options)。

    字段(来自 config/harnesses.json;消费方均为
    cleo/integrations/harnesses/factory.py:42-49 组装 AcpAgentSpec):
        command: 启动 ACP agent 的可执行命令(必填)。
        args: 命令参数列表。
        env: 追加的环境变量。
        auth_method: 可选的 ACP 认证方法 id。
        auto_approve: 是否自动批准权限请求。
        model_config_id: 可选的 ACP 侧模型配置 id。
    """

    model_config = ConfigDict(extra="forbid")

    command: str = Field(..., min_length=1)
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    auth_method: str | None = None
    auto_approve: bool = False
    approval_mode: Literal["user", "auto_allow", "deny_all"] | None = Field(
        default=None, exclude_if=lambda value: value is None,
    )
    model_config_id: str | None = None


class AntigravityHarnessOptions(BaseModel):
    """antigravity_sdk harness 的专有选项(运行时内置,不写入 harnesses.json,见 ADR 0016)。

    字段:
        auth: "api_key" 读取 GEMINI_API_KEY;"vertex" 使用 Google Cloud ADC。
        project / location: Vertex 的项目与区域;未填时读 GOOGLE_CLOUD_PROJECT / LOCATION。
        approval_mode: 审批模式("user"/"auto_allow"/"deny_all")。
    """

    model_config = ConfigDict(extra="forbid")

    auth: Literal["api_key", "vertex"] = "api_key"
    project: str | None = None
    location: str | None = None
    approval_mode: Literal["user", "auto_allow", "deny_all"] = "user"


class CodexHarnessSettings(HarnessProviderSettings):
    """discriminated union 中 type="codex_sdk" 的 provider 配置。

    字段(来自 config/harnesses.json;消费方: factory.py:24-31):
        type: 判别字段,固定 "codex_sdk"。
        model: 可选的模型覆盖，留空时使用 Codex 自身的设置。
        options: CodexHarnessOptions。
    """

    type: Literal["codex_sdk"] = "codex_sdk"
    options: CodexHarnessOptions = Field(default_factory=CodexHarnessOptions)


class ClaudeHarnessSettings(HarnessProviderSettings):
    """discriminated union 中 type="claude_sdk" 的 provider 配置。

    字段(来自 config/harnesses.json;消费方: factory.py:32-37):
        type: 判别字段,固定 "claude_sdk"。
        options: ClaudeHarnessOptions。
    """

    type: Literal["claude_sdk"] = "claude_sdk"
    options: ClaudeHarnessOptions = Field(default_factory=ClaudeHarnessOptions)


class AcpHarnessSettings(HarnessProviderSettings):
    """discriminated union 中 type="acp" 的 provider 配置。

    字段(来自 config/harnesses.json;消费方: factory.py:38-50):
        type: 判别字段,固定 "acp"。
        options: AcpHarnessOptions(必填,因 command 必填)。
    """

    type: Literal["acp"] = "acp"
    options: AcpHarnessOptions


class AntigravityHarnessSettings(HarnessProviderSettings):
    """discriminated union 中 type="antigravity_sdk" 的 provider 配置。

    旧版 Cleo 不认识这个类型,所以它只作为运行时内置选项存在(ADR 0016)。
    """

    type: Literal["antigravity_sdk"] = "antigravity_sdk"
    options: AntigravityHarnessOptions = Field(default_factory=AntigravityHarnessOptions)


class InteractiveSdkOptions(BaseModel):
    """Only native permission requests are mediated, not general filesystem access."""

    model_config = ConfigDict(extra="forbid")
    approval_mode: Literal["user", "auto_allow", "deny_all"] = "user"


class InteractiveSdkSettings(HarnessProviderSettings):
    type: Literal["copilot_sdk", "opencode_sdk"]
    options: InteractiveSdkOptions = Field(default_factory=InteractiveSdkOptions)


def _acp_for_coding_client(value: Any) -> Any:
    """Read earlier SDK presets without changing saved files, IDs or model choices."""
    if not isinstance(value, dict) or value.get("type") not in ("qwen_sdk", "minimax_sdk"):
        return value
    options = value.get("options", {})
    if value["type"] == "qwen_sdk":
        previous = InteractiveSdkOptions.model_validate(options)
        client = AcpHarnessOptions(command="qwen", args=["--acp"],
                                   approval_mode=previous.approval_mode)
    else:
        if options not in ({}, {"approval_mode": "smart"}):
            raise ValueError("Unsupported MiniMax SDK permission configuration")
        client = AcpHarnessOptions(command="mcode", args=["acp", "--no-ptc"])
    return {**value, "type": "acp", "options": client}


# Types every shipped Cleo version can read from harnesses.json; others stay runtime-only.
PERSISTABLE_PROVIDER_TYPES = frozenset({"codex_sdk", "claude_sdk", "acp"})

ProductivityProviderSettings = Annotated[
    CodexHarnessSettings | ClaudeHarnessSettings | AcpHarnessSettings | AntigravityHarnessSettings
    | InteractiveSdkSettings,
    Field(discriminator="type"),
    BeforeValidator(_acp_for_coding_client),
]


def _default_productivity_providers() -> dict[str, ProductivityProviderSettings]:
    """构造 productivity providers 的默认值(仅启用内置 codex)。

    参数: 无(pydantic default_factory)。

    返回:
        {"codex": CodexHarnessSettings()} 字典;消费方: ProductivitySettings
        .providers 的 default_factory(本文件下方)。
    """
    return {"codex": CodexHarnessSettings()}


class ProductivitySettings(BaseModel):
    """productivity harness 配置根(config/harnesses.json 的整体结构)。

    字段(来自 config/harnesses.json):
        default_provider: 默认 provider 名;消费方: cleo/cli/productivity.py:557
            作为 --provider 缺省值。
        providers: 名称 -> provider 配置(discriminated union);消费方:
            cleo/integrations/harnesses/factory.py:69 遍历注册 enabled 项。
    """

    model_config = ConfigDict(extra="forbid")

    default_provider: str = Field(default="codex", min_length=1)
    providers: dict[str, ProductivityProviderSettings] = Field(
        default_factory=_default_productivity_providers
    )

    @model_validator(mode="after")
    def validate_default_provider(self) -> "ProductivitySettings":
        """校验 default_provider 存在且已启用。

        参数:
            self: 正在校验的实例;来源: pydantic model_validator 在
                SettingsModel.model_validate 时自动调用(load_settings 末尾)。

        返回:
            校验通过的自身;若默认 provider 缺失或被禁用则抛 ValueError,
            由 load_settings 的调用方(模块导入期)暴露为启动错误。
        """
        provider = self.providers.get(self.default_provider)
        if provider is None:
            raise ValueError(f"Default productivity provider not found: {self.default_provider}")
        if not provider.enabled:
            raise ValueError(f"Default productivity provider is disabled: {self.default_provider}")
        return self

    def provider(self, name: str) -> ProductivityProviderSettings:
        """按名称取出 provider 配置,未知名称抛带说明的 KeyError。

        参数:
            name: provider 名;来源: cleo/cli/productivity.py:562 传入
                --provider CLI 参数或 default_provider。

        返回:
            对应的 ProductivityProviderSettings;消费方: productivity.py:562
            取其 model 作为 --model 缺省值。
        """
        try:
            return self.providers[name]
        except KeyError as exc:
            raise KeyError(f"Unknown productivity provider: {name}") from exc


class ActiveProfiles(BaseModel):
    """当前激活的 profile 选择(cleo.json 中 active_profiles)。

    字段(来自 cleo.json 的 active_profiles;消费方:
    SettingsModel.validate_active_profiles 校验存在性,各
    active_*_profile property 据此查 ProfileRegistry):
        agent: 任务评估器的默认模型配置名。
        directory / tools: 其余 profile 名,默认 "default"。
    """

    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="before")
    @classmethod
    def ignore_retired_settings(cls, value):
        if not isinstance(value, dict):
            return value
        retired = {"shell", "dream_agent", "dream_model", "dream_enabled",
                   "background_memory_enabled",
                   "background_memory_interval_minutes", "background_memory_pending_threshold"}
        return {key: item for key, item in value.items() if key not in retired}

    agent: str
    directory: str = "default"
    tools: str = "default"


class ProfileRegistry(BaseModel):
    """全部可用 profile 的注册表(cleo.json 中 profiles)。

    字段(来自 cleo.json 的 profiles;消费方: SettingsModel 的
    active_*_profile property 按 active_profiles 中的名字索引):
        agents: 名称 -> AgentProfile(必填,至少要有 active 的那个)。
        directories / tools: 名称 -> 对应 profile,默认各含一个
            "default" 项。
    """

    model_config = ConfigDict(extra="forbid")

    agents: dict[str, AgentProfile]
    directories: dict[str, DirectoryProfile] = Field(
        default_factory=lambda: {"default": DirectoryProfile()}
    )
    tools: dict[str, ToolsProfile] = Field(default_factory=lambda: {"default": ToolsProfile()})

    @model_validator(mode="before")
    @classmethod
    def ignore_retired_shell(cls, value):
        if isinstance(value, dict):
            return {k: v for k, v in value.items() if k != "shell"}
        return value


class SettingsModel(BaseModel):
    """经验证的全局配置根,由 load_settings 产出并经模块级 settings 单例暴露。

    字段:
        active_profiles: 激活选择;来源: cleo.json。
        profiles: profile 注册表;来源: cleo.json。
        productivity: productivity harness 配置;来源: config/harnesses.json,
            由 load_settings 合并进 cleo.json 数据后统一 validate。

    """

    model_config = ConfigDict(extra="forbid")

    active_profiles: ActiveProfiles
    profiles: ProfileRegistry
    productivity: ProductivitySettings = Field(default_factory=ProductivitySettings)

    @model_validator(mode="after")
    def validate_active_profiles(self) -> "SettingsModel":
        """校验 active_profiles 引用的每个 profile 都存在于注册表。

        参数:
            self: 正在校验的实例;来源: pydantic 在 load_settings 的
                SettingsModel.model_validate 时自动调用。

        返回:
            校验通过的自身;存在缺失时抛 ValueError,在模块导入期使应用
            以明确错误信息启动失败。
        """
        missing: list[str] = []
        if self.active_profiles.agent not in self.profiles.agents:
            missing.append(f"agent:{self.active_profiles.agent}")
        if self.active_profiles.directory not in self.profiles.directories:
            missing.append(f"directory:{self.active_profiles.directory}")
        if self.active_profiles.tools not in self.profiles.tools:
            missing.append(f"tools:{self.active_profiles.tools}")
        if missing:
            raise ValueError(f"Active profile(s) not found: {', '.join(missing)}")
        return self

    @property
    def active_agent_profile(self) -> AgentProfile:
        """任务边界评估器的默认模型配置。"""
        return self.profiles.agents[self.active_profiles.agent]

    @property
    def active_directory_profile(self) -> DirectoryProfile:
        """激活的 DirectoryProfile;消费方: cleo/mcp/codex_server.py:11 等。"""
        return self.profiles.directories[self.active_profiles.directory]

    @property
    def active_tools_profile(self) -> ToolsProfile:
        """激活的 ToolsProfile;消费方: mcp/codex_server.py:10。"""
        return self.profiles.tools[self.active_profiles.tools]

    @property
    def PROFILE_DIR(self) -> Path:
        """主配置文件 cleo.json 的路径(历史命名,实为文件而非目录);来源: 模块常量 CONFIG_PATH。"""
        return CONFIG_PATH

    @property
    def DATA_DIR(self) -> Path:
        """data 目录绝对路径;来源: active directory profile;当前仓库内暂无直接消费方。"""
        return self.active_directory_profile.data_path

    @property
    def SKILLS_DIR(self) -> Path:
        """skills 目录绝对路径;来源: active directory profile;当前仓库内暂无直接消费方。"""
        return self.active_directory_profile.skills_path

    @property
    def WORKSPACE_DIR(self) -> Path:
        """workspace 目录绝对路径;来源: active directory profile;当前仓库内暂无直接消费方。"""
        return self.active_directory_profile.workspace_path

    @property
    def MEMORY_DIR(self) -> Path:
        """memory 目录绝对路径。"""
        return self.active_directory_profile.memory_path

    @property
    def MEMORY_POLICY_PATH(self) -> Path:
        """memory 策略文件绝对路径;来源: active directory profile;当前仓库内暂无直接消费方。"""
        return self.active_directory_profile.memory_policy_file

    @property
    def SESSION_INDEX_PATH(self) -> Path:
        """会话索引 SQLite 路径。"""
        return self.active_directory_profile.session_index_file

    @property
    def SESSION_ARTIFACTS_DIR(self) -> Path:
        """会话产物目录绝对路径;来源: active directory profile;当前仓库内暂无直接消费方。"""
        return self.active_directory_profile.session_artifacts_path

    @property
    def RUNTIME_STATE_PATH(self) -> Path:
        """运行时状态 JSON 路径;来源: active directory profile;消费方: cleo/runtime/state.py:96。"""
        return self.active_directory_profile.runtime_state_file

def _default_config() -> dict[str, Any]:
    """生成首次运行时写入 cleo.json 的默认配置字典。

    参数: 无。

    返回:
        可被 SettingsModel 校验的嵌套 dict;消费方: _create_default_config
        (本文件下方)序列化为 JSON。
    """
    return {
        "active_profiles": {
            "agent": "moonshot_openai_compatible",
            "directory": "default",
            "tools": "default",
        },
        "profiles": {
            "agents": {
                "moonshot_openai_compatible": {
                    "provider": "openai",
                    "model": "kimi-k2.6",
                    "temperature": 0.7,
                    "max_tokens": 100000,
                    "api_key": "YOUR_MOONSHOT_API_KEY",
                    "base_url": "https://api.moonshot.cn/v1",
                }
            },
            "directories": {
                "default": {
                    "root_dir": ".",
                    "data_dir": "data",
                    "skills_dir": "skills",
                    "workspace_dir": "workspace",
                    "memory_dir": "memory",
                    "memory_policy_path": "memory/MEMORY_POLICY.md",
                    "session_index_path": "memory/sessions.sqlite3",
                    "session_artifacts_dir": "data/session_artifacts",
                    "runtime_state_path": "data/runtime.json",
                }
            },
            "tools": {"default": {}},
        },
    }


def _default_harnesses_config() -> dict[str, Any]:
    """生成首次运行时写入 harnesses.json 的默认配置字典。

    参数: 无。

    返回:
        可被 ProductivitySettings 校验的嵌套 dict;消费方:
        _create_default_harnesses_config(本文件下方)序列化为 JSON。
    """
    return {
        "default_provider": "codex",
        "providers": {
            "codex": {
                "type": "codex_sdk",
                "enabled": True,
                "options": {
                    "approval_mode": "deny_all",
                    "sandbox": "workspace-write",
                },
            },
            "opencode": {
                "type": "acp",
                "enabled": False,
                "options": {
                    "command": "opencode",
                    "args": ["acp"],
                    "auto_approve": False,
                },
            },
        },
    }


def _create_default_config(path: Path) -> None:
    """在 path 处写入默认 cleo.json(必要时创建父目录)。

    参数:
        path: 目标文件路径;来源: load_settings 在配置文件不存在时传入
            config_path。

    返回: None;副作用是写文件,随后 load_settings 抛 FileNotFoundError
    提示用户补全 API key。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(_default_config(), f, ensure_ascii=False, indent="\t")


def _create_default_harnesses_config(path: Path) -> None:
    """在 path 处写入默认 harnesses.json(必要时创建父目录)。

    参数:
        path: 目标文件路径;来源: load_settings 在 harnesses 配置不存在时
            传入推导出的 harnesses_path。

    返回: None;副作用是写文件,之后 load_settings 立即读回该文件。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(_default_harnesses_config(), f, ensure_ascii=False, indent="\t")


def load_settings(
    config_path: Path = CONFIG_PATH,
    harnesses_config_path: Path | None = None,
) -> SettingsModel:
    """加载并校验 cleo.json 与 harnesses.json,产出全局 SettingsModel。

    参数:
        config_path: cleo.json 路径;来源: 默认 CONFIG_PATH,测试
            (tests/integrations/test_harness_factory.py:18)可注入临时路径。
        harnesses_config_path: harnesses.json 路径;None 时按 config_path
            推导(默认配置用 HARNESSES_CONFIG_PATH,自定义路径则取同目录
            harnesses.json);来源: 调用方或 None。

    返回:
        校验通过的 SettingsModel;消费方: 模块级单例
        `settings = load_settings()`(本文件末尾),被全仓库
        `from cleo.config.settings import settings` 使用。

    异常:
        FileNotFoundError: cleo.json 不存在时先写默认配置再抛出,提示补全。
        ValueError: cleo.json 中误放 "productivity" 段,或 profile 校验失败。
    """
    if not config_path.exists():
        _create_default_config(config_path)
        raise FileNotFoundError(
            f"Created default config at {config_path}. "
            "Please fill in your API key, model, and related profile settings."
        )

    with open(config_path, encoding="utf-8") as f:
        raw_config = json.load(f)
    if not isinstance(raw_config, dict):
        raise ValueError("cleo.json must contain a JSON object.")

    # Older Cleo configs may still contain the removed local semantic gate.
    raw_config.pop("memory_gate", None)

    if "productivity" in raw_config:
        raise ValueError(
            "Productivity configuration belongs in config/harnesses.json, not cleo.json."
        )

    harnesses_path = harnesses_config_path
    if harnesses_path is None:
        harnesses_path = (
            HARNESSES_CONFIG_PATH
            if config_path.resolve() == CONFIG_PATH
            else config_path.with_name("harnesses.json")
        )
    if not harnesses_path.exists():
        _create_default_harnesses_config(harnesses_path)
    with open(harnesses_path, encoding="utf-8") as f:
        raw_config["productivity"] = json.load(f)

    return SettingsModel.model_validate(raw_config)


_current_settings: SettingsModel | None = None
_settings_lock = threading.Lock()
# A running turn binds the snapshot it started with; hot reloads apply from the next turn.
_run_settings: ContextVar[SettingsModel | None] = ContextVar("cleo_run_settings", default=None)


@contextmanager
def bound_settings(model: SettingsModel) -> Iterator[SettingsModel]:
    """Purpose: Make ``current_settings()`` return ``model`` inside this context only.

    Input: The snapshot a run started with. Output: The same model while the block runs;
    tasks and ``asyncio.to_thread`` calls started inside it inherit the binding.
    """
    token = _run_settings.set(model)
    try:
        yield model
    finally:
        _run_settings.reset(token)


def current_settings() -> SettingsModel:
    """Purpose: Return the process configuration, loading it from disk on first use.

    Input: None. Output: The run-bound snapshot inside a running turn, otherwise the latest
    loaded ``SettingsModel``. Raises like ``load_settings`` when the configuration is missing
    or invalid; entry points call this at startup so that such a failure still happens
    before any work begins.
    """
    bound = _run_settings.get()
    if bound is not None:
        return bound
    global _current_settings
    if _current_settings is None:
        with _settings_lock:
            if _current_settings is None:
                _current_settings = load_settings()
    return _current_settings


def configure_settings(model: SettingsModel | None) -> None:
    """Purpose: Install an explicitly built configuration for the composition root or tests.

    Input: A ``SettingsModel``, or None to load from disk again on next use. Output: None.
    """
    global _current_settings
    with _settings_lock:
        _current_settings = model


class _SettingsProxy:
    """Stand-in for the former import-time singleton.

    ``from cleo.config.settings import settings`` keeps working: every attribute access
    resolves against ``current_settings()``, so importing a module no longer reads or
    creates configuration files.
    """

    __slots__ = ()

    def __getattr__(self, name: str) -> Any:
        return getattr(current_settings(), name)

    def __setattr__(self, name: str, value: Any) -> None:
        setattr(current_settings(), name, value)

    def __repr__(self) -> str:
        return f"<lazy {current_settings()!r}>"


settings: SettingsModel = _SettingsProxy()  # type: ignore[assignment]
