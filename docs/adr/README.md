# 架构决策记录（ADR）

本目录记录 Cleo 中影响架构、数据模型或用户可见行为边界的决策，写给没有参与当时讨论的人：重点是**为什么这样选**、否决了什么、留下了什么限制。实现细节以代码和对应 PR 为准，ADR 不复述它们。

## 约定

- **编号与文件名**：`docs/adr/NNNN-<kebab-slug>.md`，`NNNN` 为四位递增编号，由提出决策的 PR 分配；同一时期并行的 PR 事先分段领号（例如 0001–0003 与 0004–0006），避免撞号。编号一经合并不再复用。
- **一个决策一份 ADR**：一个 PR 可以带多份，一份 ADR 不跨多个不相关的决策。
- **随 PR 提交**：ADR 与实现同一个 PR 合并，评审时一起看；评审中改掉的方案记入 Alternatives considered，而不是从历史里抹去。
- **状态流转**：
  - `Proposed`：随 PR 提出，尚未合并。
  - `Accepted`：PR 合并后即为 Accepted（合并时把状态改掉，或在合并后的首个相关 PR 里改掉）。
  - `Superseded by NNNN`：被后续决策替代；旧文件保留，只改状态并链接到新编号。新 ADR 的 Context 要说明替代了哪一份以及原因。
  - `Deprecated`：决策所涉能力已移除且没有替代决策。
- **语言**：正文使用中文（与 `docs/README.md` 一致），章节标题使用固定英文，便于检索。引用代码时写真实的文件路径和标识符。

## 每份 ADR 的结构

| 节 | 内容 |
|---|---|
| 标题 | `# NNNN. <决策的一句话>` |
| Status | 上面的状态之一 |
| Date | 决策日期（`YYYY-MM-DD`） |
| Context | 要解决的问题、相关 issue 编号、当时代码施加的约束（引用真实路径/标识符）、决策时已知的事实 |
| Decision | 选了什么、边界在哪里（做什么、不做什么） |
| Alternatives considered | 至少列出被否决的方案及否决理由，包括评审过程中被换掉的方案 |
| Consequences | 正面与负面影响、留下的限制、必要的后续工作 |
| References | PR、issue、相关文档与关键代码位置 |

## 索引

