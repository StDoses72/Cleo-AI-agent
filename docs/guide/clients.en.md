# Clients

[Documentation](../README.en.md) · [简体中文](clients.md)

A **client** (harness) signs in, runs tools, and stores the native session. A **model** produces the answers. Cleo uses each client's own account, quota, and model list.

Open the model menu below the message box, select the top row to go back to the client list, then choose a client and a model.

## Built-in clients

| Client | ID | Connection | Setup |
| --- | --- | --- | --- |
| Codex | `codex` | Codex SDK | `codex login`. The desktop app includes the CLI |
| Claude Code | `claude` | Claude Agent SDK | Run `/login` in Claude Code |
| Kimi Code | `kimi` | ACP | `kimi login`, then choose a region |
| Qwen Code | `qwen` | ACP | Choose an account with `/auth` in Qwen Code |
| MiniMax Code | `minimax` | ACP | `mcode login`, then confirm the region |
| GLM | `glm` | OpenCode SDK | Set up a Zhipu or Z.ai coding plan, see [Set up GLM](#set-up-glm) |
| GitHub Copilot | `copilot` | ACP | `copilot login` |
| GitHub Copilot SDK | `copilot-sdk` | Copilot SDK | `copilot login`, with CLI 1.0.112 |
| Antigravity · Google account | `antigravity` | ACP | Install the Antigravity CLI. Use the existing login or [sign in from Cleo](../reference/model-connections.en.md#account-sign-in) |
| Gemini API, Google Cloud | `antigravity-sdk` | Antigravity SDK | Set `GEMINI_API_KEY`, or configure a cloud project and application default credentials |
| Gemini CLI | `gemini` | ACP | Authorize in Gemini CLI |
| Grok | `grok` | ACP | `grok login` |
| OpenCode | `opencode` | ACP | Configure a provider in OpenCode and set `"enabled": true` in `harnesses.json` |

Client commands must be on the desktop process's `PATH`. Add any other client that supports the [Agent Client Protocol](https://agentclientprotocol.com) in [`harnesses.json`](../reference/configuration.en.md#harnessesjson).

To use a Google subscription for coding, select **Antigravity · Google account** and choose a Gemini model. Open **Usage** for the five-hour and weekly percentages used, shown separately for each model group the client reports.

## Connection status

| Status | Meaning |
| --- | --- |
| Not connected | Check the command path, version, and configuration |
| Account unverified | Configuration found; the client verifies the account when you send a message |

## Capabilities

| Capability | Codex | Claude Code | ACP clients | GLM, Copilot SDK | Antigravity SDK |
| --- | :-: | :-: | :-: | :-: | :-: |
| Approvals decided by you | ✓ | ✓ | ✓ | ✓ | ✓ |
| Cleo's MCP tools | ✓ | ✓ | ✓ | ✓ | ✓ |
| Either side of a handoff | ✓ | ✓ | ✓ | ✓ | ✓ |
| Steer a running turn | ✓ | ✓ | Next turn | Next turn | Next turn |
| Edit and resend an earlier message | ✓ | ✓ | | | |
| Structured questions | ✓ | ✓ | | | |
| Enforced read-only steps and subtasks | ✓ | ✓ | | | ✓ |
| Workflow review and list steps | ✓ | ✓ | ✓ | | |
| History searchable from other clients | ✓ | ✓ | | | |
| Speed tiers, `/fork`, `/compact` | ✓ | | | | |

See [Permissions](../reference/permissions.en.md) for each client's approval options.

## Set up GLM

1. In OpenCode's user configuration, set up `zhipuai-coding-plan` (China) or `zai-coding-plan` (international) and add the models your plan provides. `OPENCODE_CONFIG` selects a specific file.
2. Install `@opencode/sdk@2.6.6` beside the OpenCode CLI, or point `CLEO_OPENCODE_SDK` to the absolute directory that contains the package's `package.json`.
3. Select `glm` in Cleo, then a full `provider/model`.

Each GLM session has its own database under `data/opencode/`.

## Set up the Copilot SDK

If sign-in succeeds but the client returns an empty model list, select **Copilot default** to let the client choose its model. Failed sign-ins still appear as disconnected.

SDK 1.0.35 works with CLI 1.0.112. Cleo looks in `COPILOT_CLI_PATH`, the SDK cache, `copilot-1.0.112` on `PATH`, then `copilot`. With any other CLI version, choose `copilot` (ACP). The two entries store sessions separately, so continue a task with the entry that started it.

## Share sessions with other apps

Codex and Claude Code sessions live in their native directories, shared with the command line and the official desktop apps. Cleo releases the write lock when a Codex session is idle, so you can continue the same thread in the Codex app or CLI and see the new turns when you return to Cleo.
