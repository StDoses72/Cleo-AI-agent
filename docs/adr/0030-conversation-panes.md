# 0030. 两栏共享会话数据，各自维护阅读位置

- **Status**: Accepted
- **Date**: 2026-12-23

## Context

[ADR 0008](0008-single-sidebar-flat-ui-and-review-loop.md) 保留单一侧栏。用户希望在同一个窗口里同时跟进两个任务。桌面后端刷新列表时只为一个任务提供完整记录，其他任务只有摘要。原先切换任务还会清空未运行会话的时间线。

## Decision

窗口默认单栏，标题栏增加标签组。分组按项目 ID 区分，两个仓库即使都在 main 分支也分开。一个会话在窗口里最多占一个标签。拖动改变显示位置，工作目录、运行和审批仍归原会话。关闭标签保留会话。

两栏各有一个历史分页控制器，共用会话数据、请求队列和运行锁。事件按会话 ID 寻找当前所在栏。检查器和审批快捷键跟随焦点，另一栏收到提问时不能抢焦点。

## Alternatives considered

每栏各建一个完整工作区会重复恢复运行和处理审批。只在前端复制消息列表，又无法在两侧独立翻阅历史和接收输出。

## Consequences

最近六个标签保留受限的历史窗口，以便按行恢复位置。超过这个范围重新读入历史。分屏不会隔离文件，两个写入任务要隔离时仍需使用不同的工作树。

## References

- `ui/src/session-tabs.ts`、`ui/src/useCleoWorkspace.ts`、`ui/tests/session-tabs.smoke.mjs`
- [快速入门](../guide/getting-started.md)
