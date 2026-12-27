# 记忆与历史

[文档首页](../README.md) · [English](history.en.md)

Agent 可以按需检索 Codex 和 Claude Code 在本机保存的记忆与对话，包括在 Cleo 之外进行的。直接提出来就行：

> 找一下昨天比较的两个方案，按第二个继续。

会话开始时，agent 会得知有哪些来源，由它决定何时检索。所有内置客户端都能使用这些工具，例如让 Kimi Code 查找你和 Codex 的讨论。

## 检索范围

| 来源 | 记忆 | 对话 |
| --- | --- | --- |
| Codex | `memories/**/*.md` | `sessions/**/*.jsonl`、`archived_sessions/**/*.jsonl` |
| Claude Code | `projects/*/memory/**/*.md`、设置中的 `autoMemoryDirectory` | `projects/**/*.jsonl` |

路径相对于 `~/.codex` 和 `~/.claude`，或 `CODEX_HOME` 和 `CLAUDE_CONFIG_DIR` 指定的目录。检索是只读的，默认覆盖所有项目；想缩小范围，在请求里说明项目。工具说明见 [MCP 工具](../reference/mcp.md#记忆与历史)。

例如，问「上次在课程项目里怎么构建 Docker 镜像？」时，agent 可以同时搜 `docker build` 和课程名、平台名。Cleo 会返回消息摘录和相关会话的位置。即使关键词分散在同一会话的不同消息中，也能找到会话。会话引用只含元数据。要确认命令是否执行成功，agent 还需要按引用核对原始调用和结果。

默认尝试排除当前原生会话。要找刚才说的话，可以明确要求包含当前会话。搜索覆盖本机原生目录，单独保存在项目中的日志需要另行核对。

## 对话保存在哪里

| 内容 | 位置 |
| --- | --- |
| Codex 和 Claude Code 的消息正文 | 客户端的原生目录，Cleo 按引用读取 |
| 任务、标题、运行状态、交接记录 | Cleo 数据目录的 `memory/` |
| 界面状态、工作流、工具产物 | Cleo 数据目录的 `data/` |
| 配置和 API 密钥 | Cleo 数据目录的 `config/` |
| 代码 | 你的项目目录 |

ACP 和 Antigravity 会话由各自的客户端保存，Cleo 通过会话 ID 继续。数据目录的位置见[安装](installation.md)。

## 归档

右键对话可以归档。把指针移到项目行，点最右侧的「+」新建任务，或点它左边的滑杆图标选择「归档」或「移除项目」。归档后可以立即撤销，之后在「设置 → 已归档」里恢复或删除。

## 备份与恢复

1. 等任务结束，退出 Cleo 和使用同一目录的客户端。
2. 备份 Cleo 数据目录、客户端的原生目录和项目代码。原生目录里包含账号凭据，请妥善保管。
3. 在新环境恢复相同的目录结构，打开一条旧任务核对内容。

消息显示为不可用时，检查 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 和原生记录是否还在原处。旧版 Chat 对话已迁移为「独立任务」，原数据备份在 `backups/chat-migration/`。
