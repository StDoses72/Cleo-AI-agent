# 跨 Harness 读取原生记忆和历史

[文档中心](README.md) · [English](MEMORY_READING.en.md) · [同一任务内交接](harness/handoff.md)

在 Cleo 里用 Claude Code 接着昨天的 Codex 讨论时，可以直接说「找一下昨天比较的两个方案，按第二个继续」。支持 Cleo MCP 的客户端启动时会收到本机可用来源的说明。Agent 自行判断是否检索。Cleo 不向提示词添加偏好正文，也不要求 Agent 同步或写回。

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

## 对话保存在什么地方

Cleo 保存项目、任务标题、原生会话 ID、运行状态和交接记录。工作区里的代码由文件系统和 Git 管理。

| 记录 | 重新打开时从哪里读取 |
| --- | --- |
| 使用原生历史的任务 | `events.jsonl` 保存控制记录和消息引用。Codex 和 Claude Code 的正文按引用从原生文件读取 |
| ACP 和 Antigravity | 会话可以由客户端按原生 ID 继续。当前没有对应的原生文件读取器，ACP 恢复时可用回放的消息临时补齐正文 |
| 使用普通事件日志的任务 | 从 Cleo 事件记录读取消息和工具事件。旧任务可能同时包含两种记录 |
| 索引和界面状态 | `memory/sessions.sqlite3` 用于定位任务，`data/runtime.json` 保存导航。两者都无法单独恢复对话 |

## 备份和恢复

1. 让正在执行的任务结束，退出 Cleo 和正在写入同一目录的客户端。根据[配置位置](CONFIGURATION.md)确认实际使用的数据根目录。
2. 保留 Cleo 的配置、`memory/`、`data/`、技能和工作区。使用自定义目录时一并备份。项目代码、原生会话与记忆分别保存，留意原生目录内的账号数据。
3. 在新环境恢复原有目录结构，确认客户端使用的原生目录和项目路径。打开一条旧任务，核对正文、文件和最近一次交接，再继续工作。

**任务还在，消息缺失**。先确认 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 和对应的原生记录是否还在。当前进程看得到的中断片段、工具细节或回放消息，重启后可能显示为不可用。删除 Cleo 任务后，原生记录仍可能被检索。

**旧版数据**。过去的 Chat 对话已经迁移到「独立任务」，原数据备份在 `backups/chat-migration/` 下。旧版偏好文件、Persona 和整理配置保留在原处。当前版本按需查询原生来源。切换[程序版本](program-versions.md)时沿用当前数据。

## 验证

运行 `python -m pytest tests/memory/test_native_queries.py tests/integrations/test_memory_mcp.py`。测试通过临时原生目录验证跨来源搜索、只读工具、重启恢复、任务移动、交接及源文件丢失。
