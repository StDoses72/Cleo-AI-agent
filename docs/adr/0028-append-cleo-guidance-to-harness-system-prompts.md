# 0028. 在 Claude Code 和 Codex 的原生系统提示词后追加 Cleo 的说明

- Status: Accepted
- Date: 2026-12-09

## Context

Cleo 托管的 Agent 需要知道一些和原生客户端不同的地方：回复按 Markdown 渲染、本地文件要写成 Markdown 链接才能点、`cleo-demo` 演示、问答选择器、运行中插入的消息、每轮的撤销快照、后台任务在回合结束后停止、消息前的偏好和交接简报。

当时的状态：

- Claude 会话在 `ClaudeAgentOptions` 里没有设置 `system_prompt`。SDK 在这种情况下给 CLI 传 `--system-prompt ""`（`claude_agent_sdk/_internal/transport/subprocess_cli.py`），会话没有 Claude Code 自己的系统提示词。
- Codex 线程没有 `developer_instructions`，只有 Codex 自带的基础提示词。其中写着「输出是纯文本，由 CLI 排版」「把路径放进行内代码就能点击」，这两条在 Cleo 里都不成立。
- Cleo 的说明只经两条路到达 Agent：MCP 服务的 instructions（ADR 0027 的演示格式在这里），以及每轮拼在用户消息前的偏好、交接简报。上面列的大部分内容没有告诉 Agent。
- Codex 是否把 MCP 服务的 instructions 交给模型没有验证过（#177 的 A10）。

## Decision

1. **说明文本**：`cleo/harnesses/guidance.py` 的 `GUIDANCE`，英文，按当前界面语言填入语言名。工具怎么用仍由各 MCP 服务自己的 instructions 说明。
2. **Claude**：`system_prompt={"type": "preset", "preset": "claude_code", "append": host_guidance()}`。会话同时恢复 Claude Code 的默认系统提示词。
3. **Codex**：`thread/start` 和 `thread/resume` 传 `developerInstructions`。线程参数会替换 `config.toml` 里的 `developer_instructions`（`codex-rs/app-server/src/request_processors/thread_processor.rs` 把它放进 `ConfigOverrides`），所以先放用户自己的，再接 Cleo 的（`codex_developer_instructions()`）。
4. **不重复**：Claude 和 Codex 启动 `cleo-memory` 时带 `--host-guidance`，服务的 instructions 不再含演示格式。ACP 类 harness 没有这段系统提示词，仍从服务读到演示格式。
5. **工作流节点**：节点会话收到的第一条消息开头说明它是无人值守的节点，不要提问、不要调用 `ExitPlanMode`，并按节点权限说明能否改文件（`cleo/workflows/handoff.py`）。只放在节点消息里，因为建立会话时还不知道它是不是节点。

## Alternatives considered

- **只放在 MCP 服务的 instructions 里**：依赖 harness 把它交给模型，Codex 未验证；内容也只适合讲工具用法。
- **每轮拼在用户消息前**：一定能送到，但每轮都占上下文，还会出现在原生客户端的会话历史里。
- **自定义 `system_prompt`，只放 Cleo 的说明**：Claude 会继续缺少 Claude Code 原生的工具和 git 规则。
- **写进 `CLAUDE.md` 或 `AGENTS.md`**：会改用户自己的文件。

## Consequences

- Claude 会话的系统提示词多出 Claude Code 默认的部分，行为更接近原生客户端，每次请求的提示词也更长（可被缓存）。
- Claude SDK 默认在会话首次启动时固定系统提示词，已有会话要到压缩之后才会用上新文本；新会话立即生效。
- 对已经在运行的 Codex 线程执行 `thread/resume` 时，`developerInstructions` 会被忽略，线程保留启动时的说明。
- 只读取 `config.toml` 顶层的 `developer_instructions`；用户在 profile 里写的不会被带上。
- 说明里的界面语言在会话建立时确定，之后切换界面语言不会改变已有会话。

## Integration note (v0.17.0)

合入时，Cleo 已不再在消息前拼接项目偏好（改为按需查询原生记忆与历史）。说明里「消息前的内容」一节相应只讲交接简报，查找过往讨论改为指向 `cleo_memory` 的原生历史与记忆检索。`--host-guidance` 排在会话绑定参数之前。

## References

- `cleo/harnesses/guidance.py`
- `cleo/integrations/harnesses/claude.py`（`ClaudeAgentOptions`）、`cleo/integrations/harnesses/codex.py`（`_open_thread`、`_manual_thread`）
- `cleo/mcp/memory_server.py`（`--host-guidance`）、`cleo/integrations/harnesses/memory.py`
- `cleo/workflows/handoff.py`
- `tests/integrations/test_demo_instructions.py`、`tests/workflows/test_handoff.py`
- ADR 0027、#177、#270
