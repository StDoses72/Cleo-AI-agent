# Cleo 开发与发布指南

本指南面向准备修改、测试或发布 Cleo 的贡献者。产品架构先读[架构说明](ARCHITECTURE.md)，后端阅读顺序见[后端代码导读](BACKEND_CODE_REVIEW.md)。

## 技术栈

- Python 3.12：后端服务，包括 session、memory、harness 与 desktop backend。Cleo 不再提供终端 CLI。
- Deep Agents、LangChain/LangGraph：通用聊天 agent runtime。
- FastMCP：stdio MCP server。
- React 19、TypeScript、Vite、Electron：Windows、macOS、Linux 桌面客户端。
- Pytest、Ruff、Node test runner、Playwright smoke scripts：回归验证。

## 本地环境

需要 Python 3.12（`pyproject.toml` 限定 `>=3.12,<3.13`）和 Node.js（CI 使用 24）。

PowerShell：

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".[dev]"
```

macOS / Linux：

```bash
python3.12 -m venv .venv
. .venv/bin/activate
pip install -e ".[dev]"
```

下文的命令块以 PowerShell 书写；在 macOS / Linux 上把 `Set-Location` 换成 `cd` 即可，`npm`、`pytest`、`ruff` 命令相同。首次运行还需要创建 `config/` 并复制配置模板，见[快速开始](GETTING_STARTED.md#从源码运行)。

源码浏览器工具：

```powershell
npm install -g agent-browser@0.33.1
```

Desktop renderer：

```powershell
Set-Location ui
npm install
npm start
```

开发模式会启动 Electron，并通过 `ui/electron/backend.mjs` 连接当前源码环境中的 Python backend：解释器取 `CLEO_PYTHON`，否则取 PATH 中的 `python3`（Windows 为 `python`），所以要么保持虚拟环境激活，要么设置 `CLEO_PYTHON`。生产 renderer 只依赖 `CleoClient` 协议，不应直接访问 Python 文件或用户数据。

## 代码所有权

```text
cleo/bootstrap/               组合根：显式加载配置并装配长生命周期对象
cleo/agents/                  通用 Cleo 与 DreamAgent
cleo/agents/tools/            shell、browser、memory、Codex 等 agent tools
cleo/config/                  Pydantic 配置模型、加载器、模板与带版本的热加载快照
cleo/desktop/                 JSONL stdio 协议与方法表、use case service、运行登记和 UI projection
cleo/harnesses/               provider-neutral model、data plane 与 control plane
cleo/integrations/harnesses/  Codex、Claude、ACP 与 Antigravity SDK provider 实现
cleo/integrations/            其余模块：原生目录解析与迁移、订阅 runtime、模型目录、Git 与工作区
cleo/memory/                  compaction、store、sources、state、路径与后台整理进程（worker）
cleo/sessions/                session 事实源与 registry
cleo/runtime/                 界面导航状态、context usage、任务用量台账与计时
cleo/routing/                 受约束的子任务路由（节点内委派）
cleo/workflows/               自定义工作流：定义、校验、存储、编排器与回执工具
cleo/computer/                内置浏览器与本机电脑控制的桥接
cleo/mcp/                     stdio MCP 入口
ui/                           Electron main/preload、React renderer 和 smoke tests
tests/                        与上述 Python 责任域对应的测试
download/                     Cleo 官网与下载脚本（GitHub Pages，由 download-page.yml 发布）
scripts/                      依赖、发布、安装器与维护脚本
skills/                       随 Cleo 提供的 skills
memory/MEMORY_POLICY.md       记忆提取规则；同目录下的本地记忆数据不进 Git
docs/                         指南、架构、ADR 与发布说明；README 截图在 docs/assets/readme/
.github/workflows/            桌面构建、发布与官网部署
```

依赖方向应保持清晰：入口可以组合 core service；session 与 memory 不应反向依赖桌面入口；后端不得引入终端界面代码（`tests/test_boundaries.py`）；provider SDK 类型不应泄漏到 `SessionStore` 或 UI renderer。

### 桌面历史与交互提问

`load_timeline` 按逻辑条目提供 `latest` / `before` / `after` 游标分页，默认每页 80 条。会话目录中的 `.desktop-timeline-v1.sqlite3` 是可重建索引；`events.jsonl` 仍是事实源。索引只增量读取追加事件，工具结果、计划、提问和回答按稳定 ID 更新原条目。索引重建会使旧游标失效，界面可通过“回到最新”恢复。

Renderer 最多缓存 500 条、约 4 MiB 的预览内容，动态高度虚拟列表只挂载可见行和缓冲行。长正文通过 `read_timeline_content` 分段读取。浏览历史时不会自动跳到新消息；页面查找和跨屏选择只覆盖挂载的内容。这些限制不改变模型上下文或删除持久历史。回合运行期间，思考以正文写进时间线，每段连续的工具调用收成一行；这段过程之后出现回复，或回合结束时，整段折叠为一行摘要。工具行依次显示状态、名称、命令、退出码和耗时；harness 没有给出工具名的命令计为命令。

Codex `item/tool/requestUserInput` 与 Claude `AskUserQuestion` 接入独立的 `QuestionBroker`，通过 `question_request` / `question_response` 持久化，桌面端使用 `get_pending_questions` / `resolve_question`。必须显式提交所有问题；权限自动批准策略、弹窗收起和超时都不会代答。取消运行会释放等待，重启后旧问题显示连接失效；不支持原生提问的入口继续使用文本对话。Claude 支持原生多选，Codex 使用其当前单选/文本协议。

Claude Code 的一次 `ResultMessage` 只结束一个前台轮次：`Bash(run_in_background=true)` 或后台 agent 仍可继续运行，完成后 CLI 会在同一条流上唤醒模型再跑一轮（`task_notification` → 新的 `init` → 回复 → 带 `origin.kind == "task-notification"` 的 result）。`ClaudeProvider.prompt` 以 `background_tasks_changed` / `task_started` / `task_notification` 帧跟踪后台任务，把它们投影为时间线里的工具条目，在阶段 result 后写入 `status` 事件（`claude/stage_completed`）并继续消费同一条流，直到某个 result 到来时已无后台任务；阶段回复与最终回复都归属原始 turn，问答与审批在阶段之间保持可答。每个 `task_notification` 都欠模型一次唤醒结果：多个任务一起完成时 CLI 先发 `num_turns: 0` 的空 result，最后一个 result 才带回复，所以结束条件是"没有后台任务且没有未消费的唤醒结果"，不是任务集合为空。`ambient: true` 的任务（会话级 watcher）不算本轮工作。等待上限由 `CLEO_CLAUDE_BACKGROUND_WAIT_SECONDS` 控制（默认 600 秒，按帧间静默计时）：超时把本轮记为 `failed` 并附原因（阶段回复仍在时间线里，但最终回复没有到）；`0` 是明确的不等待，返回阶段回复为 `completed`。超时、等待期间取消、或唤醒轮次开始后流在 result 之前结束，都会断开这条流并在下一次 prompt 以原生 session 重连，避免迟到的唤醒回复串入后续用户轮次；流提前结束按错误处理，不沿用上一阶段的 result。

UI 样式入口是 `ui/src/index.css`，它按顺序 `@import` `ui/src/styles/` 下的模块：`tokens.css` 定义颜色、字号、圆角、阴影等设计变量，`base.css` 是全局重置，`legacy-helpers.css` 保留旧的辅助类，`shell.css` / `sidebar.css` / `conversation.css` / `composer.css` / `inspector.css` 分别对应窗口框架、侧栏、对话、输入框和检查器，`memory.css`、`settings.css`、`inspector-panels.css` 承载各面板，`overlays.css` 负责弹窗、命令面板和提示，`responsive.css`、`theme.css` 与 `motion.css` 收尾。自带样式的组件把 CSS 放在组件旁边并自行导入，例如 `components/runtime-picker.css`、`context-meter.css`、`timeline.css`。新面板沿用 `--font-ui` 与 `--font-code` 和统一字号变量，颜色只引用 tokens，不自行写死色值。

对话正文、思考过程和文件预览里的 Markdown 都经 `remark-math` + `rehype-katex` 渲染数学公式：渲染前经 `ui/src/markdown-math.ts` 归一化：`\(` `\)` 转为 `$...$`，`\[` `\]` 转为 `$$...$$`，代码块与行内代码不处理；位于词首且紧跟数字的 `$`（如 `$5`）视为货币并转义。KaTeX 的样式与字体随 Vite 打包进 `dist/assets`，满足 CSP 的 `font-src 'self'`；公式语法错误时按原文显示，不中断渲染。

开发任务的运行方式由 `RuntimePicker` 选择：模型控件显示「harness · 模型」，菜单先列当前 harness 的模型，标题回到 harness 列表；菜单打开时逐个检查 harness，未通过的仍列出并标为未连接。思考深度是独立的控件，快速模式和恢复默认在它的菜单里。子任务路由只在设置里开关，新任务跟随该设置，不再保存自己的模式。

发送按钮旁的圆环由 `ContextMeter` 绘制：占用是最近一次请求放进窗口的输入除以 harness 上报的窗口，所有 harness 同一口径；没有窗口就不画圆环。点开面板时通过 `get_harness_usage` 读取 Codex 或 Claude 账号的用量窗口，读数复用一分钟，读不到的行不显示（[ADR 0011](adr/0011-one-context-measure-and-on-demand-account-usage.md)）。

界面文案只保留标签和状态：解释、安抚和留余地的句子不写进界面；破坏性操作的确认、授权同意文本和真实错误保留。

侧栏线程卡片显示该会话使用的 harness：开发任务显示编码 harness（Codex / Claude / ACP 客户端名），对话显示模型名，数据来自线程的 `runtime.provider` / `runtime.model`。回复完成时若用户没有停留在该线程（或窗口不在前台），线程记为未读：卡片加粗并显示"新回复"，Renderer 通过 `cleoWindow.setBadge(count, overlayPng)` 把未读数交给主进程，macOS / Linux 用 `app.setBadgeCount`，Windows 用 `setOverlayIcon` 叠加 Renderer 绘制的数字；打开线程或窗口回到前台即视为已读，归零时恢复原图标。未读状态只保存在内存中，不写入会话。

`npm --prefix ui run smoke:history` 在系统临时目录构建并清理独立测试应用，覆盖万条记录翻页、虚拟列表、滚动锚点、提问和过程折叠。设置 `CLEO_SMOKE_REGRESSION=1` 可同时运行原有桌面和审批 smoke；设置 `TEMP` / `TMP` 可将全部临时内容集中到指定测试目录。

## 配置开发环境

### 增量 compact 缓存

每轮保存只缓冲新增记录，`compact.json` 使用 v3 的 `batches` 数组和尾部元数据；
追加时保留旧批次字节，不创建 compact 增量表或 delta 文件。读取入口还原为原有 v2
逻辑记录顺序，也能读取旧 v2 文件。哈希仍是完整原始事件数组的 canonical JSON SHA-256，
活跃进程缓存计算状态；冷启动、编辑回退、跨批工具关联和外部修改会校验或重建。
搜索索引沿用现有 SQLite 表，普通记录和补充片段分开保存，按需组成原有逻辑 chunk。

内存仅保留有数量上限的会话游标、统计、哈希及 ID 缓存，本轮正文在提交后释放。
compact 原地追加由跨进程文件锁保护；写入中断时可重建派生缓存，原始日志不会被截断。
正常回合不再预先生成无人读取的 context 快照；实际 harness 交接仍生成并严格验证快照。

旧版本不认识 v3 缓存。降级前先关闭 Cleo，使用新版 Python 环境和相同 `CLEO_HOME`
导出所需会话（或遍历全部会话）；这一步会生成完整 v2 文件及旧式搜索索引，仅在显式降级时执行：

```python
from cleo.config.settings import settings
from cleo.sessions.store import SessionStore

