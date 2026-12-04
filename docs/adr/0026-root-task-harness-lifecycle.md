# 0026. 派生会话归属顶层任务，由各 Harness 适配器在任务内复用兼容的运行时

- **Status**: Proposed
- **Date**: 2026-12-03

## Context

用户可以在 Cleo 中独立创建任务，也可以让任务派发子任务或运行 Workflow。后两者都可能产生自己的模型会话。当前 Workflow 节点和路由子任务先创建原生会话，再写入父会话 ID。MCP 派发还会在自己的进程中构建 adapter。因此仅在某个 adapter 对象中缓存 client，无法覆盖所有派发入口。

在 macOS 上以 Codex SDK/CLI 0.172.0、Cleo 记忆与计算机 MCP 服务测试 8 个并发会话，独立和共享 app-server 的空闲进程树 RSS 中位数分别为 2,233 和 1,694 MiB。已有 4 个会话时追加第 5 个的中位数为 406 和 386 ms。共享 client 的同步审批回调等待 1.5 秒时，另一个会话的固定回复耗时从 138 增至 1,503 ms。该实验比较了单组共享与每会话独占，跨根任务分组和其他 Harness 的效果仍需实测。

## Decision

每个由用户独立开启的顶层任务拥有自己的运行时资源。Cleo 在创建或恢复会话前确定顶层任务 ID，并把它传过桌面、Workflow 和 MCP 派发入口。多层委派继承同一个顶层任务 ID，同时保留直接父会话 ID。用户主动 fork 出独立任务时，新任务拥有自己的运行时，来源链接仍可用于导航。旧记录可用委派或 Workflow 记录确认归属；归属不明时按独立任务打开。

顶层任务中的每个子会话都有独立的会话标识、历史、工作目录和授权。运行时按需启动。只有顶层任务、实际后端实例以及账号和进程级配置兼容时，适配器才可复用进程或连接。能由后端按会话兑现的模型、工作目录、MCP 工具身份和审批设置随会话传入。只能在进程启动时设置的差异需要独立实例。切换 Harness 时，顶层归属延续；被切走的后端若有活跃子任务，继续为它们服务。

拥有运行时的 Cleo 后端负责协调创建与释放。来自独立 MCP 进程的派发请求应通过可信的父会话绑定回到该所有者，顶层 ID 不能由模型指定。并发首次申请同一实例时只启动一次。关闭子会话释放它自己的资源；停止 Workflow 依运行记录取消其活动节点。整组空闲后才回收共享进程。Codex 的写锁仍须按单个 thread 验证释放，特别是同组兄弟会话仍活跃时，见 ADR 0025。

### 各适配器的起点

| 后端 | 当前实现 | 采用共享前要验证的能力 |
|---|---|---|
| Codex | 每个已打开会话各持有一个 SDK client 和 app-server | 在同一 app-server 中建立独立 thread；审批等待期间持续分发其他 thread 的事件；按 thread 释放写锁 |
| Claude Code | 每个会话建立一个 ClaudeSDKClient 连接 | 证明同一宿主能同时承载两个独立对话，并正确区分输出、问题、审批与 interrupt。向同一对话追加输入属于 steer，不能充当第二个会话 |
| ACP | 适配器为会话启动 agent 进程，并在连接上创建原生 session | 按具体 CLI 与版本验证多 session 并发和回调归属。单连接能返回两个 session ID，只证明能创建它们 |
| Antigravity SDK | 每个 Cleo 会话创建 Agent 并打开 conversation | 验证同一 Agent 的多 conversation 能力、启动时模型与工作区配置、工具回调及取消范围 |

未通过共享验证的适配器继续为每个子会话建立独立运行时，同样遵守顶层归属、独立取消和恢复规则。

## Alternatives considered

- 全应用共享一个后端进程，独立主任务会一起受到进程故障或事件读取阻塞影响。
- 所有后端永久采用每会话独占，在原生多会话能力成熟时，Workflow 并行运行仍要重复承担后端进程开销。
- 直接沿所有父会话链接寻找根，会把用户独立创建的 fork 当作原任务的运行资源。

## Consequences

共享使故障范围扩大到同一顶层任务内使用该实例的会话。实例异常退出后，要逐会话核对原生历史和未完成请求；缺少送达确认的消息应保留待核对状态。其他顶层任务应能继续发送和取消。

新适配器或现有适配器启用共享时，使用相同的验收场景：

1. 创建两个顶层任务 A、B。A 同时通过 Workflow 和 MCP 委派创建同后端子会话。核对顶层归属、实际进程数和各自的原生会话 ID。
2. A 的一个子会话等待人工审批，另一个子会话及 B 持续输出、接收指令并可单独停止。两个不同会话同时发起审批时，逐项核对操作、请求 ID 和批准结果。
3. 使用不同工作目录与权限的兄弟会话执行受控操作，验证工作目录、工具身份和权限实际生效。关闭父任务视图后仍能处理活跃子节点的请求。
4. 分别验证单会话释放、取消整个 Workflow、运行时退出以及重启后恢复。核对其他顶层任务、已保存输出和消息投递次数。
5. 在相同工具与模型配置下记录独占和共享两组的进程树内存、新建会话耗时及审批期间的兄弟会话响应时间。按具体后端记录验证版本与结果。

## References

- [Workflow 执行语义](0021-workflow-execution-semantics.md) · [Codex 单写者交接](0025-codex-single-writer-handoff-and-send-stages.md)
- [Workflow 节点](../../cleo/desktop/workflow_runs.py) · [子任务路由](../../cleo/routing/execution.py) · [MCP 父会话绑定](../../cleo/routing/tools.py)
- [Codex](../../cleo/integrations/harnesses/codex.py) · [Claude](../../cleo/integrations/harnesses/claude.py) · [ACP](../../cleo/integrations/harnesses/acp.py) · [Antigravity SDK](../../cleo/integrations/harnesses/antigravity.py)
