# 后端导读

[文档首页](../README.md) · [架构](architecture.md) · [开发指南](README.md) · [桌面端](../../ui/README.md)

从界面上的一个动作开始读。以「在原任务里从 Codex 切到 Claude Code」为例，先追踪哪一次发送触发了切换，再看目标会话收到的上下文，最后核对重启后能恢复的记录。

## 跟踪一次任务交接

| 想确认什么 | 读这里 | 验证点 |
| --- | --- | --- |
| 用户选了什么 | [RuntimePicker](../../ui/src/components/RuntimePicker.tsx) · [harness-handoff.ts](../../ui/src/harness-handoff.ts) | 当前运行方式和下次发送的选项分开保存。选回当前组合可取消 |
| 交接请求去了哪里 | [IPC 客户端](../../ui/src/services/ipcCleoClient.ts) · [RPC 方法表](../../cleo/desktop/rpc.py) | `switchHarness` 对应 `switch_harness`。核对参数和错误如何返回 |
| 任务能否切换 | [DesktopService](../../cleo/desktop/service.py) · [RunSupervisor](../../cleo/desktop/runs.py) | 当前运行、用户输入、任务权限和工作目录 |
| 哪个客户端接手 | [任务预设](../../cleo/desktop/task_harnesses.py) · [工厂](../../cleo/integrations/harnesses/factory.py) | 保存的 ID、启用状态、provider 类型和模型选择 |
| 接手方拿到哪些记录 | [context.py](../../cleo/harnesses/context.py) · [brief.py](../../cleo/harnesses/brief.py) | 快照范围、记录引用、长度预算、敏感字段处理和回查 |
| 写入何时生效 | [AgentService](../../cleo/harnesses/service.py) 的 `switch_session` 和 `prompt` · [handoff.py](../../cleo/harnesses/handoff.py) | 区分准备、提交和送达。检查失败路径是否可能重复提交 |
| 用户重新打开后能看到什么 | [SessionStore](../../cleo/sessions/store.py) · [原生引用](../../cleo/sessions/native.py) · [时间线](../../cleo/desktop/timeline.py) | 同一 Cleo ID 的原生绑定可以变化。检查消息引用、缺失正文和时间线顺序 |

在仓库根目录、已激活虚拟环境下运行对应测试。

```sh
python -m pytest -q tests/desktop/test_harness_switch.py tests/desktop/test_handoff_brief.py tests/desktop/test_native_handoff.py
npm --prefix ui run test:context
```

## 按问题定位代码

### 首屏、配置和新任务

[组合根](../../cleo/bootstrap/container.py)装配服务。`load_workspace` 读取工作区摘要，`load_thread` 请求单条任务详情。关注首页是否因扫描历史、导入 SDK 或加载用量而变慢。参见 [ADR 0010](../adr/0010-startup-cost-independent-of-history.md)、[ADR 0015](../adr/0015-start-and-send-without-waiting-on-harness-imports.md) 和 [ADR 0019](../adr/0019-open-a-conversation-without-its-task-usage.md)。

[配置模型](../../cleo/config/settings.py)负责读取路径、校验 profile 和客户端默认值。[配置服务](../../cleo/config/service.py)管理快照。改动设置页时核对 [configuration.py](../../cleo/desktop/configuration.py) 返回给界面的字段，尤其是展示名称、内部 ID 和密钥状态。

### 消息、审批和停止

1. 从 [server.py](../../cleo/desktop/server.py) 和 [rpc.py](../../cleo/desktop/rpc.py) 定位请求，由 `DesktopService.stream_turn` 登记运行。
2. [turn_hooks.py](../../cleo/desktop/turn_hooks.py) 准备输入，[commands.py](../../cleo/desktop/commands.py) 处理桌面命令。普通输入进入 [agent_system.py](../../cleo/desktop/agent_system.py)。
3. [AgentService](../../cleo/harnesses/service.py) 调用 provider。把原生输出转换成公共事件后，桌面端按稳定 ID 更新消息和工具行。
4. 处理中途交互时，分别跟踪 [审批](../../cleo/harnesses/approvals.py)、[提问](../../cleo/harnesses/questions.py) 和 [Steer](../../cleo/desktop/steering.py)。取消时检查等待中的请求、前台回复和后台任务分别如何结束。

Claude 的前台回复结束时仍可能有后台任务。Codex 的会话读取和写入有不同的锁需求。相关协议见[交互生命周期](harness-lifecycle.md)和[写锁验证](codex-handoff-verification.md)。

