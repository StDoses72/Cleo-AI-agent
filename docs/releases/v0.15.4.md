# Cleo v0.15.4

## Faster first message in a new task

A new development task used to open its harness session only when you pressed send. Cleo now opens it while you write the first message, with the harness, model, permissions and folder the draft shows, and the send takes it. Measured on a Mac with real harnesses, getting the session after the click went from 502 ms to 10 ms for Codex and from 895 ms to 17 ms for Claude. Changing the draft's settings opens a matching session again. A session that is not used is closed after 10 minutes, and a draft never sent leaves no task behind.

Before each turn, Cleo records the project so the turn can be undone. In a Git project with no uncommitted changes this now skips the full snapshot: 36 ms instead of 62 ms on a small repository. Projects with changes, sparse checkouts or special index flags still take the full snapshot, and undo restores files and the staging area as before.

## Faster workspace loading

Opening Cleo no longer checks undo for every conversation in the sidebar; only the open conversation shows undo, and it is still checked there. Project Git status, the open conversation's changes and the memory overview are read side by side. On a workspace of 73 conversations in 6 projects, loading went from 365 ms to 200 ms.

## Workflow library opens at once

The workflow library used to wait until every harness had listed its models, which starts each harness. Your workflows now show at once, and each harness's models fill in as they arrive. Until then its model choice shows as loading, and its nodes are not flagged.

## Codex context window

Codex sessions now ask for the largest context window the model's catalog allows instead of Codex's default. With GPT‑6.2 Astra, the usable window grew from 258,400 to 828,400 tokens. A context window you set yourself, and custom backends, are left to your Codex configuration.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.4/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.4/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.4/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.4/Cleo-linux-x64.deb)
