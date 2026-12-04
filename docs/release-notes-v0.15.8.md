# Cleo v0.15.8

## Steer a running Claude task

A message you send while a Claude task is working now goes into the turn that is running. The composer button reads **Steer** where it read Send next turn, as it does for Codex tasks.

The message shows Delivering until Claude reads it, at its next tool result, and then Received. If the turn ends before that, Claude answers the message right after, in the same run. Messages sent while one tool runs are read together.

If you stop the run before Claude has read a message, the message is marked as not confirmed. It is not sent again by itself, and you can restore it to the composer.

## Stop takes effect at once

Stopping a Claude task now interrupts the turn and keeps Claude running. The run ends in well under a second where it took about five, and your next message no longer waits for the session to be resumed. Background commands the run started are stopped with it.

Stopping still takes about five seconds when a message added to the run has not been read yet, or when a background command that finished by itself is still owed a reply.

## Runs end when the reply arrives

After a command that ran for a few seconds, a Claude task stayed marked as running for about three seconds after its reply. It now ends with the reply, and a queued message is sent that much sooner.

## A message after a background wait gets its reply

When a Claude task's background commands made no progress until the wait limit, the next message you sent came back without a reply, and its reply appeared under the message after it. Each message now gets its own reply.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.8/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.8/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.8/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.8/Cleo-linux-x64.deb)
