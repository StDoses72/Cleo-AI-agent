<div align="center">

<img src="ui/public/cleo-256.png" alt="Cleo" width="88">

# Cleo

**所有 agent，一个工作区。**

在同一个桌面应用里运行 Codex、Claude Code、Gemini 和 ACP agent，<br>
共用会话、记忆、工作流和蜂群协作。

[![Release](https://img.shields.io/github/v/release/StDoses72/Cleo-AI-agent?label=release&color=222225)](https://github.com/StDoses72/Cleo-AI-agent/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-222225)](docs/PLATFORMS.md)
[![License](https://img.shields.io/github/license/StDoses72/Cleo-AI-agent?color=222225)](LICENSE)

[**下载**](https://stdoses72.github.io/Cleo-AI-agent/) · [文档中心](docs/README.md) · [架构说明](docs/ARCHITECTURE.md) · [版本发布](https://github.com/StDoses72/Cleo-AI-agent/releases) · [English](README.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/task-dark-zh.png">
  <img src="docs/assets/readme/task-light-zh.png" alt="Cleo 中的一个开发任务：对话、委派给 Claude 和 Codex 的两个子任务，以及旁边带提交、推送和创建 PR 的 diff" width="100%">
</picture>

<p align="center"><sub>截图来自 Cleo 的演示模式，内容为示例数据；明暗随你的 GitHub 主题切换。</sub></p>

> 当前版本：[v0.16.1](https://github.com/StDoses72/Cleo-AI-agent/releases/tag/v0.16.1) · [下载桌面版](https://stdoses72.github.io/Cleo-AI-agent/)

## 为什么用 Cleo

每个代码 agent 都有自己的历史、权限和项目上下文，通用助手对它们一无所知。Cleo 是架在你已有 agent 之上的一层产品：

- **一个工作区**：开发任务和通用对话共用一条侧栏和一个搜索。
- **你的 harness，你的账号**：Cleo 驱动原生的 Codex、Claude 和 Gemini 客户端，沿用它们已有的登录和会话目录。没有 Cleo 账号，也没有托管服务。
- **agent 之间能协作**：一个任务可以中途换 harness 并保留历史，可以把子任务委派给另一个 harness，也可以按工作流运行，每一步是一个独立的 agent。
- **本地、可审计**：会话、记忆、配置和工具日志都是你机器上的文件。

## 功能

### 所有 harness，一个输入框

在同一个菜单里先选 harness，再选它的模型。思考深度、速度和权限在旁边，按对话保存。没有安装或没有登录的 harness 仍在列表里，标为未连接。

| Harness | 接入方式 |
| --- | --- |
| **Codex** | Codex SDK 与 CLI。共用原生登录、配置和会话（`CODEX_HOME` 或 `~/.codex`）。 |
| **Claude Code** | Claude Agent SDK。共用原生登录、配置和会话（`CLAUDE_CONFIG_DIR` 或 `~/.claude`）。 |
| **Gemini** | Google AI Pro / Ultra 订阅走 Antigravity CLI，API Key 或 Google Cloud 走 Antigravity SDK。 |
| **ACP agent** | 内置 OpenCode、Gemini CLI、Copilot 和 Grok 预设。其他支持 Agent Client Protocol 的 agent 在 `harnesses.json` 中添加。 |

通用对话使用你配置的任意模型：API provider，或通过官方 CLI 登录的订阅。

### 任务中途换 harness

在开发任务里选另一个 harness，等当前回合结束后，它从下一条消息开始接手。接手时拿到一份此前对话的简报：最近 8 轮的请求和回复原文、工具调用及其结果，以及更早请求的目录；其余细节通过只读的 MCP 服务回查原始记录。只有最近一次切换之后发出的消息可以编辑。

### 蜂群协作

在开发对话里试试 `/swarm 检查这次改动可能引入的回归和漏掉的测试`。规划者可以把复杂的分支再拆成子蜂群，执行者各自完成分工，最后由独立的验证者核对结果。

你可以为整个团队指定 harness 和模型，也可以让规划者参考你的偏好与本地 [Artificial Analysis 评测](docs/benchmark-routing.md)选模型。在右侧[蜂群看板](docs/swarm.md)里逐层查看分工、打开子会话、重试未完成的任务，或把这次分工保存为可编辑的工作流。

### 工作流

工作流是一张由步骤组成的图，每一步由你指定的 agent 执行。可以在画布上画，也可以在开发对话里输入 `/create-workflow` 并描述需求；草稿保存前可以修改。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/workflow-canvas-dark-zh.png">
  <img src="docs/assets/readme/workflow-canvas-light-zh.png" alt="工作流画布：规划、反驳、执行、验收四个步骤，带最多三轮的评审循环，以及其中一步的 harness、模型、思考深度和速度" width="100%">
</picture>

- 步骤可以顺序、并行、限轮评审循环，或按清单逐项执行。
- 每一步单独选择 harness、模型、思考深度和速度，也可以跟随对话。
- 评审步骤通过结构化工具交回「通过」或「打回」，回复正文里的文字不会改变流程走向。

从工作流页运行，或输入 `/workflow <id> <任务>`。运行发生在启动它的对话里：每一步都是一段可以打开的会话，批准请求出现在这段对话中，失败后从失败的那一步重试。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/workflow-run-dark-zh.png">
  <img src="docs/assets/readme/workflow-run-light-zh.png" alt="一次完成的工作流运行：Codex 和 Claude 上的三个评审并行，一个汇总者，结果显示在对话旁边" width="100%">
</picture>

详见[工作流指南](docs/workflows.md)。

### 读得懂的记忆

偏好按项目保存为 Markdown，每次变更都记入内嵌的 Git 历史。每个回合都会显示 agent 拿到了哪些偏好。工作事实不会被总结进记忆：agent 通过 Cleo 的记忆 MCP 服务回查原始会话，可以跨项目。后台整理默认关闭。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/memory-dark-zh.png">
    <img src="docs/assets/readme/memory-light-zh.png" alt="一条带附件的消息，以及这个回合开始前提供给 agent 的两条已保存偏好" width="640">
  </picture>
</p>

### 审查与提交

「变更」页保存每个回合和当前工作区的 diff。在行上写评论并汇总成一条消息发给 agent，撤销单个文件或一段改动，然后提交、推送、创建 PR（经 GitHub CLI），都不用离开对话。任务也可以放进独立的 Git worktree。

侧栏底部可以打开项目所在仓库的 Pull requests 和 Issues，经你已登录的 GitHub CLI 读取。打开的 PR 按下一步分组：需要你评审、需要你处理、可以合并、等待评审；Issue 按状态和标签筛选。两者都能交给一个新任务，首条消息已经写好；Issue 上会显示由它开始的对话和关闭它的 PR。

### 电脑使用

AI 按任务选择目标：按会话隔离的内置浏览器，经 Cleo 扩展操作的你自己的 Chrome / Edge（后台标签页、按站点批准），或本机 Windows 桌面。详见[电脑使用](docs/computer-use.md)。

### 其他细节

- **上下文与用量**：发送按钮旁的圆环对所有 harness 用同一口径计算上下文占用。点开可看 Codex 或 Claude 账号的用量窗口和重置时间。侧栏底部的用量窗口按任务台账汇总最近 7、30 或 90 天的消耗：每日 token、按模型和按任务的分布，价格已知时附参考费用。
- **排队与 Steer**：回合运行期间发送的消息先进入队列。可以 Steer 进当前回合，也可以等它作为下一条发送。
- **编辑即回退**：编辑之前的消息，对话回到那一刻并重新发送。
- **共享 Codex 会话**：空闲时 Cleo 会释放 Codex 会话，Codex 应用或 CLI 可以接着同一个线程继续。
- **本机 skills**：在 Claude 或 Codex 任务里输入 `/`，搜索并调用本机的 skill。
- **可回退的更新**：新版本启动失败时回到上一个版本。更新确认成功后只保留当前版本，历史版本可以重新下载，恢复入口始终可用。
- **简体中文与英文**界面，浅色与深色主题。

## 安装

打开 **[Cleo 官网](https://stdoses72.github.io/Cleo-AI-agent/)**，页面按浏览器报告的系统给出对应的安装器，并列出其余平台。

| 平台 | 安装器 |
| --- | --- |
| macOS，Apple 芯片 | [Cleo-macos-arm64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-arm64.pkg) |
| macOS，Intel | [Cleo-macos-x64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-x64.pkg) |
| Windows x64 | [Cleo-windows-x64-setup.exe](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-windows-x64-setup.exe) |
| Debian / Ubuntu x64 | [Cleo-linux-x64.deb](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-linux-x64.deb) |

安装器下载主程序和一组经过测试的依赖，校验后才首次启动。macOS 包采用开发签名，尚未通过 Apple 公证。带 SHA-256 校验的下载脚本、数据位置和签名细节见[平台与安装](docs/PLATFORMS.md)。

首次启动后：

1. 打开「设置 → 模型连接」，新增一个连接：带 Key 的 API provider，或通过 CLI 登录的订阅。
2. 做开发任务时，在输入框里选择文件夹和 harness。Codex 与 Claude 沿用各自客户端已有的登录。

API Key 只写入本地配置，桌面读取接口不会回传明文。接下来请看[快速开始](docs/GETTING_STARTED.md)。

## 从源码运行

需要 Python 3.12 和 Node.js（CI 使用 24）。

macOS 与 Linux：

```bash
git clone https://github.com/StDoses72/Cleo-AI-agent.git
cd Cleo-AI-agent
python3.12 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
mkdir -p config
cp cleo/config/templates/cleo.example.json config/cleo.json
cp cleo/config/templates/harnesses.example.json config/harnesses.json
cd ui && npm install && npm start
```

Windows PowerShell：

```powershell
git clone https://github.com/StDoses72/Cleo-AI-agent.git
Set-Location Cleo-AI-agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".[dev]"
New-Item -ItemType Directory -Force config | Out-Null
Copy-Item cleo\config\templates\cleo.example.json config\cleo.json
Copy-Item cleo\config\templates\harnesses.example.json config\harnesses.json
Set-Location ui; npm install; npm start
```

启动前在 `config/cleo.json` 中至少填写一个可用的模型 profile。`npm start` 构建界面并启动 Electron，由它从源码目录启动 Python 后端（`python -m cleo.desktop.server`）。保持虚拟环境处于激活状态，或用 `CLEO_PYTHON` 指向它的解释器。对话 agent 的浏览器工具另需 `npm install -g agent-browser@0.33.1`。

Cleo 不提供终端 CLI，后端只通过桌面端和 MCP 入口使用。

## 系统如何工作

```mermaid
flowchart TB
  UI["Cleo Desktop<br/>Electron · React"] -- "JSONL over stdio" --> SVC["桌面服务<br/>Python，运行在本机"]
  SVC --> CHAT["对话 agent<br/>Deep Agents + 你配置的模型"]
  SVC --> WF["工作流编排器<br/>每一步一段子会话"]
  SVC --> RT["蜂群协作<br/>规划者、执行者与验证者"]
  SVC --> AD["Harness 适配器"]
  WF --> AD
  RT --> AD
  AD --> H["Codex · Claude · Antigravity SDK · ACP agent"]
  CHAT --> ST[("会话存储<br/>events.jsonl + 可重建索引")]
  AD --> ST
  ST --> DR["DreamAgent<br/>记忆整理"]
  DR --> MEM["项目偏好<br/>Markdown + 内嵌 Git"]
```

四条边界定义了整个系统：

1. `events.jsonl` 是会话事实源；manifest、compact、SQLite 和 Markdown 都是可以重建的投影。
2. 每条 session 与 memory 数据都属于 `space + project + session_id`。
3. provider 原生事件先转换成 Cleo canonical event 再存储。
4. 自动记忆不会修改 `AGENTS.md`、授予权限或创建 skill。

Harness 通过 Cleo 为它们启动的 MCP 服务使用记忆、蜂群、工作流和电脑使用工具。其中两个同时安装为命令，供其他客户端使用：

| 命令 | 工具 |
| --- | --- |
| `cleo-codex-mcp` | `codex` 与 `codex-reply`：运行并继续一个 Codex 回合 |
| `cleo-memory-mcp` | 只读检索 Cleo 的会话和项目偏好 |

组件和数据流见[架构说明](docs/ARCHITECTURE.md)，每条边界为什么这样划见[架构决策记录](docs/adr/README.md)。

## 数据、隐私与安全边界

local-first 不等于离线：

- 配置、会话、记忆、runtime state 和工具审计保存在本机。
- prompt、附件和工具上下文会发送给你选择的模型或 harness provider，受该服务的政策约束。
- 浏览器工具可以访问网络；默认拒绝 localhost、局域网、链路本地和云 metadata 地址。
- shell 工具与 coding harness 能运行命令、修改文件，范围取决于 `cleo.json`、`harnesses.json` 和 provider 自身的 sandbox/approval 设置。
- `config/cleo.json` 包含 API Key，不要提交或共享。

部署前请阅读[配置与安全边界](docs/CONFIGURATION.md)。

## 仓库结构

```text
Cleo-AI-agent/
├── cleo/        Python 后端：agent、桌面服务、会话、记忆、harness、蜂群、工作流
├── ui/          Electron + React 桌面客户端
├── download/    Cleo 官网与下载脚本（GitHub Pages）
├── docs/        使用指南、架构、决策记录与发布说明
├── scripts/     依赖、发布、安装器与维护脚本
├── skills/      随 Cleo 提供的 skills
├── memory/      记忆策略；本地记忆数据不进 Git
├── config/      本地配置，由你创建，不进 Git
└── tests/       按生产模块组织的测试
```

## 文档导航

| 我想 | 阅读 |
| --- | --- |
| 安装并发出第一条任务 | [快速开始](docs/GETTING_STARTED.md) · [平台与安装](docs/PLATFORMS.md) |
| 配置模型、harness 与边界 | [配置与安全边界](docs/CONFIGURATION.md) · [订阅登录与 DreamAgent](docs/SUBSCRIPTION_CHAT.md) |
| 组织多位智能体协作、复用分工 | [蜂群协作](docs/swarm.md) · [工作流](docs/workflows.md) |
| 配置模型参考、电脑使用和 skills | [蜂群模型选择](docs/benchmark-routing.md) · [电脑使用](docs/computer-use.md) · [本地 skills](docs/local-skills.md) |
| 更新、切换版本与恢复 | [程序版本与恢复](docs/program-versions.md) |
| 理解系统 | [架构说明](docs/ARCHITECTURE.md) · [双向记忆读取](docs/MEMORY_READING.md) · [架构决策记录](docs/adr/README.md) |
| 参与开发 | [开发与发布](docs/DEVELOPMENT.md) · [后端代码导读](docs/BACKEND_CODE_REVIEW.md) · [Desktop 子系统](ui/README.md) |
| 了解变化 | [v0.16.1 发布说明](docs/release-notes-v0.16.1.md) |

全部文档见[文档中心](docs/README.md)。主要使用指南有中英文两版；开发参考和调研记录保留原文语言。

## 开发与验证

```bash
pip install -e ".[dev]"
ruff check cleo tests
pytest -q

cd ui
npm install
npm run typecheck
npm run test:backend
npm run smoke
```

`python scripts/update_project.py --local-resolver` 刷新依赖锁文件，并升级已有 `.venv` 中的开发依赖；`--check` 只检查，不修改环境。在目标操作系统和架构的 `ui/` 目录运行 `npm run package:portable`，完整发布包生成到 `release/`。参见[开发与发布](docs/DEVELOPMENT.md)和 [Desktop 子系统说明](ui/README.md)。

## 参与项目

欢迎提交 issue 和 pull request。开始改动前请先阅读 [AGENTS.md](AGENTS.md)、[开发文档](docs/DEVELOPMENT.md)和相关测试；变更 session、memory 或 provider 协议时，需要同时补上回归测试并更新文档。

完成任务也包括清理。测试、调试和构建的临时文件集中放在一个临时目录，验证通过后删除：临时数据、日志、截图、补丁副本和备份目录。只保留要求的交付物，版本用 Git 管理，不另存副本。删除前先核对目标：不要删除用户数据、真实仓库、开发依赖和正在使用的资源。结束前复查 Git 状态，清理不掉的要明确说明。

本项目采用 [MIT License](LICENSE)。
