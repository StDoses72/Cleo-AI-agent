# Program versions and recovery

[中文](program-versions.md) | [Documentation](README.en.md)

This page describes how the desktop app retains, switches, and recovers program versions. Cleo used to offer local evolution (letting Cleo edit its own source, build it, and save local versions). That feature has been removed; see [ADR 0009](adr/0009-remove-local-evolution.md) for the reasons and the compatibility guarantees. Version switching, the visible restart, automatic rollback, and the independent recovery entry point were shared with it and now serve official updates.

## Updating and switching

1. Check official releases in Settings → About and updates. Installed builds check every six hours; downloading and installing always need a user action.
2. Other versions (其他版本) offers earlier and pre-release versions. Manifests and packages are verified for platform, version, length, and SHA-256 before use.
3. Restart and install hands the verified program to the restart controller: the running program exits, the controller switches programs and waits for the new program to confirm startup. Switching does not copy user data.
4. If the new version fails to start, Cleo returns to the program that was running before the update. The recovery window stays open if both attempts fail.

After Restart and install, the window shows each stage in turn: preparing, verifying, extracting, the runtime (reusing parts, installing packages, installing Cleo, validating the backend), and restarting, so it still says what is happening after the download reaches 100%. Each stage's duration is journaled as `lastPreparation` in `state.json`; the switch journal records `activatedAt`, the startup confirmation records `healthyAt`, and the new version logs the phases (`Update timings`) once it starts.

Online runtimes reuse unchanged layers ([ADR 0023](adr/0023-reuse-unchanged-runtime-layers.md)). With the same interpreter distribution and the same lock, Python and its third-party packages are copied from a completed runtime and only the new Cleo wheel is installed. With a different lock, packages are compared by name: a name is reused only when all of its entries (pins, environment markers, allowed hashes) are identical, and a changed name is reinstalled from all of its target entries; a lock that cannot be compared reliably is not reused. After reuse, pip checks that the final package set matches the whole target lock. With the same Node binary and npm locks, the browser components are copied. A failed reuse falls back to a full installation, and both pass the same backend validation. Runtime directories are still named by the digest of the whole `runtime-plan.json`, and each one is still complete and self-contained.

A finished download never installs itself at the next start. After running a newer installer by hand, the first start switches to the installed program through the same recoverable flow. It does not take over when the program in use is a local version saved by an earlier Cleo, or when the registry still records unfinished local changes from an earlier Cleo.

## Data and recovery

All versions share `CLEO_HOME` and Electron `userData`. Switching programs preserves current chats, memory, and configuration; neither a switch nor a rollback copies or restores user data, and the `restore` field of old journals is ignored. Programs up to v0.15.1 copied all data before each switch (`apply-UUID` snapshots) as a spare copy for accidental damage; rollback never read it. Newer programs no longer make that copy. The trade-off is losing an automatic disaster-recovery copy before every switch; back up `CLEO_HOME` yourself if you need one ([ADR 0022](adr/0022-switch-versions-without-copying-user-data.md)).

The control directory is `evolution` under Electron `userData`. The name is part of the on-disk format that every retained program reads and writes, including earlier ones, so it did not change with the feature:

| Entry | Purpose |
| --- | --- |
| `builds` | Current program, the previous program during a switch, downloaded official versions, and local versions saved by earlier Cleo versions |
| `backups` | Data copies made before a switch by programs up to v0.15.1; newer programs neither write nor automatically delete them |
| `downloads` | Verified package cache |
| `handoffs` | Restart controller readiness handshake |
| `state.json` | Program selection, registered builds, switch journal, cleanup queues, and launcher refresh records |
| `releases.json` | Most recently read official release list |

Earlier versions may also have left `source`, `source-history-*`, `source-recovery-*`, `tools`, `acceptance`, `validation.json`, `protected.json`, and `release-jobs` here. The current program neither reads, writes, nor deletes them. An official switch still archives `source` as `source-history-*` under the same journal and restores it if the switch fails.

Before the first update, Cleo copies the working program so an unsuccessful update can return to it. On Windows the Cleo 恢复 desktop shortcut follows the healthy version. Recovery can open before the main window or Python backend and offers the programs available at that point in the switch.

## Retention and cleanup

**After a successful official update, this Cleo installation retains one runtime for the current program.** Cleo keeps the previous program during the switch and retires it and the original baseline after startup succeeds. Runtimes used by local builds explicitly saved with an earlier version or by independent installations remain available to those programs.

The previous program stays until the new one confirms startup. Files still in use are queued for later cleanup. Program cleanup only touches `builds` in the control directory; user data, source archives, and tool caches are separate.

Old data copies: a retained earlier program (v0.15.1 or older) still copies data and keeps three snapshots by its own rule when it controls a switch or starts; a newer program cannot change what a published program does. A newer program's startup no longer picks copies to delete by count; it only finishes deletions an earlier program already queued in `backupCleanupPending` and left partly done (except copies a switch in progress or the last switch names).

