# Cleo 配置与安全边界

[文档中心](README.md) · [English](CONFIGURATION.en.md)

| 你要改什么 | 从哪里改 |
| --- | --- |
| 当前任务的客户端、模型和权限 | 输入框下方的选择器。内置入口见[开发任务客户端](harness/task-clients.md) |
| 默认客户端、启用状态和自定义 ACP 命令 | `config/harnesses.json` |
| Cleo 自己使用的模型连接 | 「设置 → 模型连接」，对应 `config/cleo.json` 的 `profiles.agents` |
| 数据目录、独立 Codex MCP 的默认模型 | `config/cleo.json` 的 `profiles.directories` 和 `profiles.tools` |

## 配置位置

| 运行方式 | 主配置 | Harness 配置 | 数据根目录 |
| --- | --- | --- | --- |
| 源码运行 | `config/cleo.json` | `config/harnesses.json` | 仓库根目录下的 `data/`、`memory/` 等 |
| Windows 桌面版 | `%LOCALAPPDATA%\Cleo\config\cleo.json` | `%LOCALAPPDATA%\Cleo\config\harnesses.json` | `%LOCALAPPDATA%\Cleo` |
| macOS 桌面版 | `~/Library/Application Support/Cleo/config/cleo.json` | 同目录 `harnesses.json` | `~/Library/Application Support/Cleo` |
| Linux 桌面版 | `$XDG_DATA_HOME/Cleo/config/cleo.json` | 同目录 `harnesses.json` | `$XDG_DATA_HOME/Cleo`，默认 `~/.local/share/Cleo` |

`CLEO_HOME` 指定应用数据根目录。源码运行时默认使用仓库根目录，Linux 的 `XDG_DATA_HOME` 默认为 `~/.local/share`。`CLEO_CONFIG_PATH` 指定主配置，`CLEO_HARNESSES_CONFIG_PATH` 指定客户端配置，相对路径从应用根目录解析。只指定主配置时，客户端配置跟随它所在的目录。

Codex 和 Claude 默认使用本机原生目录：有效的 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 优先，否则使用 `~/.codex` / `~/.claude`。登录、连接验证、模型列表、skills、会话创建与恢复、跨来源记忆读取采用同一解析规则。项目 cwd、Git worktree 与 harness home 是三个不同概念，项目文件不会移入 home。

Cleo 与原生客户端共用登录和配置；登录或退出会影响使用相同目录的应用。Cleo 不复制认证文件，也不会在恢复失败时切换到另一个账号目录。设置中的“原生目录”展示当前路径与可用配置条目。

### 旧专用目录迁移

首次使用会检查 `<Cleo 数据根目录>/data/codex` 或 `data/claude`，将可识别的原生 JSONL 会话及可移植的技能、指令、记忆文本补充到原生目录。保留会话 ID、原始记录和路径结构；目标已有内容优先，同 ID 或同名不同内容不覆盖。每个文件经过内容哈希校验并独立发布，一项冲突不阻止其他文件迁移，失败可在后续使用或重启时重试。

迁移报告为旧目录内 `.cleo-native-migration.json`，包含路径、哈希、已验证／冲突／重试／保留状态，不另存正文。字节校验不等于所有原生版本都可恢复：打开会话时仍由原生 SDK 验证恢复能力。原生版本不兼容、损坏或同 ID 冲突的旧文件继续保留以供恢复。

旧目录不会自动删除。认证、设置、SQLite、锁文件、全局索引及未识别文件留在原处，避免覆盖登录、改变账号或导入不兼容状态。原生配置优先生效；旧配置中需要保留的设置由用户核对后在原生客户端配置。迁移不会转化不同厂商的历史，也不会隐藏或归档会话。

## `cleo.json` 结构

从[配置模板](../cleo/config/templates/cleo.example.json)开始。`active_profiles` 里的名称对应 `profiles` 中的条目。下面是一个使用 API 连接的最小示例，省略的目录和工具使用默认值。

```json
{
  "active_profiles": { "agent": "primary" },
  "profiles": {
    "agents": {
      "primary": {
        "provider": "openai",
        "model": "your-model",
        "api_key": "YOUR_API_KEY",
        "base_url": "https://provider.example/v1"
      }
    }
  }
}
```

把示例模型、密钥和地址换成服务商提供的值。使用默认服务地址时可以省略 `base_url`。开发任务直接沿用客户端登录。

| 字段 | 含义 |
| --- | --- |
| `active_profiles.agent` | 默认连接的名称，例如 `primary`。Cleo 可以用它判断用量统计中的任务边界 |
| `backend` | 默认为 `api`，需要非空的 `api_key`。使用[订阅连接](SUBSCRIPTION_CHAT.md)时沿用官方客户端账号，省略 `api_key` 和 `base_url` |
| `model`、`models` | 默认模型和同一连接的其他可选模型 |
| `max_tokens` | 单次回复的生成上限。上下文窗口由模型元数据提供 |
| `temperature` | 采样温度，范围 0 到 2 |