store = SessionStore(settings.MEMORY_DIR, settings.SESSION_INDEX_PATH)
for session in store.list_sessions():
    store.export_legacy_compact(session["id"])
```

导出不修改原始对话；新版下次更新该会话时可以重新建立 v3 缓存。相关回归位于
`tests/sessions/test_incremental_compact.py`、`test_compact_downgrade.py` 和
`tests/memory/test_compact_file.py`、`test_incremental_chunks.py`。

从模板创建私有配置：

```powershell
Copy-Item cleo\config\templates\cleo.example.json config\cleo.json
Copy-Item cleo\config\templates\harnesses.example.json config\harnesses.json
```

不要在测试 fixture、日志或 commit 中写入真实 API Key。单元测试应优先注入临时路径、fake provider 和最小事件，不依赖用户的本地配置或登录状态。

## 验证矩阵

### Python

```powershell
ruff check cleo tests
pytest -q
```

修改单个 subsystem 时先运行对应测试，例如：

```powershell
pytest -q tests\sessions
pytest -q tests\memory
pytest -q tests\desktop
pytest -q tests\integrations
```

### Desktop

```powershell
Set-Location ui
npm run typecheck
npm run test:backend
npm run smoke
```

- `typecheck`：TypeScript project build check。
- `test:backend`：Electron backend/updater 的 Node 单元测试。
- `smoke`：使用确定性 mock 验证 renderer 主流程。
- `smoke:real`：验证源码模式的真实 JSONL IPC。
- `smoke:packaged`：验证带独立 Python runtime 的最终发布包。
- `smoke:approvals`：隔离的 mock 窗口验证浏览器确认、拒绝、取消与连续停止后重发。
- `smoke:uiux`：运行中与折叠后的回合、运行方式菜单、圆环面板等界面回归。
- `smoke:layout`、`smoke:inspector`：窄窗口与检查器的布局。

在 Windows 上从 PowerShell 运行这些命令；smoke 需要带 Cleo 依赖的 Python，可用 `CLEO_PYTHON` / `CLEO_TEST_PYTHON` 指向仓库的 `.venv`。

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

`pyproject.toml` 是 Python 直接依赖入口，保留最低版本，不限制旧的上限。
`ui/package.json` 和 `ui/runtime/package.json` 中的应用依赖跟随 npm 的 `latest` 稳定版标签。
运行工具中的 npm 保留 11.x，以兼容内置 Node 24；Python/Node 本身仍使用发布流程指定的运行时。
Codex Python SDK 使用官方配套的 `openai-codex-cli-bin`；桌面版通过 `CLEO_CODEX_BIN` 选择同一 Python 环境里的配套 CLI，启动和更新时校验 SDK、CLI 包及可执行文件版本一致。这是 Codex CLI 的唯一分发来源：`ui/runtime/package.json` 不再声明 `@openai/codex`（它曾在每套运行环境里多放一份约 0.4 GiB、内容相同的 `codex.exe`），`scripts/release_dependencies.py` 发现打包的 `browser/node_modules` 或 runtime lock 里出现它时拒绝生成依赖收据。后端 PATH 上的 `browser/node_modules/.bin` 只为 `agent-browser` 服务；SDK 自身按 `CodexConfig.codex_bin` 或 `codex_cli_bin.bundled_codex_path()` 解析二进制，从不查 PATH。

`requirements.txt` 是带平台条件的跨平台 Python 精确锁文件；两个 `package-lock.json` 记录对应的 npm 解析结果。这些文件由更新命令生成，不应手工编辑。仓库忽略的 `uv.lock` 仅供本地使用。更新命令检测到已有 `.venv` 时，会自动通过 `uv sync --upgrade --extra dev --prerelease=disallow` 刷新本地锁文件并升级开发依赖，需要安装 `uv`。没有 `.venv` 的 CI 环境不会创建它；`--check` 不修改环境。最低版本约束仍表示兼容性要求，锁文件记录最新稳定且兼容的解析结果。

更新 Python 和两个 npm 锁文件（需要 Node/npm 和 `uv`；Python 依赖由本机 `uv` 解析）：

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

开发时可按修改范围运行 Python、Node 功能测试；发布只要求编译、原生打包、包完整性和基本启动检查，并检查锁文件变化。桌面构建默认先运行相同更新流程。CI 的独立 `dependencies` job 每次解析最新稳定且相互兼容的依赖，将三个锁文件保存为 `dependency-locks` artifact；解析时要求四个平台的 SDK 原生二进制包可用；如果上游尚未提供某个平台的新版本，会自动为该平台选择最新可用版本，并写入条件表达式，不在脚本里固定版本。四个平台下载同一份结果后按平台条件安装、打包和验证基本启动。解析失败会阻止构建，不会退回仓库里的旧锁文件。打包传入 `--locked-dependencies`（Windows 为 `-LockedDependencies`）只用于复用本次解析的版本，避免不同平台打包时再次解析导致漂移。

每个安装包的 `resources/dependencies.json` 记录实际安装的 Python 包和工具版本，以及三个锁文件的 SHA-256。构建时校验 Codex SDK、配套 CLI、Claude SDK 和浏览器工具与解析结果一致；发布时再次核对四个平台的依赖记录与同一构建的 `dependency-locks` artifact。稳定版发布成功后，发布流程把这三个已验证的锁文件同步回默认分支。Python 3.12、Node 24 和 npm 11.x 是当前支持的运行环境；应用依赖在这些兼容约束下更新，Python 预发布包不参与自动解析。`requires-python` 限定为 `>=3.12,<3.13`，`tool.uv.environments` 将跨平台解析限定在 Python 3.12 的四个桌面目标；支持新的 Python 次版本前需完成验证并更新这两处范围。

启动时，Cleo 从当前程序版本对应的独立 `runtimes/` 目录选择已经验证的 Python/工具运行时；导入或 Codex 版本检查失败会回到随应用打包的版本。启动后及持续运行期间每 24 小时自动检查依赖更新，通过验证后下次启动生效；失败保留当前运行版本。依赖更新与整包更新独立。

安装版每六小时检查正式发布，下载和安装都需要用户操作。更新检查与版本切换共用 `ReleaseDownloads`：按用户配置目录、平台、版本和 SHA-256 隔离缓存；包完整校验后才可解压。同一个包的并发请求共享下载，旧缓存经过校验后可复用。下载完成不会在下次启动时自行安装。Linux `.deb` 的系统安装仍由包管理器维护。

## 桌面发布

实验版独立编号，例如 GitHub 标签 `alpha-0.0.1`、发布名称 `Cleo α 0.0.1（实验版）`，包内版本为 `0.0.1-alpha`。必须标记为 Pre-release，不成为 Latest。安装版使用独立的 `Cleo Alpha` 配置及数据目录；显式设置的 `CLEO_HOME` 和 `--user-data-dir` 仍优先。正式版继续使用 `v` 标签及原来的目录。Linux 包管理版本用 `0.0.1~alpha`，保证排序低于同号稳定版。

macOS/Linux 的原生构建、安装格式、签名边界与四目标 CI 见[平台支持](PLATFORMS.md)。
`npm run package:portable` 会按当前操作系统选择构建器；下面保留 Windows 发布步骤。

从 `ui/` 运行：

```powershell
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

