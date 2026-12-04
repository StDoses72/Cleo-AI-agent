# Cleo 配置与安全边界

[English](CONFIGURATION.en.md)

Cleo 使用两个经过 Pydantic 校验的 JSON 文件：`cleo.json` 管理通用 agent、目录和工具，`harnesses.json` 管理 Productivity provider。配置应被视为本机私有数据。

## 配置位置

| 运行方式 | 主配置 | Harness 配置 | 数据根目录 |
| --- | --- | --- | --- |
| 源码运行 | `config/cleo.json` | `config/harnesses.json` | 仓库根目录下的 `data/`、`memory/` 等 |
| Windows 桌面版 | `%LOCALAPPDATA%\Cleo\config\cleo.json` | `%LOCALAPPDATA%\Cleo\config\harnesses.json` | `%LOCALAPPDATA%\Cleo` |
| macOS 桌面版 | `~/Library/Application Support/Cleo/config/cleo.json` | 同目录 `harnesses.json` | `~/Library/Application Support/Cleo` |
| Linux 桌面版 | `~/.local/share/Cleo/config/cleo.json` | 同目录 `harnesses.json` | `$XDG_DATA_HOME/Cleo`，默认 `~/.local/share/Cleo` |

可用 `CLEO_CONFIG_PATH` 与 `CLEO_HARNESSES_CONFIG_PATH` 指定配置文件。打包应用由 Electron 显式设置 `CLEO_HOME`；源码 checkout 会以仓库为相对路径根。

Codex 和 Claude 默认使用本机原生目录：有效的 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 优先，否则使用 `~/.codex` / `~/.claude`。登录、连接验证、模型列表、skills、会话创建与恢复、跨来源记忆读取采用同一解析规则。项目 cwd、Git worktree 与 harness home 是三个不同概念，项目文件不会移入 home。

Cleo 与原生客户端共用登录和配置；登录或退出会影响使用相同目录的应用。Cleo 不复制认证文件，也不会在恢复失败时切换到另一个账号目录。设置中的“原生目录”展示当前路径与可用配置条目。

### 旧专用目录迁移

首次使用会检查 `<Cleo 数据根目录>/data/codex` 或 `data/claude`，将可识别的原生 JSONL 会话及可移植的技能、指令、记忆文本补充到原生目录。保留会话 ID、原始记录和路径结构；目标已有内容优先，同 ID 或同名不同内容不覆盖。每个文件经过内容哈希校验并独立发布，一项冲突不阻止其他文件迁移，失败可在后续使用或重启时重试。

迁移报告为旧目录内 `.cleo-native-migration.json`，包含路径、哈希、已验证／冲突／重试／保留状态，不另存正文。字节校验不等于所有原生版本都可恢复：打开会话时仍由原生 SDK 验证恢复能力。原生版本不兼容、损坏或同 ID 冲突的旧文件继续保留以供恢复。

旧目录不会自动删除。认证、设置、SQLite、锁文件、全局索引及未识别文件留在原处，避免覆盖登录、改变账号或导入不兼容状态。原生配置优先生效；旧配置中需要保留的设置由用户核对后在原生客户端配置。迁移不会转化不同厂商的历史，也不会隐藏或归档会话。

## `cleo.json` 结构

配置由激活选择和 profile registry 组成：

```json
{
  "active_profiles": {
    "agent": "primary",
    "dream_agent": "economy",
    "directory": "default",
    "shell": "default",
    "tools": "default"
  },
  "profiles": {
    "agents": {},
    "directories": {},
    "shell": {},
    "tools": {}
  }
}
```

`active_profiles` 只保存当前选择的名称；具体定义保存在 `profiles`。引用不存在的 profile、出现未知字段或字段类型不正确时，Cleo 会在启动阶段失败并给出校验错误。

### Agent profile

```json
{
  "provider": "openai",
  "model": "your-model",
  "temperature": 0.7,
  "max_tokens": 100000,
  "api_key": "YOUR_API_KEY",
  "base_url": "https://provider.example/v1"
}
```

