# 0032. 按会话角色和已连接的工具生成启动说明

- **Status**: Accepted
- **Date**: 2027-01-02

## Context

用户说「打开浏览器」时，模型需要知道 Cleo 能直接在工作区开页。仅靠工具参数说明有个问题，模型可能要先搜索工具，才有机会读到说明。本地用 Codex 0.180.0 接入模拟模型时，部分模型的首个请求只含 MCP 服务说明首行的前 250 个字符。原先的记忆说明占满了这段空间，蜂群入口在后面。

客户端可以在用户发第一条消息前预热。派发模式、后台批次状态和电脑操作目标在会话中都能改变。

## Decision

沿用 [0028](0028-append-cleo-guidance-to-harness-system-prompts.md) 的原生提示词入口。启动时用客户端的角色、记忆、交接和电脑工具绑定选择说明。说明将用户意图映射到入口，工具的参数和权限仍以运行时为准。工作流节点保留各自的执行要求，主会话的提问和演示说明只给主会话。

MCP 服务按实际注册的工具组生成简短首行。具体任务开始时再判断能做什么。打开网页先查 `cleo_computer.list_tools`，新建标签时可以直接带网址。需要派发时先查 `swarm_runtime_options`，关闭自动派发或已有后台批次时由主会话继续处理。

## Alternatives considered

- 每轮往用户消息里附加工具目录会重复占用上下文，也会改变历史里保存的请求。
- 在预热时写死派发开关或浏览器目标会让切换后的下一轮收到过时说明。

## Consequences

切换客户端、恢复会话和重连都要保留对应角色。增加工具组时需同时检查注册结果和首行长度。250 个字符是本地观测到的兼容目标，客户端版本变化时需要复查。协议测试能检查模型第一次请求里可见的内容，实际选用工具的频率还需用真实任务评估。

## References

- `cleo/harnesses/guidance.py`、`cleo/integrations/harnesses/memory.py`
- `cleo/mcp/memory_server.py`、`cleo/mcp/computer_server.py`
- `tests/integrations/test_mcp_roles.py`、`tests/integrations/test_computer_codex_protocol.py`
