# Cleo 文档中心

[English](README.en.md) · [项目首页](../README.zh-CN.md) · [下载桌面版](https://stdoses72.github.io/Cleo-AI-agent/) · [版本发布记录](https://github.com/StDoses72/Cleo-AI-agent/releases)

Cleo 把多个编程客户端放在同一个桌面工作区。选一个项目，发出第一条任务，之后可以在同一条对话里换客户端、检查代码改动，或让多个 agent 分工。

**第一次使用**　从[快速开始](GETTING_STARTED.md)进入。已经在用 Codex 或 Claude Code，可以直接看[怎样在同一任务里交接](harness/handoff.md)。

## 按要做的事查找

| 你想做什么 | 去哪里看 |
| --- | --- |
| 安装、从源码运行或找到本机数据 | [快速开始](GETTING_STARTED.md) · [平台和安装包](PLATFORMS.md) |
| 选择已登录的编程客户端，查找 SDK 和 ACP 入口 | [开发任务客户端](harness/task-clients.md) |
| 添加 API 或订阅连接，修改配置和权限 | [模型连接](SUBSCRIPTION_CHAT.md) · [配置参考](CONFIGURATION.md) |
| 换客户端继续写代码、补充指令、编辑旧消息 | [任务交接与继续工作](harness/handoff.md) |
| 把当前目标交给多个 agent，检查进度或重试 | [蜂群协作](swarm.md) · [模型选择与评测](benchmark-routing.md) · [角色和权限](routing-permissions.md) |
| 把一套步骤保存下来反复运行 | [工作流](workflows.md) |
| 使用本机技能、内置浏览器或桌面控制 | [本机 skills](local-skills.md) · [电脑操作](computer-use.md) |
| 查找旧对话，备份任务，排查历史缺失 | [原生记忆与历史](MEMORY_READING.md) |
| 更新、切换程序版本或恢复启动 | [程序版本与恢复](program-versions.md) |
| 理解上下文读数、账号用量和任务统计 | [上下文、账号额度与任务用量](USAGE.md) |

## 参与开发

| 从哪里开始 | 内容 |
| --- | --- |
| [开发与发布](DEVELOPMENT.md) · [仓库指导](../AGENTS.md) | 准备环境、选择测试、构建桌面包 |
| [架构](ARCHITECTURE.md) · [后端代码导读](BACKEND_CODE_REVIEW.md) · [桌面端](../ui/README.md) | 从界面事件追到 Python 服务、客户端适配器和落盘记录 |
| [客户端交互协议调查](harness/interactive-lifecycle.md) · [Codex 真机验证](verification-codex-handoff-and-latency.md) | 审批、提问、后台任务、写锁和发送延迟 |
| [行为基线](refactor/CHARACTERIZATION_TESTS.md) · [电脑操作评测](benchmark-computer-use.md) | 样例数据、回归对比和复现方法 |
| [架构决策记录](adr/README.md) | 决策的背景、取舍和状态，按编号维护 |

## 历史资料

查找某次发布的变化，请看对应的 `release-notes-v*.md`。下面的资料保留当时的设计与实验条件。

- [后端重构方案](refactor/BACKEND_ARCHITECTURE_V2.md)、[早期客户端调研](harness/subscriptions-and-acp.md)、[子任务路由方案](subtask-routing-architecture-plan.md)。
- [早期记忆架构](CASTMIND_MEMORY_MIGRATION.md)、[Markdown 记忆方案](MEMORY_MARKDOWN_GIT.md)、`DREAM_*.md`、`MEMORY_*PROPOSAL*.md`、`MEMORY_SYSTEMS_RESEARCH.md` 和[旧版运行数据维护手册](Cleo_Runtime_State_Maintenance_Guide.docx)。当前的备份范围和恢复方式见[原生记忆与历史](MEMORY_READING.md)。
- `UI_UX_*.md`、`routing-v0.10.2.md` 及早期 harness 调研记录。
