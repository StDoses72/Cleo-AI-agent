# 配置

[文档首页](../README.md) · [English](configuration.en.md)

日常设置都可以在界面里完成。配置文件适合添加自定义客户端、调整目录和批量部署。

| 文件 | 内容 |
| --- | --- |
| `config/harnesses.json` | 默认客户端、启用状态、自定义 ACP 客户端、默认权限 |
| `config/cleo.json` | [模型连接](model-connections.md)、数据目录、独立 MCP 命令的默认模型 |

保存后，运行中的回合继续使用原来的配置，新回合采用新配置。更改数据目录后需要重启。

## 位置

| 运行方式 | 数据根目录 |
| --- | --- |
| macOS | `~/Library/Application Support/Cleo` |
| Windows | `%LOCALAPPDATA%\Cleo` |
| Linux | `$XDG_DATA_HOME/Cleo`，默认 `~/.local/share/Cleo` |
| 源码 | 仓库根目录 |

配置文件在数据根目录的 `config/` 下。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `CLEO_HOME` | 数据根目录 |
| `CLEO_CONFIG_PATH` | `cleo.json` 的路径。`harnesses.json` 默认在同一目录 |
| `CLEO_HARNESSES_CONFIG_PATH` | `harnesses.json` 的路径 |
| `CLEO_PYTHON` | 源码运行时使用的 Python 解释器 |
| `CODEX_HOME`、`CLAUDE_CONFIG_DIR` | Codex 和 Claude Code 的原生目录，默认 `~/.codex` 和 `~/.claude` |
| `CLEO_OPENCODE_SDK`、`OPENCODE_CONFIG` | [GLM](../guide/clients.md#配置-glm) 使用的 SDK 目录和 OpenCode 配置 |
| `COPILOT_CLI_PATH` | [Copilot SDK](../guide/clients.md#配置-copilot-sdk) 使用的 CLI |
| `GEMINI_API_KEY` | Antigravity SDK 的 API 密钥 |
| `ARTIFICIAL_ANALYSIS_API_KEY` | [蜂群评测数据](../guide/swarm-models.md)的 API 密钥 |

相对路径从数据根目录解析。

## `harnesses.json`

下面的例子以 Codex 为默认客户端，并添加一个 ACP 客户端。完整模板见 [harnesses.example.json](../../cleo/config/templates/harnesses.example.json)。

```json
{
  "default_provider": "codex",
  "providers": {
    "codex": {
      "type": "codex_sdk",
      "enabled": true,
      "options": { "approval_mode": "user", "sandbox": "workspace-write" }
    },
    "my-agent": {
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

`default_provider` 指向一个已启用的条目。[内置客户端](../guide/clients.md#内置客户端)自动可用；写入同名条目可以覆盖命令和参数，`"enabled": false` 可以隐藏它。

| `type` | 可用设置 |
| --- | --- |
| `codex_sdk` | `model`、`options.approval_mode`、`options.sandbox` |
| `claude_sdk` | `model`、`options.permission_mode` |
| `acp` | `options.command`、`args`、`env`、`auth_method`、`model_config_id`、`auto_approve` |

权限取值见[权限](permissions.md)。

## `cleo.json`

`active_profiles` 选择 `profiles` 中的条目。完整模板见 [cleo.example.json](../../cleo/config/templates/cleo.example.json)。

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

### 模型连接：`profiles.agents`

| 字段 | 说明 |
| --- | --- |
| `backend` | 默认 `api`。账号登录的连接由设置页写入 |
| `provider` | API 类型，例如 `openai` |
| `model`、`models` | 默认模型和其他可选模型 |
| `api_key`、`base_url` | 密钥和服务地址。使用默认地址时省略 `base_url` |
| `max_tokens` | 单次回复的生成上限 |
| `temperature` | 采样温度，0 到 2 |

API 密钥以明文保存在这个文件里，分享配置前请先移除。

### 目录：`profiles.directories`

相对路径基于 `root_dir`。

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `data_dir` | `data` | 运行状态、工作流和工具产物 |
| `memory_dir` | `memory` | 任务记录 |
| `skills_dir` | `skills` | Cleo 自带的 skills |
| `workspace_dir` | `workspace` | 工作区文件 |
| `session_index_path` | `memory/sessions.sqlite3` | 任务索引 |
| `session_artifacts_dir` | `data/session_artifacts` | 大型工具产物 |
| `runtime_state_path` | `data/runtime.json` | 界面状态 |

### 工具：`profiles.tools`

`codex_model` 指定 [`cleo-codex-mcp`](mcp.md#独立命令) 使用的模型，默认沿用 Codex 的设置。

## 从旧版升级

旧配置可以直接使用。`qwen_sdk` 和 `minimax_sdk` 条目会映射到对应的 ACP 客户端，已停用功能的字段会被忽略并保留在文件里。

旧版 Cleo 在 `data/codex` 和 `data/claude` 中保存的会话、skills、指令和记忆，会在首次使用时补充到客户端的原生目录。已有的原生文件优先，原件留在旧目录，结果记录在旧目录的 `.cleo-native-migration.json` 中。
