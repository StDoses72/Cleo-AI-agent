# Cleo configuration

[中文](CONFIGURATION.md) | [Documentation](README.en.md)

`cleo.json` configures chat agents, directories, and tools. `harnesses.json` configures Productivity providers. Both files are validated on startup and contain private local configuration.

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

`agent` selects foreground Cleo. `dream_agent` selects memory consolidation; when omitted or null, it follows the source Chat session's model. Use values supported by your provider. Keys remain plaintext in the configuration file, although desktop read APIs do not return them in plaintext.

Chat also supports subscription connections authenticated through official CLIs. See [subscription connections and DreamAgent (Chinese)](SUBSCRIPTION_CHAT.md).

## Directories and memory

Directory profiles resolve paths relative to `root_dir`:

| Field | Default | Purpose |
| --- | --- | --- |
| `data_dir` | `data` | Runtime state and tool artifacts |
| `skills_dir` | `skills` | Cleo skills |
| `workspace_dir` | `workspace` | Workspace files |
| `memory_dir` | `memory` | Sessions and project memory |
| `memory_policy_path` | `memory/MEMORY_POLICY.md` | Developer-owned extraction policy |
| `session_index_path` | `memory/sessions.sqlite3` | Session registry |
| `session_artifacts_dir` | `data/session_artifacts` | Large tool and browser artifacts |
| `runtime_state_path` | `data/runtime.json` | Navigation state |

Legacy persona configuration is ignored. Existing `PERSONA.md` and `persona.sqlite3` remain untouched, are not read or injected, and are not converted into project preferences.

`events.jsonl` retains original session events. Manifests, compact views, and indexes support navigation and retrieval. Project `MEMORY.md` stores current preferences with independent Git history; it should not be discarded as a database-rendered cache. See [Markdown memory and migration (Chinese)](MEMORY_MARKDOWN_GIT.md).

`space` separates `non_productivity` and `productivity` data. `project` scopes memory; `cwd` is the real directory used by a development harness. Changing a chat project does not change a harness working directory.

## Shell and browser tools

Shell profiles provide `sandbox_root`, command allowlisting, path checks, approval settings, timeouts, output limits, and audit logging. A typical profile is:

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

These are application controls, not an OS sandbox. Approval requires an interactive approval channel.

The tools profile includes `tavily_api_key` for search and `codex_model` for the internal Codex tool/MCP default. Browser configuration selects its command, enabled state, domain restrictions, timeouts, and output limits. `allow_private_network` defaults to false. Each thread has its own browser session; artifacts are stored under `session_artifacts_dir/browser/`.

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