- `agent` 用于前台 Cleo。
- `dream_agent` 用于后台记忆整理；省略或设为 `null` 时跟随来源 Chat 会话的模型。
- `api_key` 在内存中使用 secret 类型，但配置文件本身仍是明文，必须保护文件权限。
- `max_tokens` 是传给模型的生成上限，应填写 provider 实际支持的值；上下文窗口取自模型元数据，不由它决定。

Chat 也支持通过官方 CLI 登录的订阅连接，DreamAgent 可跟随会话或指定已配置的模型。
连接配置、登录步骤和各家限制见 [订阅登录与 DreamAgent](SUBSCRIPTION_CHAT.md)。

### Directory profile

Directory profile 定义产品数据布局。相对路径基于 `root_dir`：

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `data_dir` | `data` | runtime state、工具审计和 session artifacts |
| `skills_dir` | `skills` | Cleo 可加载的本地 skills |
| `workspace_dir` | `workspace` | 可选工作区输入/输出 |
| `memory_dir` | `memory` | session event log、memory DB 与投影 |
| `memory_policy_path` | `memory/MEMORY_POLICY.md` | 开发者维护的记忆提取策略 |
| `session_index_path` | `memory/sessions.sqlite3` | 全局 session metadata registry |
| `session_artifacts_dir` | `data/session_artifacts` | 大型 browser/tool 产物 |
| `runtime_state_path` | `data/runtime.json` | 当前界面导航状态 |

旧 `persona_path` 配置兼容忽略；`PERSONA.md`、`persona.sqlite3` 原样保留，不读取、不生成、不注入，也不自动转换成项目偏好。

把数据目录迁移到新位置时，应整体迁移相关文件并保持 scope 结构，不要只复制 Markdown 记忆投影。

### Shell profile

推荐的安全基线：

```json
{
  "sandbox_root": ".",
  "audit_log_path": "data/shell_audit.log",
  "require_allowlist": true,
  "enforce_sandbox": true,
  "require_approval": false,
  "timeout_seconds": 30,
  "max_output_chars": 12000,
  "allowed_commands": ["python", "git"],
  "include_platform_defaults": true,
  "denied_patterns": []
}
```

- `require_allowlist` 限制可执行命令的第一个 token。
- `enforce_sandbox` 限制工作目录与路径参数不得逃逸 `sandbox_root`。
- `require_approval` 启用执行前审批；无交互审批通道的场景不应打开后假设命令仍可自动运行。
- `timeout_seconds` 与 `max_output_chars` 控制资源占用，但不是 OS 级安全沙箱。
- `denied_patterns` 是额外的字符串拒绝规则，不能替代 allowlist、路径校验或 provider sandbox。

### Tools profile

`tavily_api_key` 启用 Tavily 搜索；`codex_model` 只控制 Cleo 内部的 Codex tool/MCP 默认模型，不控制所有 Productivity provider。

Browser 子配置的重要边界：

- `enabled` 控制工具是否注册。
- `command` 指向 `agent-browser` 可执行文件。
- `allow_private_network` 默认为 `false`，拒绝 localhost、私网、链路本地和 metadata 地址。
- `allowed_domains` 非空时进一步限制可访问域名。
- `timeout_seconds`、`operation_timeout_ms`、`idle_timeout_seconds` 和 `max_output_chars` 控制进程与输出生命周期。

每个 Cleo thread 使用独立 browser session。截图和被截断的完整结果写入 `session_artifacts_dir/browser/`，其中可能包含敏感页面内容。

## `harnesses.json` 结构

```json
{
  "default_provider": "codex",
  "providers": {
    "codex": {
      "type": "codex_sdk",
      "enabled": true,
      "model": "gpt-5.5",
      "options": {
        "approval_mode": "deny_all",
        "sandbox": "workspace-write"
      }
    }
  }
}
```

`providers` 的 key 是 Cleo session 中记录的 provider 名称，`type` 决定实现：

