# Cleo v0.15.2

## Version switches

Switching versions no longer copies your data first. Rollback never used that copy, and with 3.44 GiB of data on a Mac it took 30 to 39 seconds of each switch. Rollback works as before. If you want a spare copy, back up your Cleo data folder yourself.

Copies made by v0.15.1 and earlier appear in Settings → Storage as pre-switch data copies that rollback does not need. Cleo deletes them only after you confirm. A retained v0.15.1 or earlier version still makes its own copy when it performs a switch.

## Updates

Preparing an update reuses the parts of the runtime that did not change: the Python interpreter, unchanged packages and the Node components. Cleo installs only the changed packages and itself, then checks the result the same way as a fresh installation. On a Mac, an update that changed only Cleo prepared its runtime in 9.4 seconds instead of 16.5. After the download reaches 100%, the update window shows each remaining stage.

Both changes take effect from the next update. The update from v0.15.1 to v0.15.2 still runs through v0.15.1.

## Online runtimes in Storage

Settings → Storage shows whether each online runtime is in use, retired or of unknown ownership, with the programs or evidence behind it. Cleo no longer deletes a complete online runtime on its own. A runtime with no known user, including one installed before Cleo recorded installations, is deleted only after you confirm it.

On macOS, Cleo could not remove retired program versions, and storage cleanup stopped at its health check. Both are fixed.

On Windows, `uninstall.ps1` without `-PurgeData` keeps online runtimes, because another installation may still use them.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.2/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.2/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.2/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.15.2/Cleo-linux-x64.deb)
