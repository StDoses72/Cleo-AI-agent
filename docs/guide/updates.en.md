# Updates and recovery

[Documentation](../README.en.md) · [简体中文](updates.md)

Cleo checks for a new version every six hours, and you decide when to download and install it. On Debian and Ubuntu, install the new DEB.

## Update

1. Open **Settings → About and updates** and download the new version.
2. Select **Restart and install**. The window shows preparation, verification, extraction, runtime, and restart in turn.
3. The update is complete when the new version confirms that its window and backend are ready.

Unchanged dependencies are reused and only the differences are installed. Packages are verified by platform, version, length, and SHA-256.

On macOS, pin Cleo from Applications to the Dock. If an existing pin points into a version folder due for cleanup, Cleo redirects it to the installed launcher for the same release channel after a successful startup. The Dock briefly refreshes and the icon stays in place.

**Other versions** lists earlier versions and prereleases, with the same steps. All versions share one set of data; switching changes only the program.

## If the new version fails to start

Cleo returns to the version you had before the update, with conversations, configuration, and project files in their current state. If that version does not start either, the recovery window stays open and lists the available versions. On Windows you can also open it from the **Cleo Recovery** desktop shortcut.

To keep a copy of your data before switching, follow the [backup steps](history.en.md#back-up-and-restore).

## Storage cleanup

After a successful update, Cleo removes old programs, old runtimes, and the download cache, and keeps the set the current version needs.

**Settings → Storage and maintenance** lists what uses space and why each item is kept, and lets you clean up the rest. On macOS, cleaning old runtimes in system directories asks for administrator approval once.

See the [version store](../development/version-store.md) for the disk format, switch transaction, and cleanup rules.