发布前至少执行：

```powershell
Set-Location ui
npm run typecheck
npm run test:backend
npm run smoke
npm run package:portable
npm run smoke:packaged
```

安装当前本地产物：

```powershell
Set-Location ..
.\scripts\download.ps1 -PackagePath .\release\Cleo-windows-x64.zip -Launch
```

下载器会校验 checksum 并原子替换程序目录。自动更新依赖 GitHub Release 中同时存在 ZIP、SHA256 和 `release.json`，三者版本与内容必须一致。

v0.4 起，桌面“重启并安装”通过 `ProgramUpdates` 协调版本切换（`ProgramVersions`），复用已校验的安装包，不再另行下载。更新窗口立即进入准备状态，校验/解压与重启阶段均保持互斥，重复点击合并为一次操作。有任务在运行时，正式版切换会被拒绝；状态中有旧版本留下的未完成本地修改或未保存候选构建时同样拒绝，并提示回到那个版本处理。

新程序保留在用户配置目录的控制目录（`userData/evolution/builds`，目录名是磁盘格式，见 [ADR 0009](adr/0009-remove-local-evolution.md)）。控制器就绪后原程序退出；控制器持有单实例锁，记录可恢复交易、归档旧版本留下的源码工作区，再启动所选版本。健康确认完成交易；失败恢复原程序和归档，聊天、记忆与配置始终保留。退出应用会等待下载和解包子进程停止。

