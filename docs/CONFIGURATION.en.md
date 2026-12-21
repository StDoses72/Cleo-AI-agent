# Cleo configuration

[中文](CONFIGURATION.md) | [Documentation](README.en.md)

| You want to change | Where to look |
| --- | --- |
| Client, model and permissions for this task | Composer controls and the [client guide](harness/task-clients.en.md) |
| Default client, enabled entries or custom ACP commands | `config/harnesses.json` |
| Model connections for Cleo's own calls | **Settings → Model connections**, backed by `profiles.agents` in `config/cleo.json` |
| Data directories and the standalone Codex MCP model | `profiles.directories` and `profiles.tools` in `config/cleo.json` |

## Configuration locations

| Mode | Configuration directory | Data root |
| --- | --- | --- |
| Source checkout | `config/` | Checkout-relative data and memory directories |
| Windows desktop | `%LOCALAPPDATA%\Cleo\config` | `%LOCALAPPDATA%\Cleo` |
| macOS desktop | `~/Library/Application Support/Cleo/config` | `~/Library/Application Support/Cleo` |
| Linux desktop | `$XDG_DATA_HOME/Cleo/config` | `$XDG_DATA_HOME/Cleo`, default `~/.local/share/Cleo` |

`CLEO_HOME` selects the application root. A source checkout defaults to the repository root. `CLEO_CONFIG_PATH` and `CLEO_HARNESSES_CONFIG_PATH` override the two files. Relative overrides resolve from the application root. If you only set the main file, Cleo looks beside it for `harnesses.json`.

## Native harness homes

Codex and Claude use the effective `CODEX_HOME` and `CLAUDE_CONFIG_DIR`, falling back to `~/.codex` and `~/.claude`. Login, validation, model discovery, skills, session creation/resume and memory reading share this resolver. Project cwd and Git worktrees remain separate from harness state. Login changes affect other clients using the same native home.

On first use, portable transcripts and user-authored skill/instruction/memory text from retired `<Cleo data root>/data/<harness>` homes are published without overwriting native files or same-ID sessions. IDs and transcript metadata are retained and byte-verified. Each file is retryable independently; restart safely recovers partial publication. The retired home contains `.cleo-native-migration.json` with hashes, paths and statuses. Native resume is verified by the SDK on open, not inferred from a copy.

Originals remain available for recovery. Credentials, settings, native SQLite files, locks, global indexes and unknown formats are retained in the retired home. Review needed legacy settings in the native client; migration never switches accounts or translates/hides/archives vendor history.

## Model profiles

Start from the [configuration template](../cleo/config/templates/cleo.example.json). Names in `active_profiles` select entries in `profiles`. This minimal API example uses the default directories and tools.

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

Replace the sample model, key and endpoint with values for your provider. Omit `base_url` for the default endpoint. Development tasks use client sign-in.

| Field | Meaning |
| --- | --- |
| `active_profiles.agent` | Default connection ID. Cleo can use this to identify task boundaries for usage reports |
| `backend` | Defaults to `api`, which requires a nonempty `api_key`. [Subscription connections](SUBSCRIPTION_CHAT.en.md) use the official client's login and omit `api_key` and `base_url` |
| `model` and `models` | Default model and additional models on the same connection |
| `max_tokens` | Generation limit per reply. Model metadata supplies the context window |
| `temperature` | Sampling temperature from 0 to 2 |

API keys are plaintext in local configuration. The desktop read API returns `hasApiKey`. See [native memory and history](MEMORY_READING.en.md) for retired settings and backups.

## Directories and memory

Directory profiles resolve paths relative to `root_dir`:

| Field | Default | Purpose |
| --- | --- | --- |
| `data_dir` | `data` | Runtime state and tool artifacts |
| `skills_dir` | `skills` | Cleo skills |
| `workspace_dir` | `workspace` | Workspace files |
| `memory_dir` | `memory` | Task metadata and local state |
| `session_index_path` | `memory/sessions.sqlite3` | Session registry |
| `session_artifacts_dir` | `data/session_artifacts` | Large tool artifacts |
| `runtime_state_path` | `data/runtime.json` | Navigation state |

Cleo reads Codex and Claude Code memory and history on demand. Earlier `PERSONA.md` and `persona.sqlite3` files stay in place. Cleo ignores the retired `persona_path` setting.

Back up project files, Cleo data and the clients’ native directories separately.

## Tools

The tools profile sets `codex_model` for `cleo-codex-mcp`. Select the coding model below the task composer.

Existing configurations can keep the old Chat `shell` profile and the `browser` and `tavily_api_key` tool settings. Cleo ignores these fields.

## Development harnesses

The [harness template](../cleo/config/templates/harnesses.example.json) selects Codex by default. This example adds an ACP client. Replace `my-agent` and its arguments with the installed client's command. Merge only the entries you need into existing files.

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

`default_provider` must name an enabled ID in `providers`. Cleo uses this ID to associate sessions. A saved entry overrides the built-in entry of the same name, even if disabled. The template disables `opencode`.

| Type | Common settings |
| --- | --- |
| `codex_sdk` | `model`, `options.approval_mode`, `options.sandbox` |
| `claude_sdk` | `model`, `options.permission_mode` |
| `acp` | `options.command`, `args`, `env`, `auth_method`, `model_config_id`, `auto_approve` |

Qwen Code and MiniMax Code use `acp`. Cleo maps legacy `qwen_sdk` and `minimax_sdk` entries to their ACP clients when loading the configuration.

`antigravity_sdk`, `opencode_sdk` and `copilot_sdk` are runtime presets. Choose them in the [client list](harness/task-clients.en.md). Cleo only writes the three types in the table automatically for compatibility with earlier versions.

### Permissions

Codex supports three approval modes:

- `user`: commands, file changes, and extra permission requests are yours to decide, in the approval panel above the composer.
- `auto_review`: Codex reviews the operations that need approval itself.
- `deny_all`: requests that need approval are declined.

The permission control in Cleo Desktop combines them into three presets: Request approval (`user` + `workspace-write`), Review for me (`auto_review` + `workspace-write`), and Full access (`deny_all` + `full-access`).

`sandbox` controls the scope of operations. `approval_mode` handles requests for approval. With `deny_all`, operations already allowed by the sandbox can still proceed. ACP defaults to `auto_approve: false`.

## Projects and data

Cleo groups tasks by `space + project + session_id`. Development uses `productivity`. The retired `non_productivity` space is used during Chat migration. A project groups tasks, while `cwd` is the working directory. Check it with `/cwd` after moving to a different Git worktree.

- For a startup error, check JSON syntax, active profile names, `default_provider` and `enabled`. Keep development client configuration in `harnesses.json`.
- See [native memory and history](MEMORY_READING.en.md) for backup and recovery. Redact credentials from configuration, environment variables and tool outputs before sharing.
- See [architecture](ARCHITECTURE.en.md) for configuration snapshots, client registration and message recovery.
