# Cleo 开发与发布指南

[文档中心](README.md) · [架构](ARCHITECTURE.md) · [后端导读](BACKEND_CODE_REVIEW.md) · [桌面端](../ui/README.md)

## 本地环境

按[从源码运行](GETTING_STARTED.md#从源码运行)准备 Python 3.12、Node.js（CI 使用 24）、虚拟环境、两份配置和 UI 依赖。本文中的命令默认从仓库根目录运行。

| 目标 | 操作 |
| --- | --- |
| 查看模拟工作区 | 在 `ui/` 运行 `npm exec -- vite --host 127.0.0.1`，用浏览器打开本地地址 |
| 启动桌面应用 | 激活虚拟环境，运行 `npm --prefix ui start` |
| 检查 Python 服务是否能启动 | `python -m cleo.desktop.server` 等待逐行 JSON 输入，按 Ctrl+C 退出 |
| 选择后端解释器 | `CLEO_PYTHON` 指向虚拟环境中的解释器。默认在 PATH 查找 `python3`，Windows 查找 `python` |
| 运行客户端菜单测试 | `node ui/tests/task-clients.smoke.mjs`，使用 Playwright 和本机模拟数据 |

## 代码地图

| 目录 | 负责什么 |
| --- | --- |
| `cleo/bootstrap/`、`cleo/config/` | 进程装配、配置校验、热加载和回合快照 |
| `cleo/desktop/` | JSONL 方法表、任务、运行登记、审批、归档与时间线 |
| `cleo/harnesses/`、`cleo/integrations/harnesses/` | 公共契约、交接、SDK 和 ACP 适配 |
| `cleo/sessions/`、`cleo/memory/` | 事件、原生消息引用、会话目录、原生来源查询与旧数据兼容 |
| `cleo/runtime/` | 导航、计时、上下文读数和任务用量 |
| `cleo/routing/`、`cleo/workflows/` | 蜂群分工、模型选择、工作流定义和节点执行 |
| `cleo/computer/`、`cleo/mcp/` | 电脑操作桥接、会话工具和独立 MCP 入口 |
| `ui/src/`、`ui/electron/` | React 界面、客户端契约、Electron 主进程与 preload |
| `tests/`、`ui/tests/` | Python 回归、Node 单元测试和桌面场景 |
| `download/`、`scripts/`、`.github/workflows/` | 官网、下载安装、依赖锁定、平台构建和发布 |

## 常见改动

### 桌面协议与历史

新增调用时对照 `cleo/desktop/rpc.py`、`ui/electron/main.mjs`、preload 和 `CleoClient`。后端 stdout 传输 JSONL，日志写 stderr。API Key 读取接口返回 `hasApiKey`，更新接口单独接收新值。同步 IPC、模拟实现和类型后，运行方法表测试。

`load_timeline` 以 `latest`、`before`、`after` 游标分页。原生历史任务在进程内构建时间线，普通日志任务可以使用文件索引。游标代次变化后重新定位，避免把不同代次的顺序值放在一起比较。注意流式更新、展开长工具输出和历史翻页时的滚动位置。相关场景见 [ADR 0018](adr/0018-history-pages-follow-the-reader.md) 与 [ADR 0029](adr/0029-timeline-order-epochs.md)。

消息写入和恢复要分别覆盖普通事件和原生引用两条路径。原生文件缺失、同一任务中途换客户端、运行中取消都可能影响重新打开时能恢复的消息。测试使用临时目录和模拟 provider。相关入口见[后端导读](BACKEND_CODE_REVIEW.md)。

### 客户端与权限

从[客户端表](harness/task-clients.md)确认预设 ID 和接入方式。调整客户端时同步配置类型、provider 工厂、能力表、权限预设、模型选择器和连接提示。保留已有 ID、命令行参数和禁用状态。审批请求与结构化提问分别由 `PermissionBroker` 和 `QuestionBroker` 处理。

后台任务结束信号由适配器解释。Claude Code 的阶段回复可以早于后台任务完成，相关事件和等待策略见[交互生命周期调查](harness/interactive-lifecycle.md)。Codex 的原生写锁与发送延迟单独做[真机验证](verification-codex-handoff-and-latency.md)。

### 工作流、蜂群和界面

前台对话、后台蜂群和子任务各自接收对应的停止或 Steer 操作。工作流的评审结果由结构化回执决定。改动执行逻辑时，同时检查卡片位置、审批、重试和恢复。具体交互见[蜂群](swarm.md)与[工作流](workflows.md)。

[桌面端指南](../ui/README.md)说明 mock、真实 IPC 和安装包三种运行方式。样式入口是 `ui/src/index.css`，全局变量在 `ui/src/styles/tokens.css`，组件样式放在组件旁。界面文案使用现有中英文词条。

## 验证矩阵

### Python

```sh
python -m ruff check cleo tests
python -m pytest -q
```

先按变更范围选测试，再运行完整套件。下表中的路径传给 `python -m pytest -q`。

| 范围 | 路径 |
| --- | --- |
| 配置与方法表 | `tests/config`、`tests/desktop/test_rpc_registry.py` |
| 客户端与 SDK | `tests/desktop/test_task_harness_selection.py`、`tests/integrations/test_task_sdks.py` |
| 原生历史、切换和交接 | `tests/memory/test_native_queries.py`、`tests/desktop/test_harness_switch.py`、`tests/desktop/test_handoff_brief.py` |
| 蜂群和工作流 | `tests/desktop/test_background_swarm.py`、`tests/desktop/test_swarm_runs.py`、`tests/workflows` |
| 会话和项目数据 | `tests/sessions`、`tests/desktop/test_chat_migration.py`、`tests/desktop/test_archive.py` |

### 桌面端

```sh
npm --prefix ui run typecheck
npm --prefix ui run test:backend
npm --prefix ui run test:context
npm --prefix ui run test:versions
npm --prefix ui run smoke
```

`test:context` 和 `test:versions` 是单独的测试组。按场景追加 `smoke:history`、`smoke:swarm`、`smoke:workflows`、`smoke:permissions` 或 `smoke:layout`。`smoke:real` 验证真实 Python IPC，`smoke:packaged` 验证桌面构建。测试所需解释器可通过 `CLEO_PYTHON` 或 `CLEO_TEST_PYTHON` 指定。

### 旧版 compact 兼容

旧程序读取 v2 格式。需要为依赖旧索引的会话准备降级时，先备份数据并退出应用，在指向同一 `CLEO_HOME` 的新版环境中调用 `SessionStore.export_legacy_compact(session_id)`。它导出旧缓存和检索索引。原生会话的正文仍需单独保留。兼容测试见 `tests/sessions/test_compact_downgrade.py`、`tests/sessions/test_incremental_compact.py`。

### 浏览器授权排查

Codex 的 `mcpServer/elicitation/request` 与命令、文件审批是不同协议。
Cleo 支持无需填写字段的标准确认表单和 HTTP(S) 链接授权；需要填写字段或扩展格式的请求会显示限制并提供取消，不能用空响应假装用户拒绝。
链接授权必须由用户打开链接并完成后再确认。参见 [App Server 授权协议](https://learn.chatgpt.com/docs/app-server)。

浏览器工具按自身策略保存决定，不能把 MCP 的一次 `accept` 承诺为不保存规则。
取消或关闭确认应返回 `action: cancel`，而非 `decline`。取消不会授予访问，也不会创建拒绝记录。
若旧版已错误保存某个任务的拒绝，更新 Cleo 不会自动删除它：需要在浏览器工具所属客户端的权限管理中明确撤销该拒绝后再重试。
如果该客户端没有提供恢复入口，应报告工具宿主限制；不要改 Edge 全局安全设置、直接编辑权限文件或换地址绕过。

可选的真实协议测试不调用模型或浏览器，也不使用用户登录和历史：

```powershell
$env:CLEO_TEST_CODEX_BIN = "<要验证的 codex.exe 绝对路径>"
pytest -q tests/integrations/test_codex_elicitation_protocol.py
```

### Diff 完整性

```powershell
git status --short
git diff --check
git diff --stat
```

`git diff` 不显示 untracked 文件。提交或 review 前必须同时查看 `git status --short`，并确认没有 `config/`、runtime DB、event log、模型、附件或构建缓存进入变更。

## 依赖管理

`pyproject.toml` 定义 Python 版本与直接依赖。部分客户端 SDK 固定版本，ACP 也有兼容范围。`scripts/update_project.py` 使用 `uv` 和 `--prerelease=explicit` 解析依赖，允许显式声明的预发布包。

| 文件 | 用途 |
| --- | --- |
| `requirements.txt` | Python 跨平台精确版本与哈希 |
| `ui/package-lock.json` | 桌面开发、测试和构建所用 npm 包 |
| `ui/runtime/package-lock.json` | 随运行环境分发的工具 |

Codex 通过 Python SDK 配套的 `openai-codex-cli-bin` 分发，桌面应用用 `CLEO_CODEX_BIN` 选择对应二进制。构建时核对 SDK、CLI 包和可执行文件版本，避免再通过 npm 打包另一份 Codex。

只检查锁文件时运行 `python scripts/update_project.py --check`。正常更新会刷新三个锁文件，并在已有 `.venv` 时同步开发依赖。`uv.lock` 留在本地。

准备 Node.js、npm 和 `uv` 后执行更新。

```powershell
python scripts\update_project.py
```

`--local-resolver` 和 `--skip-build` 仍可传入但不再有作用：本机 `uv` 是唯一的解析方式，这个脚本也不构建镜像。

使用镜像源时可以同时保留官方 PyPI 作为缺失包 fallback：

```powershell
python scripts\update_project.py `
  --index-url https://pypi.tuna.tsinghua.edu.cn/simple `
  --extra-index-url https://pypi.org/simple
```

### 构建时如何确定版本

1. CI 的 `dependencies` 任务为四个目标解析依赖，检查 SDK 所需的原生二进制包，把三个锁文件上传为 `dependency-locks`。解析失败时先检查版本约束和目标平台的可用包。
2. 四个平台使用同一份锁文件。`--locked-dependencies`（Windows 为 `-LockedDependencies`）让打包阶段沿用本次解析结果。本地直接构建默认先更新依赖。
3. 每个安装包的 `resources/dependencies.json` 记录实际安装的 Python 包、工具版本和三个锁文件的 SHA-256。构建和发布时核对 Codex SDK 与 CLI、Claude SDK、浏览器工具和依赖快照。稳定版发布后，工作流把已验证的锁文件同步回默认分支。

当前构建环境使用 Python 3.12、Node 24 和 npm 11.x。支持其他 Python 次版本时，一并检查 `requires-python` 与 `tool.uv.environments` 中的版本和平台范围。

### 已安装的运行环境

启动时，Cleo 根据程序位置和版本选择 `runtimes/` 下的运行环境。应用会复用已验证的解释器和 Codex 路径。更新后的环境未通过启动检查时，回到该程序的基础环境。设置里的运行环境修复会调用 `DependencyUpdater.check()`。实现见 [dependencies.mjs](../ui/electron/dependencies.mjs) 和 [main.mjs](../ui/electron/main.mjs)。

安装版每六小时检查正式发布。用户选择下载和安装后，`ReleaseDownloads` 按用户配置目录、平台、版本和 SHA-256 管理缓存。同一个包的并发请求共享下载，解压前先校验完整性。Linux `.deb` 的系统安装由包管理器维护。

## 桌面发布

实验版独立编号，例如 GitHub 标签 `alpha-0.0.1`、发布名称 `Cleo α 0.0.1（实验版）`，包内版本为 `0.0.1-alpha`。必须标记为 Pre-release，不成为 Latest。安装版使用独立的 `Cleo Alpha` 配置及数据目录；显式设置的 `CLEO_HOME` 和 `--user-data-dir` 仍优先。正式版继续使用 `v` 标签及原来的目录。Linux 包管理版本用 `0.0.1~alpha`，保证排序低于同号稳定版。

macOS/Linux 的原生构建、安装格式、签名边界与四目标 CI 见[平台支持](PLATFORMS.md)。
`npm run package:portable` 会按当前操作系统选择构建器；下面保留 Windows 发布步骤。

从仓库根目录进入 `ui/` 构建 Windows 本地产物。

```powershell
Set-Location ui
npm run package:portable
```

该命令调用 `scripts/build-release.ps1`，在隔离临时目录中执行全新 `npm ci`，下载独立 Python 3.12 runtime，从零安装 Cleo 依赖，并组合 Electron、Python、Node 与 `agent-browser`。

应用图标的源文件是 `ui/public/cleo.svg`；修改后在 `ui/` 运行 `npm run icons`，用 Playwright 按每个尺寸重新栅格化并生成提交到仓库的 `cleo.png`（1024）、`cleo-256.png`、`cleo.ico` 与 `cleo.icns`。Windows 构建把 `electron.exe` 改名为 `Cleo.exe` 后，通过 `ui/scripts/apply-windows-icon.mjs`（`resedit`，纯 JS）替换可执行文件内置的图标组和版本信息，资源管理器、任务栏和文件属性才会显示 Cleo 而不是 Electron；macOS 包直接使用提交的 `cleo.icns`，Linux deb 安装 256px PNG 和可缩放 SVG。

最终产物统一生成到仓库根目录：

```text
release/Cleo/Cleo.exe
release/Cleo-windows-x64.zip
release/Cleo-windows-x64.sha256
release/release.json
```

在仓库根目录另开终端，可以一次验证 Windows 构建和启动。

```powershell
Set-Location ui
npm run typecheck
npm run test:backend
npm run smoke
npm run package:portable
npm run smoke:packaged
```

在同一个 `ui/` 终端中安装本地 Windows 构建。

```powershell
Set-Location ..
.\scripts\download.ps1 -PackagePath .\release\Cleo-windows-x64.zip -Launch
```

下载器会校验 checksum 并原子替换程序目录。自动更新依赖 GitHub Release 中同时存在 ZIP、SHA256 和 `release.json`，三者版本与内容必须一致。

### 更新与恢复流程

1. 用户点「重启并安装」，`DesktopUpdater.install()` 把已校验的下载交给 `ProgramUpdates` 和 `ProgramVersions`。有运行中任务时，先等它结束或停止它。旧版本留下的本地修改或未保存构建需要回到对应版本处理。
2. 新程序放在 `userData/evolution/builds`，目录名沿用[旧版磁盘格式](adr/0009-remove-local-evolution.md)。重启控制器就绪后原程序退出。控制器持有单实例锁并等待目标版本确认启动。启动失败时恢复上一版程序。切换前后沿用同一份用户数据。
3. Windows 正式版健康启动后，`launcher-refresh.mjs` 刷新 `%LOCALAPPDATA%\Programs\Cleo` 中的启动器，保留 Inno 卸载程序并更新 `DisplayVersion`。遇到文件占用时，`state.json` 的 `launcherRefresh` 记录下次重试所需的信息。

版本切换逻辑见 [program-updates.test.mjs](../ui/tests/program-updates.test.mjs)。运行 `npm --prefix ui run smoke:program-updates` 验证界面状态与失败重试。用户操作见[程序版本与恢复](program-versions.md)。

## 变更契约

### 会话与历史

- 事件包含任务绑定和递增的序号。更新投影前先完成相应的日志写入。
- 原生引用能定位对应的客户端、会话和消息。缺失原文时保留可用状态和来源信息。
- 迁移和回退需要覆盖重启、重复执行和目标文件已存在的情况。

### 客户端适配

- 在具体适配器内把原生消息转换成 Cleo 事件。
- `AgentAdapter` 处理各客户端共有的操作，历史、模型、用量和线程管理按能力提供。
- 分别测试取消、关闭、意外断连和进程退出时的最终状态。

### 桌面协议

- Python 服务通过 stdout 发送 JSONL 消息，诊断写入 stderr。
- 桌面读取模型连接时用 `hasApiKey` 表示密钥是否已配置。
- React 通过 `CleoClient` 使用 preload 提供的接口。新增事件类型时同步更新 Python 投影、TypeScript 类型和测试数据。

### 用户可见行为

在同一个 PR 中同步更新中英文 README 和相关指南，按该 PR 的实际行为说明功能、命令、配置、权限和数据位置。版本之间的变化写在发布说明里。界面截图来自演示工作区，放在 `docs/assets/readme/`，按语言和明暗主题成组更新。

## 提交前检查

- 用 `git status --short` 和 `git diff --check` 确认文件范围与格式。移除意外加入的凭据、本机状态和缓存。
- 为新行为补回归测试，按验证矩阵运行相关检查、完整 pytest 和 Ruff。记录测试范围、失败项和环境限制。
- 对照当前实现检查文档，标明需要特定版本或账号才能使用的功能。