### 历史、记忆和归档

- **写入**。从 `SessionStore.append_events` 进入。`native_history` 决定落盘的是原生引用与控制记录，还是完整事件。检查 `turn_id`、原生 ID 和序号是否能匹配。
- **读取**。沿 `SessionStore.read_events` 进入原生引用解析。用 [MemorySources](../../cleo/memory/sources.py) 确认原生目录、项目过滤、版本和分页。工具入口在 [memory_server.py](../../cleo/mcp/memory_server.py)。
- **翻页**。`TimelineIndex` 为不同存储模式选择内存或文件数据库。比较顺序前先检查 epoch，见 [ADR 0029](../adr/0029-timeline-order-epochs.md)。
- **编辑和归档**。消息编辑走 [rewind.py](../../cleo/harnesses/rewind.py)。侧栏归档经 [desktop/archive.py](../../cleo/desktop/archive.py) 管理。测试时分别核对时间线、项目文件和客户端原生记录。
- **迁移**。旧 Chat 的备份和任务恢复在 [store.py](../../cleo/sessions/store.py) 中。覆盖已有目标、重复启动和备份冲突三种情况。

### 蜂群和工作流

[蜂群运行](../../cleo/desktop/swarm_runs.py)可以和前台对话并行。停止主回复、停止蜂群、给子任务插话分别有自己的操作对象。检查父子绑定、权限继承、重复通知和重试时的写入。

[工作流引擎](../../cleo/workflows/engine.py)根据定义快照和结构化回执决定下一步。[桌面执行器](../../cleo/desktop/workflow_runs.py)创建子会话，处理审批、重试和继续。人工审核与分叉复用见[工作流指南](../guide/workflows.md)。

### 新增或修改客户端

| 关注点 | 位置 |
| --- | --- |
| 会话与事件协议 | [provider.py](../../cleo/harnesses/provider.py) · [events.py](../../cleo/harnesses/events.py) · [control.py](../../cleo/harnesses/control.py) |
| 能力与权限 | [capabilities.py](../../cleo/harnesses/capabilities.py) · [runtime_permissions.py](../../cleo/desktop/runtime_permissions.py) |
| SDK 生命周期 | [task_sdk.py](../../cleo/integrations/harnesses/task_sdk.py) · [coding_clients.py](../../cleo/integrations/harnesses/coding_clients.py) |
| OpenCode SDK 通道 | [glm.py](../../cleo/integrations/harnesses/glm.py) · [opencode.mjs](../../cleo/integrations/harnesses/opencode.mjs) |
| ACP 启动和续聊 | [acp.py](../../cleo/integrations/harnesses/acp.py) |
| 入口、连接状态和使用提示 | [任务预设](../../cleo/desktop/task_harnesses.py) · [客户端提示](../../ui/src/task-clients.ts) · [客户端指南](../guide/clients.md) |

验收时分别测试新建、恢复、拒绝请求、取消后再发、进程退出。检查同名禁用项、旧会话和未知配置能否保留。模型目录、原生记录读取、权限和工具支持各自单独验证。

## 选择测试

以下路径以仓库根目录为基准，用 `python -m pytest -q` 加对应路径即可运行。

| 修改范围 | 相关测试 |
| --- | --- |
| 启动、协议、命令 | `tests/desktop/test_startup_cost.py`、`tests/desktop/test_rpc_registry.py`、`tests/desktop/test_commands.py` |
| 回合、提问、Steer | `tests/desktop/test_runs.py`、`tests/desktop/test_task_questions.py`、`tests/desktop/test_steering.py` |
| 历史、迁移、归档 | `tests/desktop/test_timeline.py`、`tests/desktop/test_chat_migration.py`、`tests/desktop/test_archive.py` |
| 原生查询和 MCP | `tests/memory/test_native_queries.py`、`tests/integrations/test_memory_mcp.py` |
| 客户端和权限 | `tests/desktop/test_task_harness_selection.py`、`tests/integrations/test_task_sdks.py`、`tests/integrations/test_harness_capabilities.py` |
| 并行执行和工作流 | `tests/desktop/test_background_swarm.py`、`tests/desktop/test_swarm_runs.py`、`tests/workflows/` |

测试用临时项目和临时原生目录。涉及已有账号、原生写锁或真实计费的部分单独记录版本和观察结果。