| `type` | 关键配置 | 说明 |
| --- | --- | --- |
| `codex_sdk` | `model`、`approval_mode`、`sandbox` | 支持丰富的原生 thread、model、usage 与控制面 |
| `claude_sdk` | `model`、`permission_mode` | 通过 Claude Agent SDK 运行；能力按 SDK 暴露 |
| `acp` | `command`、`args`、`env`、`auto_approve` | 启动任意兼容 Agent Client Protocol 的本地进程 |
| `antigravity_sdk` | 无需写入文件 | 通过 Antigravity SDK 调用 Gemini；只作为运行时内置选项存在，不写入 `harnesses.json`（[ADR 0016](adr/0016-antigravity-sdk-and-cli-harnesses.md)） |

Codex 的 `approval_mode` 支持 `deny_all`、`auto_review` 和 `user`：

- `user`：把 app-server 的命令、文件修改和额外权限请求交给你决定，Cleo Desktop 在输入区上方显示审批面板。
- `auto_review`：由 Codex 自己审查需要批准的操作。
- `deny_all`：拒绝需要批准的请求。

Cleo Desktop 的会话权限控件把它们组合成三档：「请求批准」（`user` + `workspace-write`）、「帮我审批」（`auto_review` + `workspace-write`）和「完全访问」（`deny_all` + `full-access`）。

`harnesses.json` 中只有 `enabled: true` 的 provider 会注册。`default_provider` 必须存在且启用，否则配置校验失败。

除了文件里的 provider，开发任务还可以使用这些内置 harness，无需配置；文件里同名的条目（包括显式停用的）优先：

| 名称 | 运行方式 |
| --- | --- |
| `claude` | Claude Agent SDK |
| `gemini` | ACP：`gemini --acp` |
| `copilot` | ACP：`copilot --acp --stdio` |
| `grok` | ACP：`grok agent stdio` |
| `opencode` | ACP：`opencode acp` |
| `antigravity` | ACP：`agy acp`，使用 Google AI Pro / Ultra 订阅 |
| `antigravity-sdk` | Antigravity SDK，使用 Gemini API Key 或 Google Cloud |

对应的 CLI 需要自行安装并登录；检查未通过的 harness 在选择器里标为未连接。

ACP 的 `env` 可能包含 secret；不要把含真实 token 的 `harnesses.json` 提交到版本库。`auto_approve` 会扩大外部 agent 的权限，只有在可信工作区和明确 sandbox 下使用。

## Space、project 与 cwd

这三个概念不能互换：

- `space`：`non_productivity` 或 `productivity`，是最高级数据隔离边界。
- `project`：Cleo memory scope。通用聊天中是逻辑名称；Productivity 中通常由工作目录名称派生。
- `cwd`：外部 coding harness 实际读写的文件目录。

切换聊天的 project 不会改变开发任务的代码目录，改变 `cwd` 也不会让通用聊天跨 project 读取记忆。

## 本地文件的权威级别

| 文件 | 权威级别 | 是否可重建 |
| --- | --- | --- |
| `events.jsonl` | session 原始事实源 | 否，应优先备份 |
| `manifest.json` | 当前 metadata/status 投影 | 可从事件和上下文部分重建 |
| `compact.json` | 脱敏压缩投影 | 是 |
| `sessions.sqlite3` | 全局 session registry | 是 |
| space `memory.sqlite3` | 长期记忆、evidence、chunks | 部分内容来自 consolidation，不应随意删除 |
| 项目 `MEMORY.md` | 当前用户偏好，独立 Git 记录历史 | 不应作为数据库缓存删除 |
| `runtime.json` | 当前导航状态 | 是，不含对话正文 |

## 部署前安全清单

- 使用专用 API Key，并在 provider 侧设置最小权限和费用上限。
- 保持 `config/`、`data/`、`memory/` 和 session artifacts 私有。
- 对 shell 同时启用 allowlist 与 sandbox，避免仅依赖字符串 denylist。
- 为 coding harness 选择最小可用 sandbox/approval，不默认使用 full access 或 auto approve。
- 浏览器默认保持 `allow_private_network: false`，需要内网测试时再临时开放并限制域名。
- 在备份或迁移前正常关闭 Cleo，避免复制正在写入的 SQLite/event 文件。
- 把重要自动记忆回查到 evidence 与 `events.jsonl`，不要把生成投影当作未经验证的事实。

架构层面的数据流与不变量见[架构说明](ARCHITECTURE.md)。
