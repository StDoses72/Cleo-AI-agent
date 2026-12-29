<div align="center">

<img src="ui/public/cleo-256.png" alt="Cleo" width="88">

# Cleo

**所有 agent，一个工作区。**

在一个桌面应用里使用 Codex、Claude Code 和其他编程 agent。让它们接力完成任务、分工协作，并在同一处审查每一处改动。

[![Release](https://img.shields.io/github/v/release/StDoses72/Cleo-AI-agent?label=release&color=222225)](https://github.com/StDoses72/Cleo-AI-agent/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-222225)](docs/guide/installation.md)
[![License](https://img.shields.io/github/license/StDoses72/Cleo-AI-agent?color=222225)](LICENSE)

[**下载**](https://stdoses72.github.io/Cleo-AI-agent/) · [文档](docs/README.md) · [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [English](README.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/task-dark-zh.png">
  <img src="docs/assets/readme/task-light-zh.png" alt="Cleo 中的一个开发任务：对话、一张蜂群卡片（Claude 和 Codex 上的两个子任务已完成），以及旁边带提交、推送和创建 PR 的 diff" width="100%">
</picture>

## 亮点

- **任务中途换客户端**：让 Codex 写好接口，再在同一条对话里交给 Claude Code。接手方会得到前面工作的简报和同一份文件。
- **蜂群协作**：`/swarm` 把目标分给规划者、并行的执行者和验证者，每个角色使用合适的客户端和模型。
- **工作流**：把步骤画成图，加入评审循环和人工审核，需要时随时运行。
- **审查与提交**：在差异上写评论发给 agent，然后在对话旁边提交、推送、创建 PR。
- **共享历史**：任何 agent 都可以检索你过去的 Codex 和 Claude Code 对话与记忆。
- **电脑操作**：agent 可以使用内置浏览器、你自己的 Chrome 或 Edge，以及 Windows 桌面。

## 安装

| 平台 | 安装器 |
| --- | --- |
| macOS，Apple 芯片 | [Cleo-macos-arm64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-arm64.pkg) |
| macOS，Intel | [Cleo-macos-x64.pkg](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-macos-x64.pkg) |
| Windows x64 | [Cleo-windows-x64-setup.exe](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-windows-x64-setup.exe) |
| Debian / Ubuntu x64 | [Cleo-linux-x64.deb](https://github.com/StDoses72/Cleo-AI-agent/releases/latest/download/Cleo-linux-x64.deb) |

安装和首次启动时保持联网，Cleo 会准备运行环境。macOS 首次打开时，在「系统设置 → 隐私与安全性」点「仍要打开」。各平台的步骤见[安装指南](docs/guide/installation.md)。

## 快速开始

1. 在本机登录一个编程客户端，例如运行 `codex login`。
2. 在 Cleo 里点「新建任务」，选择项目文件夹，再选客户端和模型。
3. 发出第一条消息：

   > 找出这个项目的启动入口和测试命令，给出对应文件的路径。先不要改文件。

接下来看[快速开始](docs/guide/getting-started.md)。

## 支持的客户端

Cleo 使用每个客户端自己的登录、额度和模型。

| 客户端 | 接入方式 |
| --- | --- |
| Codex | Codex SDK |
| Claude Code | Claude Agent SDK |
| Kimi Code、Qwen Code、MiniMax Code | ACP |
| GLM 编程计划 | OpenCode SDK |
| GitHub Copilot | ACP 或 Copilot SDK |
| Gemini | Antigravity CLI、Antigravity SDK 或 Gemini CLI |
| Grok、OpenCode | ACP |

其他支持 [Agent Client Protocol](https://agentclientprotocol.com) 的客户端可以在 [`harnesses.json`](docs/reference/configuration.md#harnessesjson) 里添加。登录方式和能力对照见[客户端](docs/guide/clients.md)。

## 功能

### 蜂群协作

```text
/swarm 检查这次改动可能引入的回归和漏掉的测试
```

规划者把目标拆成带依赖的任务，互不依赖的任务同时运行，最后由验证者核对结果。团队工作时你可以继续对话，打开任意 agent 的会话，重试未完成的部分，或把分工保存为工作流。[了解更多](docs/guide/swarm.md)

### 工作流

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/workflow-canvas-dark-zh.png">
  <img src="docs/assets/readme/workflow-canvas-light-zh.png" alt="工作流画布：规划、评审、执行、验收四个步骤，带评审循环，以及其中一步的设置" width="100%">
</picture>

步骤可以顺序、并行、循环评审，或按清单逐项执行，每一步有自己的客户端、模型和权限。在画布上画，或用 `/create-workflow` 描述出来。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/workflow-run-dark-zh.png">
  <img src="docs/assets/readme/workflow-run-light-zh.png" alt="一次完成的工作流运行：Codex 和 Claude 上的三个评审并行，一个汇总步骤，结果显示在对话旁边" width="100%">
</picture>

运行发生在启动它的对话里。你可以打开任意一步、在这里处理审批，失败后从那一步重试。[了解更多](docs/guide/workflows.md)

### 审查与 GitHub

每个回合都有自己的差异。可以逐行评论、撤销一段改动、只提交这个任务改动的文件，并查看 PR 的检查结果。任务可以在独立的 Git worktree 里进行。侧栏还列出项目的 Pull requests 和 Issues，任何一条都能变成新任务。[了解更多](docs/guide/review.md)

### 日常使用

- 回合运行时可以**排队或插入消息**，也可以[编辑旧消息](docs/guide/handoff.md#运行中的操作)，从那里重新开始。
- **[用量](docs/guide/usage.md)**显示上下文、账号额度，以及按日期、模型和任务统计的 token。
- 输入 `/` 使用 Claude Code 和 Codex 的**[本机 skills](docs/guide/skills.md)**。
- 回复里的**交互演示**在沙箱中运行，可以直接操作。
- **[更新](docs/guide/updates.md)**后如果新版本启动失败，自动回到上一版。
- 界面支持简体中文和英文，有明暗两种主题。

## 工作原理

```mermaid
flowchart LR
  UI["桌面应用<br/>Electron · React"] -- "JSONL over stdio" --> SVC["桌面服务<br/>Python"]
  SVC --> TEAM["蜂群 · 工作流"]
  SVC --> AD["客户端适配器"]
  TEAM --> AD
  AD --> H["SDK 和 ACP 客户端"]
  H -- MCP --> TOOLS["Cleo 工具<br/>历史 · 蜂群 · 电脑操作"]
  SVC --> ST[("本机任务记录")]
```

Cleo 运行在你的电脑上。任务、设置和运行记录保存在[本机数据目录](docs/guide/history.md#对话保存在哪里)，每个客户端连接各自的模型服务。你可以为每个任务设置[权限](docs/reference/permissions.md)，决定 agent 能做什么。完整说明见[架构](docs/development/architecture.md)。

## 文档

| | |
| --- | --- |
| **使用指南** | [快速开始](docs/guide/getting-started.md) · [客户端](docs/guide/clients.md) · [任务交接](docs/guide/handoff.md) · [蜂群协作](docs/guide/swarm.md) · [工作流](docs/guide/workflows.md) · [电脑操作](docs/guide/computer-use.md) |
| **参考** | [配置](docs/reference/configuration.md) · [权限](docs/reference/permissions.md) · [命令与快捷键](docs/reference/commands.md) · [MCP 工具](docs/reference/mcp.md) |
| **开发** | [架构](docs/development/architecture.md) · [开发指南](docs/development/README.md) · [决策记录](docs/adr/README.md) |

全部文档见[文档首页](docs/README.md)。

## 参与贡献

欢迎提交 issue 和 PR，中英文均可。环境、检查和 PR 流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。使用 Python 3.12 和 Node.js 24 可以[从源码运行](docs/guide/getting-started.md#从源码运行)。

## 许可证

Cleo 采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](LICENSE)。第 2 条将 Anthropic 及其关联方排除在授权范围之外。独立用户为自身目的使用 Cleo，且用途与 Anthropic 无关时，仍可自行选择工具，包括 Claude Code。

此前按 MIT 许可证发布的贡献见 [NOTICE](NOTICE)。
