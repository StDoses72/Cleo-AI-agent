# Cleo v0.16.1

## A fuller brief when you switch harness

When you choose another harness in a development task, it starts from a brief of the conversation so far. That brief used to spend most of its room on streamed terminal output and cut tool calls short. It is now chosen turn by turn.

- **The last eight turns arrive complete**: your requests, the replies, and every step of the last turn in order. They are kept whole even when they are long.
- **Older turns** are added while there is room. The rest are listed by number with the start of each request, and the new harness can open any of them.
- **Tool calls** come as the command and its outcome. Output is included only for a call that failed.
- **Where the work stands** is read from the record: how the last turn ended, the files edited, the latest plan, an unanswered question, and links to pull requests or issues the task created.
- **Git is left to the new harness.** The brief tells it to check the status, the recent commits and the worktrees of the project folder itself before changing files, and names files and folders the task touched outside that folder.

A short conversation is still handed over whole. Your first message after a switch can be as long as before.

## One runtime after an update

After an update has started successfully, this Cleo installation keeps the runtime of the current version only. The previous version stays during the switch, so a new version that fails to start still returns to it; once the new one is confirmed, the previous version and the older baseline are removed.

- Earlier versions can be downloaded again from **Other versions**.
- Chats, memory, settings and data backups stay where they are.
- A runtime that another installation still uses is kept.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.16.1/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.16.1/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.16.1/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.16.1/Cleo-linux-x64.deb)
