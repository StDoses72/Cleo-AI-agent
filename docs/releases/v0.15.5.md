# Cleo v0.15.5

## Sidebar in order of use

Within each folder, the sidebar now lists the conversations you used last first: opened, written to or answered. Opening a conversation moves it to the top of its folder, and the order is kept across restarts. Opening a conversation does not count as a change to it.

The dot that marks an unread reply is a stronger green, easier to find in both themes.

## Right-click a link

Right-clicking a link in a message opens a menu for it. A web link opens in your default browser. A file opens with its default app or is shown in Finder, File Explorer or your file manager. A folder opens in the file manager. Either can also be copied. Programs and scripts in messages still never run, and a left-click works as before.

## Your data and theme kept apart from tests

Tests and checks run from inside Cleo, for example by an agent working on Cleo itself, could write into your desktop data: a `repo` project and a `Stub` model connection. They now keep to their own folder. The theme you choose is kept across updates; the first update to this version may still show the light theme once.

## Claude reasoning effort

A Claude task with no reasoning effort of its own showed "Fast mode" in its effort menu. It now shows "Default", and shows that it is loading while Claude's models are still arriving.

## Failed replies in the timing panel

A failed reply's timing now shows the step where it stopped, the reason and the record number, which also appears in the backend log. Step names follow the window's language, and steps that were not timed on their own say so.

## A window that does not start

When the interface does not start within 20 seconds, or the window stops responding, Cleo shows a prompt to reload it. Opening Cleo again from a shortcut reloads such a window. Each launch records the step where it stopped.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.5/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.5/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.5/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.5/Cleo-linux-x64.deb)
