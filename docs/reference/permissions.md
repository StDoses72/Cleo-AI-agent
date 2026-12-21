# 权限

[文档首页](../README.md) · [English](permissions.en.md)

发送消息前，在输入框下方选择任务的权限。选择按任务保存，可以随时调整。

## Codex 和 Claude Code

| 档位 | 行为 | Codex | Claude Code |
| --- | --- | --- | --- |
| 请求批准 | 超出授权的操作由你决定 | `user` + `workspace-write` | `default` |
| 帮我审批 | 由客户端自动审查这些操作 | `auto_review` + `workspace-write` | `auto` |
| 完全访问 | 允许常规的文件、命令和工具操作 | `deny_all` + `full-access` | `bypassPermissions` |

配置模板为 Codex 设置 `workspace-write` 和 `deny_all`：可以修改项目文件，超出范围的请求直接拒绝。「概况」页可以单独设置每一项：

- **Codex** 的 `sandbox` 决定操作范围：`read-only`、`workspace-write` 或 `full-access`。`approval_mode` 决定如何处理超出范围的请求：`user` 交给你，`auto_review` 由 Codex 审查，`deny_all` 拒绝。
- **Claude Code** 还支持 `acceptEdits`（自动允许编辑）、`dontAsk`（拒绝未授权的请求）和 `plan`（计划模式）。

## 其他客户端

ACP 客户端、GLM 和 Copilot SDK 按请求处理：

| 选项 | 行为 |
| --- | --- |
| 手动审批（`user`） | 每个权限请求显示在 Cleo 中，默认选项 |
| 自动允许请求（`auto_allow`） | 自动选择允许 |
| 拒绝审批请求（`deny_all`） | 自动选择拒绝 |

客户端自行放行的只读工具直接执行。Antigravity SDK 提供「请求批准」和「完全访问」两档。

## 处理审批

请求显示在输入框上方，可以允许一次、在本次会话中允许，或拒绝，具体选项由客户端提供。对话同时出现在侧栏「需要你处理」中。

## 蜂群

| 角色 | 职责 | 发起子蜂群 |
| --- | --- | :-: |
| 主对话 | 接收目标，协调并汇总 | ✓ |
| 规划者 | 拆分任务，汇总下级结果 | ✓ |
| 执行者 | 完成分配的任务 | |
| 验证者 | 核对产物，修正范围内的问题 | |

子任务继承主对话的权限，换用其他客户端时映射到对应的档位。主对话为只读时，子任务也保持只读。审批请求会送回发起蜂群的对话。

## 工作流

每一步可以设为只读，或使用上面的档位，默认「帮我审批」。见[工作流](../guide/workflows.md#步骤设置)。

## 电脑操作

访问网站和控制本机需要单独授权，见[电脑操作](../guide/computer-use.md)。