| 编号 | 标题 | 状态 |
|---|---|---|
| [0001](0001-retry-failed-memory-sources.md) | 失败的记忆源可自动重试（有界退避）并可从队列手动重试 | Accepted |
| [0002](0002-move-conversation-into-project.md) | 已有会话加入同一空间的项目：复用 move_session，重新绑定工作目录 | Accepted |
| [0003](0003-per-conversation-built-in-browser.md) | 内置浏览器按会话隔离、按需创建、闲置 10 分钟回收 | Accepted |
| [0004](0004-claude-turn-and-background-task-lifecycle.md) | Claude 回合与后台任务的生命周期归 provider 所有 | Accepted |
| [0005](0005-single-codex-cli-distribution.md) | Codex CLI 只随 Python 运行时分发一次 | Accepted |
| [0006](0006-online-runtime-ownership-and-retirement.md) | 在线运行环境的归属登记与基于证据的退役 | Superseded by 0024 |
| [0007](0007-orchestration-layer-and-in-node-delegation.md) | 多 agent 协作拆成编排层与节点内委派层，子任务路由收窄为后者的一种实现 | Accepted |
| [0008](0008-single-sidebar-flat-ui-and-review-loop.md) | 桌面 UI 改为单侧栏信息架构、平铺视觉，并补齐审查与 git 闭环 | Accepted |
| [0009](0009-remove-local-evolution.md) | 移除本地进化，保留并改名它与正式更新共用的版本基础设施 | Accepted |
| [0010](0010-startup-cost-independent-of-history.md) | 加载工作区的开销不随历史规模增长；投影版本只在旧索引出错时提升 | Accepted |
| [0011](0011-one-context-measure-and-on-demand-account-usage.md) | 上下文占用对所有 harness 用同一口径；账号用量在打开面板时按需读取 | Accepted |
| [0012](0012-claude-notices-read-inside-a-running-turn.md) | Claude 在运行中的回合里读到的完成通知不单独等待回复 | Accepted |
| [0013](0013-reading-position-is-the-readers.md) | 流式回复期间阅读位置归读者；「视口跟随」与「接收本轮输出」分开 | Accepted |
| [0014](0014-codex-speed-from-the-model-catalog.md) | Codex 速度档位按模型目录提供；模型不提供已保存的档位时以标准速度运行并保留选择 | Accepted |
| [0015](0015-start-and-send-without-waiting-on-harness-imports.md) | 首屏与发送不等待 harness SDK 的导入；开始写消息时提前打开 harness 会话 | Accepted |
| [0016](0016-antigravity-sdk-and-cli-harnesses.md) | Gemini 开发会话分两条路径接入：订阅额度走 Antigravity CLI（`agy acp`），API Key / Google Cloud 走 Antigravity SDK | Accepted |
| [0017](0017-agent-chosen-computer-modes.md) | 电脑操作分三种目标并由 agent 选择；电脑页只显示正在使用的那一种；用户的浏览器经 Cleo 扩展在后台标签页中操作 | Accepted |
| [0018](0018-history-pages-follow-the-reader.md) | 历史翻页只沿读者的方向推进；视野内的内容只在读者到达边缘时让位 | Accepted |
| [0019](0019-open-a-conversation-without-its-task-usage.md) | 打开会话不等待任务用量；晚到的会话详情并入，不再丢弃 | Accepted |
| [0020](0020-a-turn-takes-distance-and-a-page-is-judged-on-arrival.md) | 换向要有距离；翻页结果到达时再判一次；窗口末尾的用户消息不等于刚发送的消息 | Accepted |
| [0021](0021-workflow-execution-semantics.md) | 自定义工作流由确定性的编排器在启动它的对话的一轮内执行；每个节点是一段子会话 | Accepted |
| [0022](0022-switch-versions-without-copying-user-data.md) | 版本切换不再复制用户数据；旧快照由用户确认后清理 | Accepted |
| [0023](0023-reuse-unchanged-runtime-layers.md) | 在线运行环境按层复用：复制未变的部分，只安装变化的包与 Cleo wheel | Accepted |
| [0024](0024-reclaim-unknown-runtimes-on-confirmation.md) | 完整的在线运行环境从不自动删除：有引用必保留，退役证据只作展示，由用户逐项确认后回收 | Accepted |
| [0025](0025-codex-single-writer-handoff-and-send-stages.md) | Codex 会话读取不取写者，空闲或失焦即释放；发送与启动按阶段计时 | Accepted |
| [0026](0026-root-task-harness-lifecycle.md) | 派生会话归属顶层任务，由各 Harness 适配器在任务内复用兼容的运行时 | Accepted |
| [0027](0027-inline-demos-in-sandboxed-scheme.md) | 回复内的交互演示：`cleo-demo` 代码块，在自有协议的沙箱 iframe 里运行，围栏闭合后才挂载 | Accepted |
| [0028](0028-append-cleo-guidance-to-harness-system-prompts.md) | 在 Claude Code 和 Codex 的原生系统提示词后追加 Cleo 的说明 | Accepted |
| [0029](0029-timeline-order-epochs.md) | 时间线顺序只在同一 epoch 内可比较 | Accepted |
| [0030](0030-conversation-panes.md) | 两栏共享会话数据，各自维护阅读位置 | Accepted |
| [0031](0031-background-swarm-review.md) | 后台蜂群结束后由原会话领取一次复核机会 | Accepted |
| [0032](0032-session-tool-discovery.md) | 按会话角色和已连接的工具生成启动说明 | Accepted |

每个引入 ADR 的 PR 自己在此表追加对应行（并行 PR 之间的小冲突在合并时解决），这样任何一个 PR 合并后索引都是完整的。0001–0006 随同一个集成 PR 合入 `main`，状态在集成时改为 Accepted；0008–0009 随 v0.13.0 的集成 PR 合入；0010 随 v0.13.1、0011 随 v0.14.0、0012–0013 随 v0.14.1、0014–0016 随 v0.14.2、0017 随 v0.14.3、0018–0019 随 v0.14.4、0020–0021 随 v0.15.0、0022–0024 随 v0.15.2、0025 随 v0.15.3、0027–0028 随 v0.17.0、0029 随 v0.17.1 合入。
