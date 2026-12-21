# 本机 skills

[文档首页](../README.md) · [English](skills.en.md)

在 Claude Code 或 Codex 任务里输入 `/`，可以搜索并调用本机的 skills。用方向键和 Enter 选择，补充参数后发送：

```text
/eli5 解释这个模块的缓存策略
```

Cleo 读取对应的 `SKILL.md`，随消息交给客户端，并在对话里保留调用记录和来源路径。同一个菜单还列出 [Cleo 命令](../reference/commands.md)和已保存的[工作流](workflows.md)。

## 查找位置

| 客户端 | 用户级 | 项目级 |
| --- | --- | --- |
| Claude Code | `~/.claude/skills` | `.claude/skills` |
| Codex | `~/.codex/skills`、`~/.agents/skills` | `.codex/skills`、`.agents/skills` |

设置了 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME` 时，使用对应目录下的 `skills`。项目级目录从工作目录向上查找到 Git 根目录。

每个 skill 是一个包含 `SKILL.md` 的文件夹。菜单列出可由用户调用的 skills，`user-invocable: false` 的条目由客户端自行触发。同名的 skills 显示为 `/skill:名称:id`，悬停可以查看路径。

安装新的 skill 后，重新打开对话即可看到。skill 在当前任务的[权限](../reference/permissions.md)下运行。
