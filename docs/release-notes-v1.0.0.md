# Cleo v1.0.0

Cleo 1.0 brings your coding agents into one desktop workspace. Start with Codex on an API, hand the same task to Claude Code for the interface, then review both sets of changes together. The next client gets a brief with the relevant conversation and tool results.

## Choose your client

- Pick a client and model below the composer. Fresh installs leave the model selection open. Existing choices stay in place.
- Use Kimi Code, Qwen Code and MiniMax Code through their local ACP clients. Connect GLM Coding Plan through the OpenCode SDK. Each client uses its own account and model list.
- See the [client setup guide](https://github.com/StDoses72/Cleo-AI-agent/blob/v1.0.0/docs/harness/task-clients.en.md) for sign-in, versions and permissions.

## Work across clients with Swarm

Ask one agent to split up a task. For example, have Qwen implement a change and MiniMax review it once the first step finishes. You can follow each subtask in the conversation, keep chatting while it runs and reopen the results later.

Cleo connects memory, Swarm and computer tools through MCP. GLM sessions use separate stores so a worker can start without interrupting its parent. Existing GLM conversations still open from their original database.

For long MiniMax assignments, use the default background mode. A foreground tool call can time out after 120 seconds if the client repeatedly retries a failed request. Check the task status before submitting it again.

## Install Cleo

- [macOS · Apple Silicon](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v1.0.0/Cleo-macos-arm64.pkg)
- [macOS · Intel](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v1.0.0/Cleo-macos-x64.pkg)
- [Windows · x64](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v1.0.0/Cleo-windows-x64-setup.exe)
- [Linux · x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v1.0.0/Cleo-linux-x64.deb)

Stay online during installation and first launch. The macOS app uses an ad hoc signature and has not been notarized by Apple. See the [platform guide](https://github.com/StDoses72/Cleo-AI-agent/blob/v1.0.0/docs/PLATFORMS.en.md) for installation and updates.

[Getting started](https://github.com/StDoses72/Cleo-AI-agent/blob/v1.0.0/docs/GETTING_STARTED.en.md) · [中文使用指南](https://github.com/StDoses72/Cleo-AI-agent/blob/v1.0.0/docs/GETTING_STARTED.md)
