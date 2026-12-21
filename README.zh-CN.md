<div align="center">

<img src="ui/public/cleo-256.png" alt="Cleo" width="88">

# Cleo

**所有 agent，一个工作区。**

在同一个桌面工作区里，用不同的编程客户端接力开发、分工协作、审查代码。

[![Release](https://img.shields.io/github/v/release/StDoses72/Cleo-AI-agent?label=release&color=222225)](https://github.com/StDoses72/Cleo-AI-agent/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-222225)](docs/PLATFORMS.md)
[![License](https://img.shields.io/github/license/StDoses72/Cleo-AI-agent?color=222225)](LICENSE)

[**下载**](https://stdoses72.github.io/Cleo-AI-agent/) · [文档中心](docs/README.md) · [架构说明](docs/ARCHITECTURE.md) · [版本发布](https://github.com/StDoses72/Cleo-AI-agent/releases) · [English](README.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/task-dark-zh.png">
  <img src="docs/assets/readme/task-light-zh.png" alt="Cleo 中的一个开发任务：对话、一张蜂群卡片（Claude 和 Codex 上的两个子任务已完成），以及旁边带提交、推送和创建 PR 的 diff" width="100%">
</picture>

<p align="center"><sub>截图来自 Cleo 的演示模式，内容为示例数据；明暗随你的 GitHub 主题切换。</sub></p>

## 一个项目，多个客户端

假设你正在做一个工单系统。先让 Codex 写筛选接口、补测试，接一张简单的表格。接口跑通后，在原对话里切到 Claude Code，让它沿用接口，把表格改成看板。Cleo 会带上前面工作的简报，两轮改动都可以在「变更」里检查。

| 你想做什么 | 从这里开始 |
| --- | --- |
| 在代码仓库里开始开发 | [安装并发出第一条任务](docs/GETTING_STARTED.md) |
| 把接下来的工作交给另一个客户端 | [任务交接](docs/harness/handoff.md) |
| 让几个 agent 并行处理一个目标 | [蜂群协作](docs/swarm.md) |
| 保存一套可以重复运行的步骤 | [工作流](docs/workflows.md) |

## 选择客户端和模型

输入框下方的模型菜单先列出当前客户端的模型，点菜单顶部可以切换客户端。Cleo 把这类编程客户端称为 **harness**。登录和可用模型跟随客户端，权限、思考深度和速度可以在输入框旁查看。

| 客户端 | 接入方式 |
| --- | --- |
| Codex、Claude Code | 分别使用 Codex SDK 和 Claude Agent SDK，沿用本机登录和会话目录 |
| GLM | 通过 OpenCode SDK 使用智谱或 Z.ai 编程计划 |
| Kimi Code | 通过 ACP 连接 Kimi CLI |
| MiniMax Code、Qwen Code | 通过 ACP 接入，分别运行 `mcode acp --no-ptc` 和 `qwen --acp` |
| GitHub Copilot | 可选 Copilot SDK 或 ACP，两种入口分别管理会话 |
| Gemini | Google 个人账号使用 Antigravity CLI（ACP），API 密钥或 Google Cloud 凭据使用 Antigravity SDK |
| Gemini CLI、OpenCode、Grok | 通过 Agent Client Protocol（ACP）连接本机命令行客户端 |

[客户端指南](docs/harness/task-clients.md)列出了登录方式、可用工具和权限。其他支持 ACP 的客户端可以在 [`harnesses.json`](docs/CONFIGURATION.md) 中配置。

### 在任务中切换客户端

选好下一个客户端和模型，发送消息。当前回合结束后，Cleo 会把最近的请求、回复和工具执行结果整理成简报。支持 Cleo MCP 的客户端可以回查交接快照。项目文件保留在原工作目录。

## 协作与审查

### 蜂群协作

在开发对话里试试 `/swarm 检查这次改动可能引入的回归和漏掉的测试`。规划者可以把复杂的分支再拆成子蜂群，执行者各自完成分工，最后由独立的验证者核对结果。

你可以为整个团队指定 harness 和模型，也可以让规划者参考你的偏好与本地 [Artificial Analysis 评测](docs/benchmark-routing.md)选模型。每次蜂群是一张卡片，位于发起它的那一轮：打开任意子会话、重试未完成的任务，或把这次分工保存为可编辑的工作流。子任务不占侧栏。详见[蜂群协作](docs/swarm.md)。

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

### 按需查询原生记忆和历史

在支持 Cleo MCP 的客户端里，Agent 能看到有哪些可用来源，并自行决定何时查询 Codex 和 Claude Code 的[原生记忆和历史](docs/MEMORY_READING.md)，包括在 Cleo 之外的对话。Cleo 不提取或同步项目偏好。

### 审查与提交

「变更」页保存每个回合和当前工作区的 diff。在行上写评论并汇总成一条消息发给 agent，撤销单个文件或一段改动，然后提交、推送、创建 PR（经 GitHub CLI），都不用离开对话。任务也可以放进独立的 Git worktree。

侧栏底部可以打开项目所在仓库的 Pull requests 和 Issues，经你已登录的 GitHub CLI 读取。打开的 PR 按下一步分组：需要你评审、需要你处理、可以合并、等待评审；Issue 按状态和标签筛选。两者都能交给一个新任务，首条消息已经写好；Issue 上会显示由它开始的对话和关闭它的 PR。

### 电脑使用

AI 按任务选择目标：按会话隔离的内置浏览器，经 Cleo 扩展操作的你自己的 Chrome / Edge（后台标签页、按站点批准），或本机 Windows 桌面。详见[电脑使用](docs/computer-use.md)。

### 日常操作

- **排队与插话**。回合运行期间发出的消息会进入队列。可以等它自动发送，也可以在支持插话的客户端上点 Steer 补充本轮要求。
- **编辑消息**。在 Codex 和 Claude Code 中，可以编辑最近一次交接后的用户消息。Cleo 回退对话并重发，已经写入的文件保持原样。
- **归档与恢复**。右键对话，或点项目文件夹上的归档按钮。可以立即撤销，也可以稍后在「设置 → 已归档」恢复或删除。
- **共享 Codex 会话**。空闲时 Cleo 会释放会话，Codex 应用或 CLI 可以继续同一个线程。
- **[本机 skills](docs/local-skills.md)**。在 Claude Code 或 Codex 任务里输入 `/`，搜索并调用本机技能。
- **[上下文与用量](docs/USAGE.md)**。发送按钮旁的圆环显示上下文占用。打开面板查看账号额度与重置时间，从侧栏「用量」按日期、模型或任务查看 token 统计。
- **交互演示**。可以直接操作回复里的小演示。演示在独立沙箱中运行，与网络、文件和 Cleo 接口隔离。
- **外观与更新**。在设置里切换中英文和明暗主题，或[选择其他版本](docs/program-versions.md)。更新失败时 Cleo 会尝试重新启动上一版。

## 安装

打开 **[Cleo 官网](https://stdoses72.github.io/Cleo-AI-agent/)**，页面按浏览器报告的系统给出对应的安装器，并列出其余平台。

| 平台 | 安装器 |
| --- | --- |
| macOS，Apple 芯片 | [Cleo-macos-arm64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-arm64.pkg) |
| macOS，Intel | [Cleo-macos-x64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-x64.pkg) |
| Windows x64 | [Cleo-windows-x64-setup.exe](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-windows-x64-setup.exe) |
| Debian / Ubuntu x64 | [Cleo-linux-x64.deb](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-linux-x64.deb) |

安装器下载并校验主程序。macOS 用户首次打开时需要联网，Cleo 会为当前账户下载并校验依赖。Windows 和 Linux 在安装时准备依赖。macOS 包采用开发签名，尚未通过 Apple 公证。带 SHA-256 校验的下载脚本、数据位置和签名细节见[平台与安装](docs/PLATFORMS.md)。

首次打开时，点「新任务」，选好项目文件夹和已登录的客户端。可以先问「这个项目怎么启动？请指出定义启动命令的文件，先不改动代码。」需要为 Cleo 自己的调用添加 API 或订阅连接时，查看[配置参考](docs/CONFIGURATION.md)。

## 从源码运行

准备 Python 3.12 和 Node.js（CI 使用 24）。首次运行按[源码指南](docs/GETTING_STARTED.md#从源码运行)创建虚拟环境和配置。激活环境后，在仓库根目录执行以下命令。

```sh
npm ci --prefix ui
npm --prefix ui start
```

只想先看界面，可以[用演示数据浏览](docs/GETTING_STARTED.md#用演示数据浏览界面)。

## 系统如何工作

```mermaid
flowchart TB
  UI["Cleo Desktop<br/>Electron · React"] -- "JSONL over stdio" --> SVC["桌面服务<br/>Python，运行在本机"]
  SVC --> WF["工作流编排器<br/>每一步一段子会话"]
  SVC --> RT["蜂群协作<br/>规划者、执行者与验证者"]
  SVC --> AD["Harness 适配器"]
  WF --> AD
  RT --> AD
  AD --> H["SDK 和 ACP 客户端"]
  SVC --> ST[("会话存储<br/>events.jsonl + 可重建索引")]
  AD --> META[("任务信息与原生记录引用")]
  H --> MCP["按需只读查询"]
  MCP --> MEM["原生记忆和历史"]
```

Cleo 在本机保存任务信息和运行事件。时间线结合实时事件、已保存的记录和可读取的原生对话生成。备份范围见[原生记忆与历史](docs/MEMORY_READING.md)。

支持 MCP 的客户端通过 `cleo` 服务获得当前任务可用的工具。电脑操作由单独的 `cleo_computer` 服务提供。其他客户端也可以单独调用以下两个命令。

| 命令 | 工具 |
| --- | --- |
| `cleo-codex-mcp` | `codex` 与 `codex-reply`：运行并继续一个 Codex 回合 |
| `cleo-memory-mcp` | 只读查询 Codex 和 Claude Code 的原生记忆及历史 |

组件和数据流见[架构说明](docs/ARCHITECTURE.md)，每条边界为什么这样划见[架构决策记录](docs/adr/README.md)。

## 数据和权限

Cleo 在本机保存配置、会话记录、运行状态和工具审计。你选择的模型服务会收到请求、附件及相关的工具上下文。启用[按任务统计用量](docs/USAGE.md)后，评估模型还可能收到最近的用户消息，用来判断任务目标有没有变化。

编程客户端可以执行命令、修改文件和访问网络。实际范围取决于客户端的沙箱和审批设置。发送前可以在输入框下方核对权限。`config/cleo.json` 可能包含明文 API 密钥，分享配置前请先移除密钥。详见[配置参考](docs/CONFIGURATION.md)。

## 仓库结构

```text
Cleo-AI-agent/
├── cleo/        Python 后端：桌面服务、会话、记忆、harness、蜂群、工作流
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
| 配置客户端、模型和权限 | [开发任务客户端](docs/harness/task-clients.md) · [配置参考](docs/CONFIGURATION.md) · [模型连接](docs/SUBSCRIPTION_CHAT.md) |
| 组织多位智能体协作、复用分工 | [蜂群协作](docs/swarm.md) · [工作流](docs/workflows.md) |
| 配置模型参考、电脑使用和 skills | [蜂群模型选择](docs/benchmark-routing.md) · [电脑使用](docs/computer-use.md) · [本地 skills](docs/local-skills.md) |
| 更新、切换版本与恢复 | [程序版本与恢复](docs/program-versions.md) |
| 理解系统 | [架构说明](docs/ARCHITECTURE.md) · [原生记忆与历史](docs/MEMORY_READING.md) · [架构决策记录](docs/adr/README.md) |
| 参与开发 | [开发与发布](docs/DEVELOPMENT.md) · [后端代码导读](docs/BACKEND_CODE_REVIEW.md) · [Desktop 子系统](ui/README.md) |
| 了解变化 | [版本发布记录](https://github.com/StDoses72/Cleo-AI-agent/releases) |

全部文档见[文档中心](docs/README.md)。主要使用指南有中英文两版；开发参考和调研记录保留原文语言。

## 开发与验证

```bash
pip install -e ".[dev]"
ruff check cleo tests
pytest -q

cd ui
npm ci
npm run typecheck
npm run test:backend
npm run test:context
npm run smoke
```

`python scripts/update_project.py` 刷新依赖锁文件，并升级已有 `.venv` 中的开发依赖；`--check` 只检查，不修改环境。在目标操作系统和架构的 `ui/` 目录运行 `npm run package:portable`，完整发布包生成到 `release/`。参见[开发与发布](docs/DEVELOPMENT.md)和 [Desktop 子系统说明](ui/README.md)。

## 参与项目

欢迎提交 issue 和 pull request。开始改动前请先阅读 [AGENTS.md](AGENTS.md)、[开发文档](docs/DEVELOPMENT.md)和相关测试；变更 session、memory 或 provider 协议时，需要同时补上回归测试并更新文档。

将测试日志、临时截图和调试副本集中放在临时目录。验证后核对路径，清理本次生成的临时文件，保留用户数据和开发依赖，再用 `git status --short` 检查改动范围。

本项目采用 [MIT License](LICENSE)。
