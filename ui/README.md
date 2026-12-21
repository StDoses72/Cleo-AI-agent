# 桌面端

[文档首页](../docs/README.md) · [架构](../docs/development/architecture.md) · [开发指南](../docs/development/README.md)

Cleo Desktop 使用 Electron、React、TypeScript 和 Vite。React 负责呈现任务与交互，Electron 管理本机窗口和后端进程，Python 服务管理任务、会话和客户端。

## 子系统边界

```text
React renderer
    │ CleoClient
    ▼
preload.cjs (contextBridge)
    │ Electron IPC
    ▼
bootstrap.mjs → main.mjs / backend.mjs
    │ JSONL over stdio
    ▼
python -m cleo.desktop.server
    │
    └── DesktopService
        ├── SessionStore / Runtime / TimelineIndex
        └── AgentSystem → AgentAdapter → SDK / ACP
```

- `src/`：产品 UI、React hooks、类型和 `CleoClient` 抽象。
- `electron/preload.cjs`：向 renderer 暴露最小 IPC API；保持 context isolation。
- `electron/backend.mjs`：启动 Python、关联 request/response/event，并管理 shutdown。
- `electron/bootstrap.mjs`：入口（`package.json` 的 `main`）。安装版在加载界面和后端之前先选定要运行的程序版本，或进入恢复窗口；源码运行和演示模式直接加载 `main.mjs`。
- `electron/main.mjs`：窗口、菜单、数据根目录、backend 与 updater 生命周期。
- `electron/updater.mjs`：读取 release manifest、下载并校验 SHA-256，再把校验过的下载交给版本切换；Cleo 不原地替换自己。
- `electron/program-*.mjs`、`dependencies.mjs`：程序版本库、版本切换与恢复、在线运行环境，见[程序版本库](../docs/development/version-store.md)。
- `electron/computer/`：电脑使用的 broker、内置浏览器、浏览器扩展与本机桥接，见[电脑使用](../docs/guide/computer-use.md)。
- `scripts/` 与 `tests/`：mock、real backend 与 packaged app 的 smoke test，以及 Node 单元测试。

Renderer 不应直接读取文件、环境变量或 API Key。Python 配置读取 DTO 只返回 `hasApiKey`；更新密钥时通过写入命令发送，之后不得再次回传原值。

## 界面与组件

用户操作见[使用指南](../docs/README.md)，这里列出对应的实现。

| 界面 | 实现 |
| --- | --- |
| 客户端、模型、思考深度和速度 | `src/components/RuntimePicker.tsx`，连接提示在 `src/task-clients.ts` |
| 切换客户端 | `src/harness-handoff.ts` 分别保存当前运行方式和下一轮的选择，发送消息时生效 |
| 编辑旧消息 | 调用 `rewind_thread` 回到该消息之前，再发送新文本 |
| 消息队列 | 回合正常结束后自动发送；停止或失败时保留 |
| 蜂群卡片 | `SubtaskList`，位置由 `swarm-anchors.ts` 决定 |
| 上下文圆环 | `ContextMeter`，客户端上报窗口大小时显示，账号额度在打开时读取 |
| 回合过程 | 运行中思考写成正文，每段工具调用收成一行；回合结束后折叠为摘要 |

界面文案只写标签和状态，中英文词条在 `electron/locales.json`。

## 源码运行

