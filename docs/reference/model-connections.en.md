# Model connections

[Documentation](../README.en.md) · [简体中文](model-connections.md)

Model connections serve Cleo's own calls, such as judging whether the goal changed when you [track usage by task](../guide/usage.en.md#track-by-task). Coding tasks use the sign-in of their [client](../guide/clients.en.md) and need no connection here.

## Add a connection

1. Open **Settings → Model connections**, select **New connection**, and choose **API key** or **Account sign-in**.
2. API connections support OpenAI-compatible, Anthropic, and Google Gemini interfaces; enter the key and service address. For account connections, follow the official client's prompts.
3. Choose a model or type its ID. Account connections accept `default`, which follows the client's default model.
4. Save, then verify it in the connection details.

## Account sign-in

| Account | Sign in with |
| --- | --- |
| ChatGPT / Codex | Browser authorization from Settings |
| Claude Code | `claude auth login` |
| GitHub Copilot | `copilot login` |
| Grok | `grok login` |
| Google · Antigravity | Install the [Antigravity CLI](https://antigravity.google/docs/install/), choose **Antigravity** in Cleo, and sign in with Google |
| Gemini CLI | Authorization in Gemini CLI |

Account connections share credentials with the official client, so signing in or out affects both. Usage counts towards that account.

For Google AI Pro or Ultra, choose Antigravity and sign in with the personal account that holds the subscription. Cleo reads the available models and, when provided, the plan name from the client. Verification sends no model prompt. See [Google's plan rules](https://antigravity.google/docs/plans/) for model access and overages.

Select **Antigravity · Google account** in a coding task to use Gemini. Saving a connection leaves the current session's model unchanged. Antigravity is currently unavailable for the read-only evaluation used by task tracking.

## Manage connections

One connection can hold several models. Before removing the default connection, make another one the default. Removing a connection also deletes its locally stored API key. See [Configuration](configuration.en.md#model-connections-profilesagents) for the file fields.
