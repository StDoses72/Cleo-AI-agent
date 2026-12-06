# Cleo 文档中心

[English](README.en.md)

这里是 Cleo 面向用户、部署者、集成方和贡献者的产品文档。根目录 [README](../README.zh-CN.md) 负责快速介绍；本目录按任务提供可执行的专题说明。

## 我想使用 Cleo

1. [快速开始](GETTING_STARTED.md)：选择桌面版或源码运行，完成首次模型配置并执行第一条任务。
2. [平台与安装](PLATFORMS.md)：各平台安装包、数据位置、更新、签名边界与发布附件。
3. [配置与安全边界](CONFIGURATION.md)：理解 `cleo.json`、`harnesses.json`、本地数据路径和权限边界。
4. [订阅登录与 DreamAgent](SUBSCRIPTION_CHAT.md)：用官方 CLI 登录的订阅连接。
5. [工作流](workflows.md)：在画布上或用 `/create-workflow` 编排步骤，用 `/workflow` 运行，以及评审循环、重试与继续。
6. [子任务路由](benchmark-routing.md)：连接候选、Artificial Analysis 数据、评估器、受约束委派与任务用量；执行权限见[子任务路由的统一权限](routing-permissions.md)。
7. [电脑使用](computer-use.md)：AI 按任务选择的三种目标——按会话隔离的内置浏览器、经 Cleo 扩展在后台操作的你的浏览器、本机电脑控制；本机桌面的前后实测见[电脑操作对比](benchmark-computer-use.md)。
8. [本地 skills](local-skills.md)：在开发会话中发现和调用本机技能。
9. [程序版本与恢复](program-versions.md)：更新、切换版本、启动失败回退与恢复入口。
10. [运行时与数据维护指南](Cleo_Runtime_State_Maintenance_Guide.docx)：备份、迁移、恢复和排查本地状态。
11. 各版本的变化见 `release-notes-v*.md`，最新为 [v0.16.0](release-notes-v0.16.0.md)。

## 我想理解系统

- [架构说明](ARCHITECTURE.md)：产品边界、组件关系、会话模型、harness 与记忆数据流。
- [Architecture (English)](ARCHITECTURE.en.md)：英文架构说明。
- [记忆系统设计记录](CASTMIND_MEMORY_MIGRATION.md)：为什么采用 event log、compact、SQLite evidence 与分区记忆。
- [Markdown 记忆与迁移](MEMORY_MARKDOWN_GIT.md)：项目偏好以 Markdown 保存、由内嵌 Git 记录历史。
- [双向记忆读取](MEMORY_READING.md)：跨空间检索、会话续读和仅限 SDK 子进程的 MCP 接入。
- [任务用量台账](task-token-ledger.md)（英文）：任务边界、token 归属与美元参考。
- [Harness 交互式问答与回合生命周期](harness/interactive-lifecycle.md)：Claude / Codex / ACP 的原生问答、审批、回合结束与后台任务协议，Cleo 的适配方式与 adapter 层架构判断。

## 我想参与开发

1. [开发与发布](DEVELOPMENT.md)：环境、测试、依赖锁定与桌面发布。
2. [后端代码导读](BACKEND_CODE_REVIEW.md)：从入口到 session、harness、memory 和 desktop 的阅读路线。
3. [后端架构 v2](refactor/BACKEND_ARCHITECTURE_V2.md)与[行为基线测试](refactor/CHARACTERIZATION_TESTS.md)：重构的设计过程与 golden 测试。
4. [Desktop 子系统说明](../ui/README.md)：Electron/React 边界、IPC、构建和 smoke test。
5. [仓库贡献规则](../AGENTS.md)：代码修改和 review 的长期约束。
6. [Codex 会话交接与发送耗时的真机验证](verification-codex-handoff-and-latency.md)：需要真机完成的验证清单，每项写明版本、步骤、观察点和要记录的数据。

## ADR（架构决策记录）