Settings → Storage and maintenance lists them as pre-switch data copies that rollback does not need, and deletes them only when the user cleans up and confirms. A copy named by a switch in progress is kept. `apply-UUID` directories without a finished `snapshot.json` (an interrupted copy) can be cleaned the same way. If a confirmed deletion hits a locked file, a permission failure, or removes only part of a copy, it is recorded and retried automatically at the next successful startup. Directories not named `apply-UUID` (such as manual backups), links, and a `backups` directory that points elsewhere are always kept. Cleanup never rewrites chats, configuration, or memory in the current `CLEO_HOME`.

Cleo reclaims its superseded runtimes after the new window and backend confirm startup. Cleanup checks switch state, installer locks, directory permissions, and running processes. Locked user runtimes are retried on a later healthy startup. Cleo removes installed release archives and temporary package downloads while protecting updates awaiting installation. Independent installs, other release channels, dependency snapshots, and pending installations keep the runtimes they reference. To reclaim an unknown runtime, confirm its entry under Settings → Storage and maintenance.

On macOS, a registered launcher in `/Applications` may forward to a newer healthy build without starting its own backend. Cleo checks the release and runtime plan before retiring copies left behind by a forwarding or replaced launcher, including copies with outstanding installer receipts.

For retired runtimes and caches under `/Library/Application Support/Cleo/runtimes/online`, Cleo automatically requests administrator approval once for the batch. The cleanup helper locks the directory and rechecks ownership, directory identity, installations and open files after authorization. Other accounts running older versions may need to reinstall. If you cancel or cleanup fails, the same items will not prompt again. Use **Settings → Storage and maintenance → Reclaim** to retry. The `storageAdminAttempts` record suppresses repeated prompts and stores no credentials or permissions.

`installations.json` records which program locations launched each runtime. `ready.json` records the control directory of the app that created a runtime during an in-app update. The storage inventory shows the evidence for each runtime. Copies in the user and system directories appear as separate entries.

macOS keeps the control directory inside the data home, and `python/bin/python3` is a relative link to `python3.x`. Those two facts kept retired programs and old online runtimes from ever being reclaimed on macOS. Program cleanup now refuses only directories that contain the data home or overlap a live data entry, and the health check accepts a link that stays inside the runtime (a link that leaves it still does not count).

For script installations, `scripts/uninstall.ps1` without `-PurgeData` removes no online runtime and stops no process running from one: nothing proves that every user of a shared runtime is gone, including installations from before the registry. It removes only the dependency snapshots of the programs it removes and says where the runtimes are kept; runtimes nobody needs can be reclaimed from another Cleo's Settings → Storage and maintenance, or with `-PurgeData`.

Entries the user confirms in the storage page are recorded in `storageConfirmed`, bound to the directory instance the user saw (only that identity is recorded, and it is compared again right before deletion); the confirmation lapses once that directory is gone or rebuilt under the same name. `storageCleanupPending` is only a deletion journal and never a confirmation. While it deletes an online runtime, cleanup holds `.cleanup.lock` in that root, and installers of this version wait for it, also when the target is already prepared, and check the target again afterwards; runtime directories reached through a link are neither scanned nor cleaned. Before handing a runtime out, an installer records the location it will publish the program to and the runtime key in its own file under `pending/` in that root; cleanup treats it as in use for 24 hours, and for as long as the program is published there as planned, except for the forwarding launchers described above; a start at that location with that runtime whose registration is written ends it; an unreadable record pauses automatic deletion in that root, and a published plan that cannot be read right now keeps both the record and the runtime until it can, and the program's plan and launch registration protect the runtime from then on. The runtime that the plan on an existing registered installation's disk names counts as in use (an installation upgraded in place but not started yet needs it next).

Storage sizes sum the files under each runtime. On APFS the runtimes may share cloned blocks, and a block is freed only after its last reference is removed. Cleanup reports the scanned size and the measured change in available disk space separately.

## Packages

Release manifests use `evolution_protocol: 2` for switching with current data preserved, and `3` for online packages. The field keeps its earlier name because published programs read it by that name. Packages up to v0.12.2 carry `evolution-source.tar.gz` beside `app.asar`; newer packages do not, and both are recognized.

## Startup and recovery windows

Switching and rollback use a visible restart controller. It waits for both the main window and the backend to become ready; process creation alone is not success. The wait is at most 90 seconds, enforced by the program that started the switch, so installed versions cannot change it: the new program must load its workspace and confirm within that time, and loading the workspace must not grow with the size of the history ([ADR 0010](adr/0010-startup-cost-independent-of-history.md)). If startup fails, it stops the failed program, then tries the program that was running before the update. If all attempts fail, the progress window turns into a recovery selector that stays available.

## Compatibility with earlier versions

- Versions up to v0.12.2 can still be selected and run as retained programs; local evolution keeps working inside those versions.
- When the registry records unfinished local changes from an earlier version (an iteration or an unsaved candidate build), the current program refuses an official switch and asks you to return to that version through recovery to save or discard them. It does not archive or clean them on your behalf.
- Local versions saved by an earlier version can be selected from recovery.
- Earlier tasks in the `cleo-evolution` project still load as ordinary development tasks in their original source workspace.
- Version switching does not convert or downgrade data formats. Storage changes must still preserve compatible readers, fields, IDs, and unknown data.