配置文件里的 API Key 为明文。桌面读取接口返回 `hasApiKey`。旧版的记忆整理、Persona 和同步设置保留在原文件中，当前版本按需读取[原生记忆与历史](MEMORY_READING.md)。

### 目录

目录配置中的相对路径基于 `root_dir`：

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `data_dir` | `data` | 运行状态和工具产物 |
| `skills_dir` | `skills` | Cleo 可加载的本地 skills |
| `workspace_dir` | `workspace` | 可选工作区输入/输出 |
| `memory_dir` | `memory` | 任务信息和本地状态 |
| `session_index_path` | `memory/sessions.sqlite3` | 会话索引 |
| `session_artifacts_dir` | `data/session_artifacts` | 大型工具产物 |
| `runtime_state_path` | `data/runtime.json` | 当前界面导航状态 |

旧版 `PERSONA.md` 和 `persona.sqlite3` 保留在原处。当前版本忽略 `persona_path`，从客户端的原生目录按需查询记忆。

备份时分别保留项目文件、Cleo 数据和客户端的原生目录。

### 工具

独立的 `cleo-codex-mcp` 默认沿用 Codex 的模型设置。需要指定模型时，填写 `profiles.tools.default.codex_model`。

旧 Chat 配置中的 `shell`、工具配置中的 `browser` 和 `tavily_api_key` 可以保留。当前版本会忽略这些字段。

## `harnesses.json` 结构

[客户端模板](../cleo/config/templates/harnesses.example.json)使用 Codex 作为默认入口，不预选模型。可以在输入框下方选择模型，也可以直接发送，让 Codex 使用自己的模型设置。要为开发任务指定默认模型，填写 `providers.codex.model`。

下面的示例增加一个 ACP 客户端。把 `my-agent` 和参数替换成已安装客户端的启动命令。已有配置时只合并需要的条目。

```json
{
  "default_provider": "codex",
  "providers": {
    "codex": {
      "type": "codex_sdk",
      "enabled": true,
      "options": { "approval_mode": "user", "sandbox": "workspace-write" }
    },
    "local-agent": {
      "type": "acp",
      "enabled": true,
      "options": {
        "command": "my-agent",
        "args": ["acp"],
        "auto_approve": false
      }
    }
  }
}
```

`default_provider` 必须指向 `providers` 中已启用的 ID。Cleo 按这个 ID 关联会话。已保存的同名条目优先，包括显式关闭的条目。模板里的 `opencode` 默认为关闭。

| `type` | 常用设置 |
| --- | --- |
| `codex_sdk` | `model`、`options.approval_mode`、`options.sandbox` |
| `claude_sdk` | `model`、`options.permission_mode` |
| `acp` | `options.command`、`args`、`env`、`auth_method`、`model_config_id`、`auto_approve` |

Qwen Code 和 MiniMax Code 使用 `acp`。Cleo 读取旧配置时会将 `qwen_sdk` 和 `minimax_sdk` 映射到对应的 ACP 客户端。

`antigravity_sdk`、`opencode_sdk`、`copilot_sdk` 使用运行时预设。直接从[客户端列表](harness/task-clients.md)选择即可。为保持旧版兼容，Cleo 只自动写入上表三种配置类型。

### 权限

Codex 的 `approval_mode` 支持 `deny_all`、`auto_review` 和 `user`：

- `user`：把 app-server 的命令、文件修改和额外权限请求交给你决定，Cleo Desktop 在输入区上方显示审批面板。
- `auto_review`：由 Codex 自己审查需要批准的操作。
- `deny_all`：拒绝需要批准的请求。

Cleo Desktop 的会话权限控件把它们组合成三档：「请求批准」（`user` + `workspace-write`）、「帮我审批」（`auto_review` + `workspace-write`）和「完全访问」（`deny_all` + `full-access`）。

`sandbox` 规定允许操作的范围，`approval_mode` 决定收到审批请求后的处理。`deny_all` 只拒绝需要审批的请求，沙箱本身允许的操作仍能执行。ACP 的 `auto_approve` 默认为 `false`，客户端发出权限请求时再处理。

## 项目和数据

Cleo 用 `space + project + session_id` 定位任务。新任务使用 `productivity`，旧 Chat 空间 `non_productivity` 用于迁移。项目负责分组，`cwd` 是客户端实际操作的目录。切换 Git 工作树后可用 `/cwd` 核对。

- 配置错误时先核对 JSON 语法、`active_profiles` 的引用、`default_provider` 和 `enabled`。开发客户端配置单独放在 `harnesses.json`。
- 备份、迁移或排查历史缺失时，查看[原生记忆与历史](MEMORY_READING.md)。配置、客户端环境变量和工具产物可能含有凭据，分享问题时只贴脱敏片段。
- [架构说明](ARCHITECTURE.md)列出了配置快照、客户端注册和消息恢复的实现。