影响架构、数据模型或用户可见行为边界的决策，按编号记录在 `docs/adr/`，重点是为什么这样选、否决了什么、留下了什么限制。完整列表和状态只维护在 [ADR 索引](adr/README.md)一处，目前为 0001–0026。按主题查找：

| 主题 | ADR |
| --- | --- |
| 会话与 harness 生命周期 | [0004](adr/0004-claude-turn-and-background-task-lifecycle.md) · [0012](adr/0012-claude-notices-read-inside-a-running-turn.md) · [0015](adr/0015-start-and-send-without-waiting-on-harness-imports.md) · [0025](adr/0025-codex-single-writer-handoff-and-send-stages.md) · [0026](adr/0026-root-task-harness-lifecycle.md) |
| Harness 接入与模型 | [0005](adr/0005-single-codex-cli-distribution.md) · [0014](adr/0014-codex-speed-from-the-model-catalog.md) · [0016](adr/0016-antigravity-sdk-and-cli-harnesses.md) |
| 多 agent 协作与工作流 | [0007](adr/0007-orchestration-layer-and-in-node-delegation.md) · [0021](adr/0021-workflow-execution-semantics.md) |
| 记忆与项目 | [0001](adr/0001-retry-failed-memory-sources.md) · [0002](adr/0002-move-conversation-into-project.md) |
| 电脑使用 | [0003](adr/0003-per-conversation-built-in-browser.md) · [0017](adr/0017-agent-chosen-computer-modes.md) |
| 桌面 UI 与阅读体验 | [0008](adr/0008-single-sidebar-flat-ui-and-review-loop.md) · [0011](adr/0011-one-context-measure-and-on-demand-account-usage.md) · [0013](adr/0013-reading-position-is-the-readers.md) · [0018](adr/0018-history-pages-follow-the-reader.md) · [0019](adr/0019-open-a-conversation-without-its-task-usage.md) · [0020](adr/0020-a-turn-takes-distance-and-a-page-is-judged-on-arrival.md) |
| 启动、版本与运行环境 | [0006](adr/0006-online-runtime-ownership-and-retirement.md) · [0009](adr/0009-remove-local-evolution.md) · [0010](adr/0010-startup-cost-independent-of-history.md) · [0022](adr/0022-switch-versions-without-copying-user-data.md) · [0023](adr/0023-reuse-unchanged-runtime-layers.md) · [0024](adr/0024-reclaim-unknown-runtimes-on-confirmation.md) |

## 历史文档

以下文档记录当时的调研、草案或某个版本的状态，不随实现更新：`DREAM_*.md`、`MEMORY_REDESIGN_PROPOSAL.md`、`MEMORY_SYSTEMS_RESEARCH.md`、`UI_UX_AUDIT_v0.4.8.md`、`UI_UX_IMPLEMENTATION.md`、`UI_UX_REFACTOR_v2.md`、`routing-v0.10.2.md`、`subtask-routing-*.md`、`harness-contribution-investigation.md`、`non-codex-harness-investigation.md`，以及各版本的发布说明。

## 文档维护约定

- 文档只描述仓库中已实现的能力；规划中的能力必须明确标记为规划。
- 用户可见的命令、配置字段、数据路径或安全默认值发生变化时，应同步更新相关专题文档。
- `events.jsonl` 是会话事实源；任何运行时或记忆文档都不得把派生的 SQLite/Markdown 投影描述为权威原文。
- 示例不得包含真实 API Key、私有目录、个人运行数据或一次性工作树状态。
- 中英文 README 与架构文档应保持关键能力、边界和版本信息一致。
- README 与指南中的界面截图放在 `assets/readme/`，取自演示模式（示例数据）。每个画面有四张：中文、英文各一套，每套含浅色和深色；页面用 `<picture>` 让所有截图随读者的 GitHub 主题一起切换，不混用明暗。中文文档只用中文截图，英文文档只用英文截图；演示数据只有中文，英文截图里的示例内容是截取时翻译的。界面有明显变化时四张一起重新截取。
- ADR 的完整列表只在 `adr/README.md` 维护，本页按主题引用，不再逐条复述标题。
