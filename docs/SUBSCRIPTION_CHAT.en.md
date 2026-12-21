# Model connections and account sign-in

[Documentation](README.en.md) · [中文](SUBSCRIPTION_CHAT.md) · [Configuration](CONFIGURATION.en.md)

To write code, [pick a client](harness/task-clients.en.md) below the composer. It uses its own local sign-in. **Settings → Model connections** supplies models for Cleo’s own calls. For instance, [Track usage by task](task-token-ledger.md) can use an API, Codex or Claude Code connection to identify changes of goal.

## Add a connection

1. Choose **New connection**. Select **API key** or **Account sign-in**.
2. For an API, enter the key and endpoint for an OpenAI-compatible, Anthropic or Google Gemini service. For an account, follow the official client’s authorization flow. Specify the executable path if Cleo cannot find it.
3. Select the models to keep. Enter an ID manually if the service provides no list. For a subscription, `default` follows the client’s default model. Choose an explicit ID to pin a model.
4. Save the connection. Open its details to verify authentication and model metadata. A saved configuration and a successful verification have separate status labels.

## Account options

| Connection | Local interface | Sign-in |
| --- | --- | --- |
| ChatGPT / Codex | Codex App Server via Python SDK | Browser authorization from settings, using Codex quota |
| Claude Code | `claude -p` with stream-json | `claude auth login` |
| GitHub Copilot | `copilot --acp --stdio` | `copilot login` |
| Grok | `grok agent stdio` | `grok login` |
| Gemini CLI | `gemini --acp` | Existing setups. For development with a personal Google account, see [Antigravity CLI](harness/task-clients.en.md) |

## Manage connections

- A connection can hold several models. `model` selects the default and `models` lists the choices. Renaming keeps the internal ID. Select another default before removing the current one. Removal deletes the locally saved API key for that connection.
- API connections store keys and service URLs. Account connections use the official client’s credential store. Signing in or out affects other apps sharing that native directory. See [configuration](CONFIGURATION.en.md) for Codex and Claude Code paths and migration.
- Quotas depend on the provider and organization. If a request runs out of quota, Cleo reports the error and keeps the selected connection. For task classification via subscription, Cleo uses a temporary directory, a read-only Codex sandbox or Claude Code with built-in tools disabled.

See the [provider references](SUBSCRIPTION_CHAT.md) and [client verification steps](harness/task-clients.en.md#verification).
