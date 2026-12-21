# Development clients

[Documentation](../README.en.md) · [中文](task-clients.md) · [Task handoff](handoff.en.md)

Open the model menu below the composer. Select its heading to return to the client list, then choose a client and model. A **client** (harness) manages sign-in, tools and native sessions. A **model** answers a request. Two clients can offer the same model with different accounts, permissions and usage limits.

## Choose a client

Open **Settings → Model connections → Development clients** for setup tips. Cleo uses the IDs below to associate each session with its client.

| Client or account | Entry and interface | Local setup |
| --- | --- | --- |
| Codex | `codex` · Codex SDK | Sign in with `codex login`. Desktop builds include the matching CLI |
| Claude Code | `claude` · Claude Agent SDK | Check the active account with `/login` in Claude Code |
| GLM | `glm` · OpenCode SDK | Install the Node SDK and select a coding plan and model in OpenCode. See [Configure GLM](#configure-glm) |
| Kimi Code | `kimi` · ACP | Sign in and select a region with `kimi login`. Check that `kimi acp` is available |
| MiniMax Code | `minimax` · ACP | Run `mcode login` and confirm your region. Cleo exposes MCP tools directly via `mcode acp --no-ptc` |
| Qwen Code | `qwen` · ACP | Choose your account with `/auth` in Qwen Code. Cleo reads available models via `qwen --acp` |
| GitHub Copilot | `copilot-sdk` · Python SDK | Run `copilot login` and pair SDK 1.0.35 with CLI 1.0.112 |
| GitHub Copilot | `copilot` · ACP | Run `copilot login`. Check that your organization allows CLI access and that `copilot --acp --stdio` is available |
| Personal Google account | `antigravity` · ACP | Install Antigravity CLI and run `agy acp --login` |
| Gemini API or Google Cloud | `antigravity-sdk` · Antigravity SDK | Set `GEMINI_API_KEY` or configure a cloud project and application default credentials |
| Gemini CLI | `gemini` · ACP | Authorize Gemini CLI and check that `gemini --acp` is available |
| OpenCode | `opencode` · ACP | Configure a provider and model in OpenCode and check `opencode acp`. Set `enabled` to `true` for this entry in the template |
| Grok | `grok` · ACP | Sign in to Grok and check that `grok agent stdio` is available |

Cleo’s Python environment provides the Python SDKs. External commands must be on the desktop process’s `PATH`. Entries in `harnesses.json` take precedence over presets with the same ID, including command arguments and `enabled: false`. See [configuration](../CONFIGURATION.en.md) for preset storage and custom ACP examples.

## Choose the right account and session

- **Development tasks** use the client's own sign-in. [Model connections](../SUBSCRIPTION_CHAT.en.md) supply Cleo's own calls, such as identifying task boundaries for usage reports.
- **GLM** stores each session in its own database under `data/opencode/`. Sessions in `glm.db` can resume from that file. **OpenCode ACP** has a separate session store. Return to the original entry to continue an earlier session.
- **Qwen models in Swarm**. When specifying a model, use the full ID from the Qwen Code model list, including any prefix and suffix supplied by the client.
- **Copilot ACP and SDK** use separate session IDs. The SDK checks `COPILOT_CLI_PATH`, its cached binary, `copilot-1.0.112` on `PATH`, then `copilot`.
- **Account unverified** means a configuration was found. Confirm the account, region, model and quota in the client. For **Not connected**, check the CLI path, configuration and version. See [macOS launch paths](../PLATFORMS.en.md) if a command only works in your terminal.

### Configure GLM

1. Configure `zhipuai-coding-plan` for mainland China or `zai-coding-plan` for the international service and list the models in your OpenCode user configuration. `OPENCODE_CONFIG` can select a specific file.
2. Install `@opencode/sdk@2.6.6` alongside the OpenCode CLI, or point `CLEO_OPENCODE_SDK` at the absolute directory containing that package's `package.json`.
3. Choose `glm` and check the full `provider/model` ID. For an empty list, confirm that the chosen plan has models configured.

## Tools and permissions

| Need | Client behavior |
| --- | --- |
| Edit a previous message, steer a running turn or answer a structured question | Codex and Claude Code expose these controls |
| Review individual permission requests | Qwen, GLM, MiniMax and Copilot SDK can forward native requests. Clients may allow some read-only tools automatically |
| Use Cleo memory, computer or delegation tools | Qwen and MiniMax load MCP servers via ACP. GLM registers them via the OpenCode SDK. The active task determines which servers are available |
| Enforce read-only execution | Codex, Claude Code and Antigravity SDK support read-only steps. Swarm workers inherit read-only restrictions from their parent session |

## Verification

Local tests used simulated services with these versions.

| Client | Test setup |
| --- | --- |
| GLM | Node.js 24.22.3 and OpenCode SDK 2.6.6 |
| Kimi Code | CLI 2.10.1 over ACP. This version rejected the older Node SDK’s Wire arguments |
| MiniMax Code | mcode 0.8.9 over ACP |
| Qwen Code | CLI 0.30.8 over ACP |
| GitHub Copilot | SDK 1.0.35 with CLI 1.0.112. CLI 1.0.129 used an incompatible protocol |

Qwen, MiniMax and GLM called `memory_list_sources` via MCP on the first turn and after resuming a native session. Kimi, GLM and the paired Copilot client also covered denying writes and sending again after cancellation. GLM ends the turn on tool denial. Qwen can send several requests per conversation.

For a live account check, record the client version, region, model, plan and initial usage. Read a short phrase from `sample.txt` in a temporary project, reopen the task and ask about the phrase. Test denying and allowing an edit where supported, then cancel a turn and send another. Try a [handoff](handoff.en.md) and compare usage with the provider's dashboard. Keep credentials and sign-in links out of reports.

See [client registration](../../cleo/desktop/task_harnesses.py) and [capabilities](../../cleo/harnesses/capabilities.py).
