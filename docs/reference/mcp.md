# MCP 工具

[文档首页](../README.md) · [English](mcp.en.md)

Cleo 为每个会话启动名为 `cleo` 的本地 MCP 服务，提供当前任务需要的工具。电脑操作由单独的 `cleo_computer` 服务提供。这些服务只在 Cleo 的会话中存在，客户端的全局 MCP 配置保持原样。

## 记忆与历史

所有会话可用，只读。使用方法见[记忆与历史](../guide/history.md)。

| 工具 | 作用 |
| --- | --- |
| `memory_list_sources` | 列出可用来源和读取状态 |
| `memory_browse_source` | 分页列出文件、版本、大小和项目路径 |
| `memory_search_history` | 按短语和多个关键词查找消息及相关会话 |
| `memory_read_source` | 按路径、版本和偏移读取原文 |

### 历史搜索

```json
{"query":"docker build","keywords":["docker","amd64","course-project"]}
```

至少提供 `query`（连续短语）或 `keywords`（独立关键词）之一，匹配时忽略大小写。可用 `source`（`codex` 或 `claude`）、`role`（`user` 或 `assistant`）和精确的 `project_path` 限制范围。默认排除已绑定的当前原生会话，无法识别时返回 `current_session: "unbound"`。查本轮时传 `exclude_current_session: false`。

- `exact_matches` 返回含短语的消息。`keyword_matches` 返回其余至少命中两个不同关键词的消息，只传一个关键词时命中该词即可。
- `conversations` 仅返回元数据，支持跨消息、标题和工作目录匹配。用本页的 `session_ref` 关联 `ref`。会话的 `file` 指向原始记录，消息另带 `file` 时优先使用消息上的路径。只有工作目录提供了标题和正文缺少的匹配线索时才返回 `cwd`。
- 用 `file` 和 `line` 核对原文。行号从 1 开始，`matched_lines` 最多列出会话文件中的 5 个相关行号。`timestamp` 保留原记录中的消息时间（如果有）。标题和关键词仍参与检索，结果中省略标题、命中词列表和消息序号。文件变化后请重新搜索以确认位置。
- `limit` 默认每组 5 条，关联会话会随消息一起返回。单条正文最多 200 tokens。`token_budget` 默认 2,000，允许 512–5,000，按紧凑 JSON 和 o200k_base 计量。缺少本地词表时用 UTF-8 字节数保守计量，不下载词表。
- `totals` 是分页前的命中数。保留原参数并把 `next_cursor` 传给 `cursor` 翻页。返回 `stale` 时重新查询。
- 只有带 `cursor` 的请求会复用本次搜索的排序结果。翻页时会校验命中文件，文件变化或消失时返回 `stale`。不带游标重新搜索即可看到新增会话。
- 每个 MCP 会话在内存中最多缓存 3 次搜索，合计上限 2 MiB。翻完末页或闲置 120 秒后释放。容量不足时优先淘汰最久未用的结果。单页、部分失败或过大的结果不缓存。缓存失效或进程重启后，Cleo 会重新搜索并校验游标。
- 仅搜短语时传 `keywords: []` 即可精简输出。省略 `keywords` 时另附旧版 `matches`，保留 `source_id`、`offset` 和 `next_offset` 的兼容性。旧版命中的 `entry`、`version` 和字节偏移 `offset` 可用于 `memory_read_source` 回读。

## 蜂群

主对话和规划者可用。

| 工具 | 作用 |
| --- | --- |
| `swarm_runtime_options` | 查看候选模型、评测参考和近期成员 |
| `swarm_start` | 提交任务图。默认在后台运行，`background=false` 时等待结果 |
| `swarm_status` | 查看进度 |
| `swarm_retry` | 重试未完成的任务 |
| `task_set_title` | 为当前目标命名，仅主对话 |

## 工作流

| 工具 | 可用于 |
| --- | --- |
| `workflow_submit_verdict` | 评审步骤，交回通过或需要修改 |
| `workflow_submit_items` | 产出清单的步骤 |

## 交接

| 工具 | 作用 |
| --- | --- |
| `handoff_read` | 读取交接快照 |
| `handoff_search` | 在快照中搜索 |

## 独立命令

安装 Cleo 的 Python 包后，其他 MCP 客户端可以直接启动这两个 stdio 服务。

| 命令 | 工具 |
| --- | --- |
| `cleo-codex-mcp` | `codex` 运行一个 Codex 回合，`codex-reply` 继续它 |
| `cleo-memory-mcp` | 上面的四个 `memory_*` 工具 |

```json
{
  "mcpServers": {
    "cleo-memory": {
      "command": "cleo-memory-mcp",
      "args": ["--memory-root", "/path/to/Cleo/memory"]
    }
  }
}
```

`cleo-memory-mcp` 还接受 `--codex-home` 和 `--claude-home`。
