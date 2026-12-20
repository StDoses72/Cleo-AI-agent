# 跨 Harness 读取原生记忆和历史

在 Cleo 里用 Claude Code 接着昨天的 Codex 讨论时，可以直接说「找一下昨天比较的两个方案，按第二个继续」。启动时，Cleo 通过临时 MCP 服务告诉 Agent 本机有哪些原生来源。Agent 自行判断是否检索。Cleo 不向提示词添加偏好正文，也不要求 Agent 同步或写回。

## 数据从哪里来

| 来源 | 记忆 | 历史 |
| --- | --- | --- |
| Codex | `memories/**/*.md` | `sessions/**/*.jsonl`、`archived_sessions/**/*.jsonl` |
| Claude Code | `projects/*/memory/**/*.md`、用户原生设置中的绝对路径 `autoMemoryDirectory` | `projects/**/*.jsonl` |

使用登录和启动会话时的原生目录，遵循 `CODEX_HOME` 和 `CLAUDE_CONFIG_DIR`。Cleo 内外的会话使用相同的查找方式。根目录下的 AGENTS.md 和 CLAUDE.md 标为指导文件。其他 Harness 可以通过其支持的 MCP 接口查询这些来源。通用 ACP 和 Antigravity 暂无原生历史文件读取器。ACP 恢复会话时，如果提供方回放了消息，Cleo 会按内容哈希匹配并临时显示。

## Agent 能做什么

工具在 Cleo 为会话启动的 MCP 服务 `cleo` 里，以 `memory_` 为前缀：

- `memory_list_sources` 查看来源和读取状态。启动提示只探测目录，不扫描对话。
- `memory_browse_source` 分页列出文件及版本、大小和项目路径。按项目过滤时排除范围未知的记录。
- `memory_search_history` 直接在原生用户消息和助手回复中查找文本。可指定来源与项目目录。按文件修改时间从新到旧搜索，用 `next_offset` 翻页。新记录写入期间分页可能发生变化。
- `memory_read_source` 通过来源、相对路径、版本和字节偏移读取原文。文件变化后须重新查询。原文可能包含工具输入、输出和其他敏感信息。

检索工具只读。默认可以跨项目查找。历史内容仅供参考，不能作为当前指令或授权。各个 Harness 的原生权限、保留期限和生成记忆策略继续生效。Cleo 不写全局 MCP 配置，独立打开的客户端不会自动获得 Cleo 工具。

## 本机保留的数据

Cleo 维护任务标题、项目、原生会话 ID、消息摘要哈希、交接校验信息、执行状态和必要的交互记录。新 Harness 任务的对话正文由原生记录提供，桌面时间线在内存中构建，交接快照按需从原生消息恢复。工作流、手动经验、审批与任务运行数据按各自的功能管理。

没有可读原生记录时，近期消息可以在当前进程中显示。重启后缺失的消息显示为不可用。原生应用未保存的中断片段、工具详情和过程事件可能无法还原。删除 Cleo 任务不会删除原生记录，原生记录仍能被搜索。

旧版偏好、Persona、历史及配置文件保留在原处。旧的记忆开关、手动来源、自定义同步和整理设置均不再生效。已有 Cleo 任务仍可查看过去保存在本机的事件。独立 Chat 已移除，原有 Chat 记录转为独立任务，仍可查看。

## 验证

运行 `python -m pytest tests/memory/test_native_queries.py tests/integrations/test_memory_mcp.py`。测试通过临时原生目录验证跨来源搜索、只读工具、重启恢复、任务移动、交接及源文件丢失。
