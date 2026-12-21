# 架构

[文档首页](../README.md) · [English](architecture.en.md) · [代码导读](backend.md) · [架构决策](../adr/README.md)

Cleo 在本机协调开发任务。桌面端负责项目、输入、审批和审查，Python 后端维护任务与运行状态，所选客户端负责模型请求和工具执行。一个 Cleo 任务可以先后关联多个原生会话。

```mermaid
flowchart TD
    UI["React · CleoClient"] -->|IPC| Main["Electron · preload / main"]
    Main -->|JSONL stdio| RPC["desktop.server · rpc"]
    RPC --> DS["DesktopService"]
    DS --> Runs["RunSupervisor"]
    Runs --> Agent["AgentAdapter · AgentService"]
    Runs --> Team["Swarm · WorkflowRuns"]
    Team --> Agent
    Agent --> Provider["SDK / ACP"]
    Agent --> Store["SessionStore"]
    Provider -. MCP .-> Tools["cleo · cleo_computer"]
    Store --> View["TimelineIndex · projection"]
    View --> RPC
```

## 一条消息经过哪些组件

| 阶段 | 入口 | 职责 |
| --- | --- | --- |
| 启动 | [组合根](../../cleo/bootstrap/container.py) · [配置服务](../../cleo/config/service.py) | 组装 `ConfigService`、`SessionStore`、`Runtime` 和 `DesktopService`。运行绑定开始时的配置快照 |
| 请求 | [桌面端](../../ui/README.md) · [协议表](../../cleo/desktop/rpc.py) | React 通过 `CleoClient` 和 preload 调用 Electron，主进程与 Python 子进程在标准输入输出上传递逐行 JSON |
| 回合 | [桌面服务](../../cleo/desktop/service.py) · [运行登记](../../cleo/desktop/runs.py) | `stream_turn` 绑定任务、工作目录和运行 ID，处理队列、取消和审批 |
| 解析 | [回合钩子](../../cleo/desktop/turn_hooks.py) · [命令表](../../cleo/desktop/commands.py) | 展开技能、电脑操作和工作流起草请求。`/workflow`、`/swarm` 分别交给对应的执行逻辑 |
| 调用 | [AgentSystem](../../cleo/desktop/agent_system.py) · [AgentService](../../cleo/harnesses/service.py) | 创建或恢复客户端会话，发送本轮输入，归一化原生事件 |
| 返回 | [会话存储](../../cleo/sessions/store.py) · [时间线](../../cleo/desktop/timeline.py) | 保存运行记录，按消息、工具调用、计划和交互请求生成界面条目，经事件流返回 |

`CleoClient` 还有一套浏览器演示实现，直接使用模拟数据。演示模式适合验证布局和交互。涉及审批、文件或真实会话的行为通过 Electron 和 Python 的完整路径验证。

## 客户端与模型

开发任务菜单来自 [task_providers](../../cleo/desktop/task_harnesses.py)。`harnesses.json` 中已配置的 ID 优先，内置预设补充缺项。[工厂](../../cleo/integrations/harnesses/factory.py)根据类型创建实现，[能力表](../../cleo/harnesses/capabilities.py)决定编辑、Steer、提问、审批、速度等控件能否使用。具体入口见[客户端指南](../guide/clients.md)。

- `AgentAdapter` 是装配入口。`AgentService` 依赖 `AgentProvider` 和 `SessionRepository` 两个协议。通用路径涵盖创建、恢复、发送、取消和关闭。
- 具体 SDK 与 ACP 事件在 `cleo/integrations/harnesses/` 内转换。Codex 原生历史、分叉和压缩等操作按能力提供。ACP 客户端在创建和恢复会话时加载 MCP 服务，GLM 在本地 OpenCode 实例中注册。GLM 和 Copilot SDK 共用 [task_sdk.py](../../cleo/integrations/harnesses/task_sdk.py) 的回合与取消逻辑。
- 客户端发出的批准请求和提问分别由 `PermissionBroker` 和 `QuestionBroker` 处理。原生输出中的一次结束信号有时只表示阶段完成。例如 Claude Code 后台任务可以在首个 `ResultMessage` 之后继续。详见[交互生命周期](harness-lifecycle.md)。
- 可选的[模型连接](../reference/model-connections.md)用于 Cleo 自己的调用。任务运行选择和这些连接分别配置。

## 会话、历史与交接

### 身份和存储

