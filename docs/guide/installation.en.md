# Installation

[Documentation](../README.en.md) · [简体中文](installation.md)

Download an installer from the [Cleo website](https://stdoses72.github.io/Cleo-AI-agent/) or from the table below. Installation needs an internet connection: Cleo downloads and verifies Python, Node, and its locked dependencies from official sources, which usually takes a few minutes.

| Platform | Installer | Data directory |
| --- | --- | --- |
| macOS, Apple silicon | [Cleo-macos-arm64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-arm64.pkg) | `~/Library/Application Support/Cleo` |
| macOS, Intel | [Cleo-macos-x64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-x64.pkg) | `~/Library/Application Support/Cleo` |
| Windows x64 | [Cleo-windows-x64-setup.exe](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-windows-x64-setup.exe) | `%LOCALAPPDATA%\Cleo` |
| Debian / Ubuntu x64 | [Cleo-linux-x64.deb](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-linux-x64.deb) | `$XDG_DATA_HOME/Cleo`, default `~/.local/share/Cleo` |

Set `CLEO_HOME` to use another data directory. Installing and updating replace the program and leave the data directory as it is.

## macOS

1. Double-click the PKG and follow the wizard to install into `/Applications`. It asks for administrator approval.
2. If macOS says it cannot verify the app the first time you open it, click **Done**, then go to **System Settings → Privacy & Security** and click **Open Anyway**. Cleo is ad-hoc signed, so this happens once per installation. See [Apple's instructions](https://support.apple.com/102445).
3. Stay online while Cleo prepares the runtime for your account. After that it can start offline.

When started from Finder, Cleo looks for clients in its own runtime, Homebrew, and the usual command-line tool directories. If there is no `claude` command, it uses the Claude Code bundled with the Claude desktop app.

## Windows

Double-click the EXE. It installs into `%LOCALAPPDATA%\Programs\Cleo` with your normal user permissions. The wizard shows the current step, download size, and dependency progress, and can be cancelled at any time. The log is `%TEMP%\Cleo-install.log`.

## Debian and Ubuntu

Double-click the DEB, or run this in the download directory:

```sh
sudo apt install ./Cleo-linux-x64.deb
```

The package manager handles system dependencies and creates the desktop entry. To update, install the new DEB.

## Runtime location

| Platform | Directory |
| --- | --- |
| macOS | `~/Library/Application Support/Cleo/runtimes/online` |
| Windows | `%LOCALAPPDATA%\Cleo\runtimes\online` |
| Linux DEB | `/var/lib/cleo/runtimes/online` |

The runtime check in Settings repairs dependencies. See and free disk space under **Settings → Storage and maintenance**, described in [Updates and recovery](updates.en.md#storage-cleanup).

## Download the program archive with a script

The script detects your architecture, downloads the archive from the same release, verifies its SHA-256, and saves it to `Downloads`. The archive is for manual deployment; use an installer above for a first installation.

```sh
curl -fsSL https://stdoses72.github.io/Cleo-AI-agent/download.sh | sh
```

```powershell
& ([scriptblock]::Create((Invoke-RestMethod 'https://stdoses72.github.io/Cleo-AI-agent/download.ps1')))
```

Every installer has a matching `.sha256` file on the release page.

## Uninstall

Remove the program the usual way: delete `/Applications/Cleo.app` on macOS, use **Installed apps** on Windows, or the package manager on Debian and Ubuntu. The data directory stays; delete it by hand for a complete removal.
