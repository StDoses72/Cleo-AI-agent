# 安装

[文档首页](../README.md) · [English](installation.en.md)

从 [Cleo 官网](https://stdoses72.github.io/Cleo-AI-agent/)或下表直接下载安装器。安装过程需要联网，Cleo 会从官方源下载并校验 Python、Node 和锁定的依赖，通常需要几分钟。

| 平台 | 安装器 | 数据目录 |
| --- | --- | --- |
| macOS，Apple 芯片 | [Cleo-macos-arm64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-arm64.pkg) | `~/Library/Application Support/Cleo` |
| macOS，Intel | [Cleo-macos-x64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-x64.pkg) | `~/Library/Application Support/Cleo` |
| Windows x64 | [Cleo-windows-x64-setup.exe](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-windows-x64-setup.exe) | `%LOCALAPPDATA%\Cleo` |
| Debian / Ubuntu x64 | [Cleo-linux-x64.deb](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-linux-x64.deb) | `$XDG_DATA_HOME/Cleo`，默认 `~/.local/share/Cleo` |

`CLEO_HOME` 可以指定其他数据目录。安装和更新只替换程序，数据目录保持原样。

## macOS

1. 双击 PKG，按向导安装到 `/Applications`，需要管理员授权。
2. 第一次打开时，如果系统提示无法验证应用，点「完成」，再到「系统设置 → 隐私与安全性」点「仍要打开」。Cleo 使用 ad-hoc 签名，这一步每次安装做一次，参见 [Apple 的说明](https://support.apple.com/102445)。
3. 保持联网。Cleo 会为当前账户准备运行环境，之后可以离线启动。

从 Finder 启动时，Cleo 会在自带运行环境、Homebrew 和常见的命令行工具目录里查找客户端。找不到 `claude` 命令时，使用 Claude 桌面应用自带的 Claude Code。

## Windows

双击 EXE。默认安装到 `%LOCALAPPDATA%\Programs\Cleo`，使用当前用户权限即可。向导显示当前步骤、下载大小和依赖进度，可以随时取消。安装日志在 `%TEMP%\Cleo-install.log`。

## Debian 和 Ubuntu

双击 DEB，或在下载目录运行：

```sh
sudo apt install ./Cleo-linux-x64.deb
```

包管理器会处理系统依赖并创建桌面入口。更新时安装新版 DEB。

## 运行环境的位置

| 平台 | 目录 |
| --- | --- |
| macOS | `~/Library/Application Support/Cleo/runtimes/online` |
| Windows | `%LOCALAPPDATA%\Cleo\runtimes\online` |
| Linux DEB | `/var/lib/cleo/runtimes/online` |

设置里的运行环境检查可以修复依赖。占用的空间在「设置 → 存储与维护」查看和清理，见[更新与恢复](updates.md#存储清理)。

## 用脚本下载程序包

脚本识别本机架构，从同一个 Release 下载程序包，校验 SHA-256 后保存到 `Downloads`。程序包供手动部署使用，首次安装请用上面的安装器。

```sh
curl -fsSL https://stdoses72.github.io/Cleo-AI-agent/download.sh | sh
```

```powershell
& ([scriptblock]::Create((Invoke-RestMethod 'https://stdoses72.github.io/Cleo-AI-agent/download.ps1')))
```

每个安装器在 Release 页都有同名的 `.sha256` 校验文件。

## 卸载

用系统的方式移除程序：macOS 删除 `/Applications/Cleo.app`，Windows 在「已安装的应用」中卸载，Debian / Ubuntu 用包管理器移除。数据目录会保留，需要彻底清除时手动删除它。
