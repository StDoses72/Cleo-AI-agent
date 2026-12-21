# Cleo v0.17.1

## The conversation stays in order while an agent works

While a Codex turn was streaming, the reply of the turn before could jump below your next message, and return to its place when the turn ended. What is shown no longer moves.

- **Live items stay where they appear.** A reply, a thought or a tool call that is already shown is updated in place, and a new one goes to the end.
- **A message you send mid-turn** takes its place at once, also when its receipt arrives after the work that followed it.
- **Interleaved messages keep their own text.** A progress note and the answer no longer run together when Codex sends them at the same time.
- **Long conversations keep their places.** In a long Codex or Claude Code conversation, older tool calls leave Cleo's cache while the session runs. That used to renumber the history, so loading more of it could leave rows missing until a reload. Every row now keeps its place for the whole session, and you can scroll back through older history while a turn is running.
- A tool call whose details Cleo no longer holds is shown as a line without details. Several in a row show as one line with their number.

## For troubleshooting

Start Cleo with `CLEO_DESKTOP_DEBUG=timeline` to log the order in which timeline items arrive and are shown: ids, phase and position, never message text.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.17.1/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.17.1/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.17.1/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.17.1/Cleo-linux-x64.deb)