| 标识或文件 | 保存的内容 |
| --- | --- |
| `space + project + session_id` | Cleo 的任务定位信息。开发任务使用 `productivity`。旧 Chat 空间 `non_productivity` 在启动时迁移 |
| `cwd` | 客户端实际使用的目录，可以是独立 Git 工作树 |
| `manifest.json` | 任务元数据、客户端、原生会话 ID、运行选项与状态 |
| `events.jsonl` | 追加写入的任务事件。具体内容取决于该任务使用的历史存储方式 |
| `memory/sessions.sqlite3` | 任务目录索引，供工作区和侧栏定位任务 |
| `data/runtime.json` | 语言、项目、近期会话等界面状态 |

[SessionStore](../../cleo/sessions/store.py) 在写入时检查 `native_history`。启用原生历史的任务由 [journal](../../cleo/sessions/native.py) 保留控制记录、用量、消息摘要和引用。正文优先从进程内事件或原生记录解析。Codex 和 Claude Code 有文件读取器，ACP 还可能在恢复时回放消息。普通日志路径直接保存事件。一个经历过迁移或切换的任务可能含有两种记录。

`TimelineIndex` 为原生历史任务使用内存数据库，其他任务可使用 `.desktop-timeline-v1.sqlite3`。时间线游标包含顺序代次，换代后应重新定位。`compact.json` 是适用路径下的派生缓存。备份时同时保留 Cleo 数据和原生会话，见[记忆与历史](../guide/history.md)。

### 切换和回退

1. [输入框](../../ui/src/harness-handoff.ts)保存待切换选项。当前回合结束、下一条消息发送时，后端进入 `switch_harness` 和 `AgentService.switch_session`。
2. [交接上下文](../../cleo/harnesses/context.py)校验记录并准备快照。[简报](../../cleo/harnesses/brief.py)直接选择记录。默认内联预算为 48,000 字节，长历史优先保留最近八轮，必要时在 96,000 字节上限内截短。保留工具目的和结果，失败输出按需摘录。
3. 交接过程区分已准备、已提交、已送达。首次提交结果不明时，先核对记录与文件。接手方用 `handoff_read`、`handoff_search` 回查快照。
4. 编辑消息只作用于最近一次交接后的可编辑回合。Codex 使用原生回退，Claude Code 在目标消息前分叉。项目文件由工作区和 Git 管理。

切换客户端与释放 Codex 写锁是两条路径。Codex 空闲时可释放原生线程，下一次发送前同步其他客户端加入的回合。见[单写者决策](../adr/0025-codex-single-writer-handoff-and-send-stages.md)。

## 多 agent 协作

| | [蜂群](../guide/swarm.md) | [工作流](../guide/workflows.md) |
| --- | --- | --- |
| 输入 | 目标或任务依赖图 | 已保存的步骤和边 |
| 执行 | [swarm_runs.py](../../cleo/desktop/swarm_runs.py) 协调规划、执行与核验 | [engine.py](../../cleo/workflows/engine.py) 按运行开始时的定义快照推进，[workflow_runs.py](../../cleo/desktop/workflow_runs.py) 运行节点 |
| 交互 | 主对话可同时有一个后台任务图和一轮前台回复，分别停止。子任务可从卡片进入 | 每个节点有独立会话。评审和清单通过结构化回执推进，人工审核可以稍后继续 |
| 恢复 | 先核对已有产物，再重试未完成的任务 | 从失败步骤重试，或分叉重跑可复用的只读步骤 |

两者都记录 `parent_session_id`。同一项目里的执行者可能共享目录，工作树提供文件隔离。子会话的权限和运行状态分别管理。[ADR 0026](../adr/0026-root-task-harness-lifecycle.md) 记录根任务内复用兼容运行时的设计。

## MCP 和用量

每个会话接入 `cleo` 服务。`memory_*` 读取原生来源，`swarm_*` 和 `task_*` 按角色绑定，`workflow_*` 服务于工作流节点，`handoff_*` 用于交接快照。[电脑操作](../guide/computer-use.md)通过独立的 `cleo_computer` 服务执行。`cleo-memory-mcp` 和 `cleo-codex-mcp` 可由其他 MCP 客户端直接启动。工具列表见 [MCP 工具](../reference/mcp.md)。

输入框圆环显示最近一次请求放入上下文窗口的输入占比，包括缓存读取和写入。账号用量在打开面板时按需查询，Codex 和 Claude 的读数复用 60 秒。跨任务汇总由[用量报表](../guide/usage.md)提供。

## 安装和扩展

- [平台与安装](../guide/installation.md)列出程序目录和用户数据目录。[程序版本库](version-store.md)说明切换和清理。
- 增加客户端时，从 provider 协议、能力声明、工厂和客户端选择器四处核对。增加桌面调用时，同步 Python RPC 方法表、Electron 允许列表、类型与客户端实现。
- [开发指南](README.md)列出测试命令。[代码导读](backend.md)按具体问题给出测试和阅读路线。
