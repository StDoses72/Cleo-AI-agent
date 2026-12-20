# Cleo configuration

[中文](CONFIGURATION.md) | [Documentation](README.en.md)

`cleo.json` configures model connections, directories, and tools. `harnesses.json` configures the harnesses for development tasks. Both files are validated on startup and contain private local configuration.

## Configuration locations

| Mode | Configuration directory | Data root |
| --- | --- | --- |
| Source checkout | `config/` | Checkout-relative data and memory directories |
| Windows desktop | `%LOCALAPPDATA%\Cleo\config` | `%LOCALAPPDATA%\Cleo` |
| macOS desktop | `~/Library/Application Support/Cleo/config` | `~/Library/Application Support/Cleo` |
| Linux desktop | `$XDG_DATA_HOME/Cleo/config` | `$XDG_DATA_HOME/Cleo`, default `~/.local/share/Cleo` |

Use `CLEO_CONFIG_PATH` and `CLEO_HARNESSES_CONFIG_PATH` to select configuration files. Packaged applications set `CLEO_HOME`; source checkouts resolve relative paths from the repository.

## Native harness homes

Codex and Claude use the effective `CODEX_HOME` and `CLAUDE_CONFIG_DIR`, falling back to `~/.codex` and `~/.claude`. Login, validation, model discovery, skills, session creation/resume and memory reading share this resolver. Project cwd and Git worktrees remain separate from harness state. Login changes affect other clients using the same native home.

On first use, portable transcripts and user-authored skill/instruction/memory text from retired `<Cleo data root>/data/<harness>` homes are published without overwriting native files or same-ID sessions. IDs and transcript metadata are retained and byte-verified. Each file is retryable independently; restart safely recovers partial publication. The retired home contains `.cleo-native-migration.json` with hashes, paths and statuses. Native resume is verified by the SDK on open, not inferred from a copy.

Originals remain available for recovery. Credentials, settings, native SQLite files, locks, global indexes and unknown formats are retained in the retired home. Review needed legacy settings in the native client; migration never switches accounts or translates/hides/archives vendor history.

## Model profiles

Start with [the configuration template](../cleo/config/templates/cleo.example.json). `active_profiles` selects named entries from `profiles`:

```json
{
  "active_profiles": {
    "agent": "primary",
    "directory": "default",
    "tools": "default"
  },
  "profiles": {
    "agents": {},
    "directories": {},
    "tools": {}
  }
}
```

This illustrates the registry structure; fill in the referenced profiles before starting. An API model profile looks like:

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

`agent` selects the default model connection, which serves Cleo's own calls such as tracking usage by task. Development tasks use the harness's own login. Retired DreamAgent and background consolidation settings are ignored. Keys remain plaintext in the configuration file.

A model connection can also be a subscription authenticated through its official CLI. See [subscription connections (Chinese)](SUBSCRIPTION_CHAT.md).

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

Legacy persona configuration is ignored. Existing `PERSONA.md` and `persona.sqlite3` remain untouched, are not read or injected, and are not converted into project preferences.

Cleo reads Codex and Claude Code history and preferences on demand. Old memory files are left untouched. There is no synchronization switch.

`space` and `project` group Cleo tasks. `cwd` is the project directory used by a harness.

## Tools

The tools profile holds `codex_model`, the default model of `cleo-codex-mcp`. It does not select the model of a development harness.

Chat has been removed, so the `shell` profile and the `browser` and `tavily_api_key` fields of the tools profile are no longer used. They are ignored in an existing configuration and need not be deleted.

## Development harnesses

Start with [the harness template](../cleo/config/templates/harnesses.example.json):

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

| Type | Main settings |
| --- | --- |
| `codex_sdk` | Model, approval mode, sandbox |
| `claude_sdk` | Model and permission mode |
| `acp` | Command, arguments, environment, auto-approval |
| `antigravity_sdk` | None in the file. Gemini through the Antigravity SDK; exists only as a built-in runtime option and is never written to `harnesses.json` ([ADR 0016](adr/0016-antigravity-sdk-and-cli-harnesses.md), Chinese) |

The default provider must exist and be enabled. Capabilities and permissions vary by harness.

Codex supports three approval modes:

- `user`: commands, file changes, and extra permission requests are yours to decide, in the approval panel above the composer.
- `auto_review`: Codex reviews the operations that need approval itself.
- `deny_all`: requests that need approval are declined.

The permission control in Cleo Desktop combines them into three presets: Request approval (`user` + `workspace-write`), Review for me (`auto_review` + `workspace-write`), and Full access (`deny_all` + `full-access`).

Besides the providers in the file, development tasks can use these built-in harnesses without configuration. An entry of the same name in the file, including one explicitly disabled, takes precedence:

| Name | Runs as |
| --- | --- |
| `claude` | Claude Agent SDK |
| `gemini` | ACP: `gemini --acp` |
| `copilot` | ACP: `copilot --acp --stdio` |
| `grok` | ACP: `grok agent stdio` |
| `opencode` | ACP: `opencode acp` |
| `antigravity` | ACP: `agy acp`, on a Google AI Pro or Ultra subscription |
| `antigravity-sdk` | Antigravity SDK, on a Gemini API key or Google Cloud |

Install and sign in to the matching CLI yourself. A harness that fails its check is marked as not connected in the picker.

Keep credentials, event logs, and artifacts private. Model requests go to the selected provider. When moving data, preserve the complete scoped directory structure and stop Cleo before copying files that may be actively written.
