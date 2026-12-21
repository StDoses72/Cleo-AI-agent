# 命令与快捷键

[文档首页](../README.md) · [English](commands.en.md)

## 斜杠命令

在开发任务的输入框里输入 `/` 查看菜单。

| 命令 | 作用 |
| --- | --- |
| `/swarm <目标>` | 发起[蜂群](../guide/swarm.md)，也接受 JSON 任务图 |
| `/create-workflow <描述>` | 起草[工作流](../guide/workflows.md) |
| `/workflow <id> <任务>` | 运行已保存的工作流 |
| `/workflow retry` | 继续最近一次工作流运行 |
| `/computeruse <需求>` | [操作浏览器或电脑](../guide/computer-use.md) |
| `/new` | 在当前项目新建任务 |
| `/cwd`、`/cd <路径>` | 查看工作目录；在另一个目录新建任务 |
| `/project`、`/project move <名称>` | 查看项目；把任务移到另一个项目 |
| `/git`、`/diff` | 查看仓库状态；刷新「变更」页 |
| `/model`、`/effort` | 查看或设置模型和思考深度 |
| `/access`、`/approval` | 查看或设置[权限](permissions.md) |
| `/sessions`、`/resume <id>` | 列出任务；打开指定任务 |
| `/resume-native <id>` | 用客户端的原生会话 ID 继续一段会话 |
| `/native <id>` | 查看 Codex 原生会话的内容 |
| `/account` | 查看客户端账号 |
| `/rename <标题>`、`/archive` | 重命名；归档并新建任务 |
| `/fork`、`/compact` | 分叉会话；压缩上下文（Codex） |
| `/help` | 列出命令 |

本机的 [skills](../guide/skills.md) 也在同一个菜单里。

## 快捷键

macOS 使用 ⌘，Windows 和 Linux 使用 Ctrl。按 ⌘/ 或 Ctrl+/ 可以在应用里查看这张表。

| 应用 | |
| --- | --- |
| ⌘K | 搜索命令和对话 |
| ⌘N | 新建任务 |
| Ctrl+Tab、Ctrl+Shift+Tab | 下一个、上一个对话 |
| ⌘B | 显示或隐藏侧栏 |
| ⌘⇧D | 显示或隐藏右侧面板 |
| ⌘, | 设置 |

| 输入框 | |
| --- | --- |
| Enter | 发送；运行中加入队列 |
| ⌘Enter | 插入运行 |
| Shift+Enter | 换行 |
| `/`、`@` | 命令；引用文件 |
| ⌘L | 聚焦输入框 |
| ⌘⇧M、⌘⇧A | 打开模型菜单、权限菜单 |
| Esc | 停止运行 |

| 审查 | |
| --- | --- |
| ↑ ↓ | 移动行光标 |
| Enter 或 C | 评论所选行 |
| ⌘Enter | 保存评论 |
| ← → | 切换右侧标签页 |

一条消息最多附带 20 个文件，每个不超过 50 MB。
