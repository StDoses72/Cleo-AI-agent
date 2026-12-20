# Cleo v0.18.0

## Chat while Swarm works

Keep sending messages in the original conversation while a team runs. This works for both `/swarm` and background assignments from the main agent. The stop control next to the progress count ends the Swarm. The composer stops the foreground reply separately.

Use Steer in the main conversation to guide the current reply. To guide a worker instead, open its conversation from the task card. The harness either accepts the instruction during the turn or takes it at the next turn boundary.

## Pick up where the team left off

- For a second review, the coordinator can reopen the original reviewer's conversation. Related fixes can go back to the worker who made the change. Returning agents keep their history and use the current parent's permissions.
- Stopping a Swarm leaves the main conversation usable. Switching from Claude Code to Codex after a mid-turn correction now preserves the original message history.
- Each Swarm appears at the turn that started it. Open a subtask from its card. A pending approval or question takes priority over an earlier failure in the sidebar.

## Organize conversations

Start a task from Development, the project folder or the keyboard. Archive a conversation with its subtasks, or archive a project. Undo right away or restore it later in Settings.

The separate Chat area has been removed. Cleo backs up old chats under `backups/chat-migration/` before bringing them into the general project as individual tasks.

## Other fixes

- Cleo groups its memory, Swarm, workflow and handoff tools on one MCP server. Computer controls stay separate. Existing tool names remain readable.
- Inline demos can use their own top-level variables without interrupting startup or height reporting.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.18.0/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.18.0/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.18.0/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.18.0/Cleo-linux-x64.deb)
