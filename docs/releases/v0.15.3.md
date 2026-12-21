# Cleo v0.15.3

## Codex sessions shared with other clients

Codex lets one program write to a session at a time. Cleo now lets go of a Codex session when its window goes to the background, or 5 minutes after a turn ends, so the Codex app or CLI can continue the same thread. Turns finished there appear in Cleo once, in order, when you come back. Reading a conversation never takes the session; writing a message in Cleo opens it again, so the send does not wait.

When another client is using the session, Cleo does not send. It says so above the composer and keeps your message. The current Codex desktop app holds a thread once it has opened it and lets go when it quits, so Cleo can hand a thread to the Codex app, but takes it back only after that app quits. Both apps open on one thread at the same time is still open work (#210).

If the connection drops after a message was sent, Cleo checks Codex's own history before doing anything else. A message that arrived is never sent twice. One whose delivery is not known yet waits at the head of the queue, also across a reload, until you send or remove it.

## Faster sends and launch

A Codex session with saved permissions now opens once instead of opening and then reconnecting. Signed in on a Mac, the first message of a new Codex task reached Codex in 1.28 s instead of 1.83 s, and the first message after a restart in 1.08 s instead of 1.56 s. Claude sends are unchanged.

A runtime that passed its check is remembered, so later launches start the backend at once and check alongside. The first launch after installing or updating still waits for the check. The loading screen shows what it is waiting for; after 15 seconds in one stage, Restart backend and retry restarts it.

A reply's timing details now count from the click: opening the session, handing the message over, Codex accepting it, and the first event.

## Workflows

A node's session opened beside a running workflow now follows the node: its reply grows and its tools finish while you watch. Opened half way, it shows what the node has written so far. Questions from a node are still asked in the workflow's conversation.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.3/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.3/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.3/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.3/Cleo-linux-x64.deb)
