# 构建与发布

[文档首页](../README.md) · [开发指南](README.md) · [程序版本库](version-store.md)

## 依赖锁定

`pyproject.toml` 定义 Python 版本和直接依赖，三个锁文件记录精确版本。

| 文件 | 用途 |
| --- | --- |
| `requirements.txt` | Python 跨平台精确版本与哈希 |
| `ui/package-lock.json` | 桌面开发、测试和构建所用的 npm 包 |
| `ui/runtime/package-lock.json` | 随运行环境分发的工具 |

准备 Node.js、npm 和 `uv` 后更新：

```sh
python scripts/update_project.py
```

它刷新三个锁文件，并在已有 `.venv` 时同步开发依赖。`--check` 只检查。解析使用 `--prerelease=explicit`，允许显式声明的预发布包。使用镜像源时保留 PyPI 作为后备：

```sh
python scripts/update_project.py --index-url https://pypi.tuna.tsinghua.edu.cn/simple --extra-index-url https://pypi.org/simple
```

Codex CLI 由 Python SDK 配套的 `openai-codex-cli-bin` 提供，桌面应用用 `CLEO_CODEX_BIN` 选择它。构建时核对 SDK、CLI 包和可执行文件的版本，见 [ADR 0005](../adr/0005-single-codex-cli-distribution.md)。

支持新的 Python 次版本时，一并更新 `requires-python` 和 `tool.uv.environments`。

## 本地构建

在目标系统和架构上运行：

```sh
npm --prefix ui run package:portable
```

Windows 使用 `scripts/build-release.ps1`，macOS 和 Linux 使用 `scripts/build-release.py`。构建器在临时目录执行全新的 `npm ci`，下载独立的 Python 3.12，安装锁定依赖，再与 Electron、Node、`agent-browser` 组合。macOS 使用系统的 `ditto`、`sips`、`iconutil`、`codesign`，Linux 需要 `unzip`、`tar`、`dpkg-deb`。构建前先移走已有的 `release/Cleo` 或 `release/Cleo.app`。

| 选项 | 作用 |
| --- | --- |
| `--locked-dependencies`（Windows：`-LockedDependencies`） | 使用现有锁文件，默认先更新依赖 |
| `--online`（Windows：`-Online`） | 生成联网程序包，安装时再下载依赖。正式发布使用 |

完成程序包后，用 `python scripts/build-installers.py` 生成 EXE 或 PKG。Windows 需要 Inno Setup 6，macOS 使用系统的 `pkgbuild`。Linux 构建直接生成 DEB。

Windows 上安装本地构建：

```powershell
.\scripts\download.ps1 -PackagePath .\release\Cleo-windows-x64.zip -Launch
```

### 图标

源文件是 `ui/public/cleo.svg`。修改后在 `ui/` 运行 `npm run icons`，生成各平台的 PNG、ICO 和 ICNS 并提交。Windows 构建通过 `ui/scripts/apply-windows-icon.mjs` 写入可执行文件的图标和版本信息。

### 签名

macOS 构建使用 ad-hoc 签名。要分发公证版本，使用 Developer ID 签名并完成 Apple 公证，再为最终 ZIP 重新生成校验清单，见 [Electron 签名说明](https://www.electronjs.org/docs/latest/tutorial/code-signing)。

## 发布附件

| 目标 | 清单 | 程序包校验文件 |
| --- | --- | --- |
| Windows x64 | `release.json` | `Cleo-windows-x64.sha256` |
| macOS ARM64 | `release-macos-arm64.json` | `Cleo-macos-arm64.sha256` |
| macOS x64 | `release-macos-x64.json` | `Cleo-macos-x64.sha256` |
| Linux x64 | `release-linux-x64.json` | `Cleo-linux-x64.sha256` |

EXE、PKG 和 DEB 各有同名加 `.sha256` 的校验文件。每个包的 `resources/dependencies.json` 记录实际安装的依赖版本和三个锁文件的 SHA-256。

## 发布步骤

1. 建发布分支，把版本号写入 `pyproject.toml`、`ui/package.json` 和 `ui/package-lock.json`（两处）。
2. 写 `docs/releases/vX.md`，在 `CHANGELOG.md` 增加一节，更新相关 ADR 的状态。发布说明会原样用于 GitHub Release，其中的文档链接使用带标签的完整地址。
3. 创建发布 PR，在该分支上手动运行 `Desktop platforms`。工作流为四个平台解析同一份依赖，构建安装器，并在每个平台安装、启动和检查。

   ```sh
   gh workflow run desktop-platforms.yml --ref <分支>
   ```

4. 全部通过后，在构建所用的提交上打标签 `vX` 并推送。
5. 合并发布 PR。
6. 运行 `Publish verified release`：

   ```sh
   gh workflow run publish-release.yml -f run_id=<构建运行 ID> -f tag=vX -f notes="$(cat docs/releases/vX.md)"
   ```

它核对标签、提交、版本、依赖快照和 SHA-256，上传附件，并把已验证的锁文件同步回 `main`。先合并再发布，锁文件才能同步。

### 实验版

实验版使用独立编号，例如标签 `alpha-0.0.1`、包内版本 `0.0.1-alpha`、DEB 版本 `0.0.1~alpha`，并标记为 Pre-release。安装后使用独立的 `Cleo Alpha` 配置和数据目录。

## 官网

`download/site` 由 `download-page.yml` 部署到 GitHub Pages，包含下载页和 `download.sh`、`download.ps1`。测试在 `download/tests`。
