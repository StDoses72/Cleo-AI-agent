# MCP 工具

[文档首页](../README.md) · [English](mcp.en.md)

Cleo 为每个会话启动名为 `cleo` 的本地 MCP 服务，提供当前任务需要的工具。电脑操作由单独的 `cleo_computer` 服务提供。这些服务只在 Cleo 的会话中存在，客户端的全局 MCP 配置保持原样。

## 记忆与历史

所有会话可用，只读。使用方法见[记忆与历史](../guide/history.md)。

| 工具 | 作用 |
| --- | --- |
| `memory_list_sources` | 列出可用来源和读取状态 |
| `memory_browse_source` | 分页列出文件、版本、大小和项目路径 |
| `memory_search_history` | 在用户消息和回复中搜索，从新到旧，用 `next_offset` 翻页 |
| `memory_read_source` | 按路径、版本和偏移读取原文 |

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