桌面不再内置原地替换安装器：`DesktopUpdater.install()` 只把已校验的下载交给版本切换，`scripts/download.ps1` 仅用于源码目录的手动安装。正式版本健康启动后，`launcher-refresh.mjs` 会把 `%LOCALAPPDATA%\Programs\Cleo` 的启动器整体替换为当前运行的构建（保留 Inno 卸载程序），并更新卸载项的 DisplayVersion；Windows 文件锁会记入 `state.json` 的 `launcherRefresh`，下次健康启动重试。`program-updates.test.mjs` 验证真实下载、版本管理与交易组合，`smoke-program-updates.mjs` 验证界面的忙碌和失败重试。

## 变更契约

### Session 或 memory

- `events.jsonl` 继续保持 append-only，并先写事实源再更新派生投影。
- 事件必须携带正确的 space/project/session 绑定和递增 seq。
- compact 必须校验 source hash、scope 与最后 seq。
- DreamAgent evidence 必须引用当前 validated compact 中存在的 event ID。
- 失败不得推进 consolidation 完成状态。

### Harness provider

- 在 provider adapter 内把原生事件翻译成 canonical event。
- 通用 `AgentAdapter` 只新增所有 provider 真正共有的能力。
- provider-specific 历史、模型、usage 或 thread 操作放在可选 control plane。
- cancel、close 和进程退出路径必须有测试，不把断连解释成成功。

### Desktop 协议

- Python backend 的 stdout 只输出 JSONL 协议消息；诊断写 stderr。
- API Key 的读取 DTO 只暴露 `hasApiKey`，不返回原值。
- Renderer 只依赖 preload 暴露的 `CleoClient`，不直接使用 Node 或文件系统。
- 新增事件类型时同步更新 Python projection、TypeScript types 和 smoke fixture。

### 用户可见行为

命令、配置、默认权限、安装路径、数据布局或限制发生变化时，同步更新：

- 根目录中英文 README；
- 对应 `docs/` 专题；
- 配置模板或 `ui/README.md`；
- 面向该行为的测试。

## 提交前完成条件

- 变更只触及完成当前目标所需的文件。
- focused test、完整 pytest、Ruff 与相关 Desktop check 全部通过，或已记录环境限制。
- `git diff --check` 通过，最终 diff 没有 secret、本地状态、生成缓存或意外格式化。
- 新行为有最小回归测试，文档与实现一致。
- 没有把规划能力描述为已经交付。
