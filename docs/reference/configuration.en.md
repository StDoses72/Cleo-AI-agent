# Configuration

[Documentation](../README.en.md) · [简体中文](configuration.md)

Everyday settings are all in the interface. Use the configuration files to add custom clients, change directories, or deploy in bulk.

| File | Contents |
| --- | --- |
| `config/harnesses.json` | Default client, enabled state, custom ACP clients, default permissions |
| `config/cleo.json` | [Model connections](model-connections.en.md), data directories, default model for the standalone MCP command |

After you save, a running turn keeps its configuration and new turns use the new one. Restart after changing data directories.

## Location

| Run from | Data root |
| --- | --- |
| macOS | `~/Library/Application Support/Cleo` |
| Windows | `%LOCALAPPDATA%\Cleo` |
| Linux | `$XDG_DATA_HOME/Cleo`, default `~/.local/share/Cleo` |
| Source | The repository root |

Configuration files are in `config/` under the data root.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `CLEO_HOME` | Data root |
| `CLEO_CONFIG_PATH` | Path of `cleo.json`. `harnesses.json` defaults to the same directory |
| `CLEO_HARNESSES_CONFIG_PATH` | Path of `harnesses.json` |
| `CLEO_PYTHON` | Python interpreter for source runs |
| `CODEX_HOME`, `CLAUDE_CONFIG_DIR` | Native directories of Codex and Claude Code, default `~/.codex` and `~/.claude` |
| `CLEO_OPENCODE_SDK`, `OPENCODE_CONFIG` | SDK directory and OpenCode configuration for [GLM](../guide/clients.en.md#set-up-glm) |
| `COPILOT_CLI_PATH` | CLI used by the [Copilot SDK](../guide/clients.en.md#set-up-the-copilot-sdk) |
| `GEMINI_API_KEY` | API key for the Antigravity SDK |
| `ARTIFICIAL_ANALYSIS_API_KEY` | API key for [swarm benchmark data](../guide/swarm-models.en.md) |

Relative paths are resolved from the data root.

## `harnesses.json`

This example makes Codex the default client and adds an ACP client. The full template is [harnesses.example.json](../../cleo/config/templates/harnesses.example.json).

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

`default_provider` names an enabled entry. [Built-in clients](../guide/clients.en.md#built-in-clients) are available automatically; an entry of the same name overrides the command and arguments, and `"enabled": false` hides it.

| `type` | Settings |
| --- | --- |
| `codex_sdk` | `model`, `options.approval_mode`, `options.sandbox` |
| `claude_sdk` | `model`, `options.permission_mode` |
| `acp` | `options.command`, `args`, `env`, `auth_method`, `model_config_id`, `auto_approve` |

See [Permissions](permissions.en.md) for permission values.

## `cleo.json`

`active_profiles` selects entries in `profiles`. The full template is [cleo.example.json](../../cleo/config/templates/cleo.example.json).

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

### Model connections: `profiles.agents`

| Field | Description |
| --- | --- |
| `backend` | Default `api`. Settings writes it for account connections |
| `provider` | API type, such as `openai` |
| `model`, `models` | Default model and other available models |
| `api_key`, `base_url` | Key and service address. Omit `base_url` for the default address |
| `max_tokens` | Maximum tokens generated per reply |
| `temperature` | Sampling temperature, 0 to 2 |

API keys are stored in this file as plain text. Remove them before sharing the configuration.

### Directories: `profiles.directories`

Relative paths are based on `root_dir`.

| Field | Default | Purpose |
| --- | --- | --- |
| `data_dir` | `data` | Run state, workflows, and tool output |
| `memory_dir` | `memory` | Task records |
| `skills_dir` | `skills` | Skills included with Cleo |
| `workspace_dir` | `workspace` | Workspace files |
| `session_index_path` | `memory/sessions.sqlite3` | Task index |
| `session_artifacts_dir` | `data/session_artifacts` | Large tool output |
| `runtime_state_path` | `data/runtime.json` | Interface state |

### Tools: `profiles.tools`

`codex_model` sets the model for [`cleo-codex-mcp`](mcp.en.md#standalone-commands). By default it follows Codex's own setting.

## Upgrade from earlier versions

Old configuration works as it is. `qwen_sdk` and `minimax_sdk` entries map to the matching ACP clients, and fields of retired features are ignored and kept in the file.

Sessions, skills, instructions, and memory that earlier versions kept in `data/codex` and `data/claude` are added to the client's native directory on first use. Existing native files take precedence, the originals stay in the old directory, and the result is recorded there in `.cleo-native-migration.json`.