按[源码步骤](../docs/guide/getting-started.md#从源码运行)准备 Python 3.12 环境和两份配置。下列命令从仓库根目录开始。

```powershell
Set-Location ui
npm ci
npm start
```

`npm start` 先运行 TypeScript/Vite build，再启动 Electron。开发模式使用当前源码 checkout 的 Python 环境与本地 Cleo 数据根目录。

如果 Python backend 无法启动，先在仓库根目录验证：

```powershell
python -m cleo.desktop.server
```

这条命令会进入 JSONL stdio 协议等待状态，手工检查后可用 Ctrl+C 退出。

## Client 适配层

`src/services/cleoClient.ts` 定义 renderer 所需的产品能力：bootstrap、thread/project 操作、stream turn、slash command、configuration 与 update。当前实现包括：

- `ipcCleoClient.ts`：生产 Electron IPC。
- `mockCleoClient.ts` 与 `mockData.ts`：确定性 smoke/test 数据，也是演示模式（`CLEO_DESKTOP_MOCK=1`，或直接用浏览器打开 Vite 页面）的数据来源。
- `ipcWorkflows.ts` 与 `mockWorkflows.ts`：工作流库与运行的 IPC 实现和 mock。
- `ipcGitHub.ts` 与 `mockGitHub.ts`：Pull requests 页和 Issues 页的 IPC 实现和 mock，契约在 `github-types.ts`（`CleoClient.github`）。生产实现经 git 通道（`electron/github.mjs`）用本机已登录的 `gh` 读取项目文件夹对应的 github.com 仓库：打开的条目最多 100 条，已合并、已关闭的各取最近更新的 50 条，标签页上的数字是 GitHub 的总数。Issue 与由它开始的对话的对应关系只存在本机（`localStorage`）。
- `ipcUsage.ts` 与 `mockUsage.ts`：用量仪表盘的 IPC 实现和 mock，契约在 `usage-types.ts`（`CleoClient.usage`）。生产实现读后端的 `load_usage_report`，口径见[用量](../docs/guide/usage.md)。
- `CleoClient.github` 与 `CleoClient.usage` 是可选部分，有实现时侧栏底部显示对应入口。
- `localConfigClient.ts`：本地配置预览（设置了 `CLEO_PREVIEW_PYTHON` 的 Vite 开发服务）使用的设置读写。

新增 renderer 功能时先扩展稳定的 client/type 契约，再实现 IPC 与 Python command。不要让组件按运行环境分支或绕过 client 直接访问 backend。

## 协议约束

- Python stdout 只允许完整的一行一个 JSON 对象；日志和 traceback 写 stderr。
- 每个 request 必须有可关联的完成、错误或取消结果。
- 流式 UI 更新使用 event，不把 token delta 直接写入持久化 session。
- 支持托盘的平台关闭主窗口后保留应用和后端。应用退出、后端崩溃或更新重启时清理子进程。
- 新字段要同时更新 Python projection、TypeScript types、client 实现与 mock fixture。
- Secret 字段不能进入 bootstrap、日志、event、错误文本或 updater metadata。

## 验证

以下 npm 命令在 `ui/` 目录运行。客户端菜单专项测试用 `node tests/task-clients.smoke.mjs`，覆盖连接状态、手填模型 ID、审批提示和设置说明。

```powershell
npm run typecheck
npm run test:backend
npm run test:context
npm run test:versions
npm run smoke
npm run smoke:inspector
npm run smoke:uiux
npm run smoke:layout
npm run smoke:real
npm run smoke:packaged
```

| 命令 | 验证内容 |
| --- | --- |
| `typecheck` | TypeScript project 与 renderer build contract |
| `test:backend` | backend 进程管理和 updater 单元测试 |
| `smoke` | 确定性 mock 下的主要界面流程 |
| `smoke:inspector` | 普通/窄窗口中的 diff、历史文件列表与终端独立滚动，长内容不撑宽侧栏 |
| `smoke:uiux` | 运行中与折叠后的回合、运行方式菜单、圆环面板等界面回归 |
| `smoke:layout` | 窄窗口下各面板不溢出、不换行 |
| `smoke:real` | 源码模式真实 Python JSONL IPC |
| `smoke:packaged` | 最终独立 runtime、路径和应用启动 |

需要 Python 的 smoke 可用 `CLEO_PYTHON` / `CLEO_TEST_PYTHON` 指向虚拟环境里的 Python 解释器。`test:versions`（程序版本库、切换与在线运行环境）和 `test:context`（harness 切换与交接）是独立的单元测试组，不包含在 `test:backend` 中。其余专项 smoke（`smoke:swarm`、`smoke:workflows`、`smoke:github`、`smoke:routing`、`smoke:computer`，以及权限、项目、steering、计时、更新设置等）见 `package.json` 的 `scripts`。

`smoke:packaged` 按平台查找 `release/Cleo` 或 `release/Cleo.app`，也可用 `CLEO_EXECUTABLE` 指定安装后的程序。涉及 Python protocol、数据目录、preload 或 package layout 的改动必须运行 real/packaged smoke。

## 构建

`npm run package:portable` 在 `release/` 下生成当前平台的程序包。选项、安装器和发布步骤见[构建与发布](../docs/development/releasing.md)。

## 贡献检查清单

- UI 能力通过 `CleoClient` 表达，没有 Node/文件系统泄漏到 renderer。
- Python stdout 保持纯 JSONL，异常和取消都可关联到 request。
- API Key 只写不读，所有响应和 fixture 都不含 secret。
- mock、real 和 packaged 三种模式使用相同产品语义。
- `npm run typecheck`、`npm run test:backend` 和相关 smoke 通过。
- 用户可见行为同步更新根 README 与对应 `docs/` 页面。

产品总览见[根 README](../README.zh-CN.md)，核心架构见[架构文档](../docs/development/architecture.md)，发布流程见[构建与发布](../docs/development/releasing.md)。
