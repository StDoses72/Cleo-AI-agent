# Cleo v0.15.1

## Conversation history

Drag the scrollbar to a point in a long conversation to load the messages there directly. Cleo keeps the target message in view as it measures nearby messages and loads more history. If you drag again while a request is in flight, the new position takes precedence even if the earlier request fails.

## Workflow review loops

By default, each step in a review loop resumes its own conversation on the next round. Choose a fresh session per round in the workflow editor when a step needs an independent review. If a session cannot resume, Cleo starts a new one with that step’s previous output.

Reviewers receive the original criteria that entered the loop. Steps see the current round and the round limit, and continuing a loop after its limit keeps the round numbers in sequence.

## Workflow drafting from source

The source installation now uses Codex Python SDK and CLI 0.172.0 for workflow drafting. This fixes a model selection error when running `/create-workflow` with `gpt-6.2-astra` through the repository’s virtual environment.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.1/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.1/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.1/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.1/Cleo-linux-x64.deb)
