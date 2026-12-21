# Cleo 文档

[English](README.en.md) · [项目首页](../README.zh-CN.md) · [下载](https://stdoses72.github.io/Cleo-AI-agent/) · [更新日志](../CHANGELOG.md)

第一次使用，从[快速开始](guide/getting-started.md)进入。

## 使用指南

| 主题 | 内容 |
| --- | --- |
| [快速开始](guide/getting-started.md) | 安装、打开项目、发出第一条任务、从源码运行 |
| [安装](guide/installation.md) | 各平台的安装器、数据目录、下载脚本、卸载 |
| [客户端](guide/clients.md) | 各编程客户端的登录方式和能力对照 |
| [任务交接](guide/handoff.md) | 在同一条对话里换客户端 |
| [审查与提交](guide/review.md) | 查看差异、行内评论、提交、PR、worktree、GitHub 列表 |
| [蜂群协作](guide/swarm.md) | 把一个目标分给多个 agent |
| [蜂群的模型选择](guide/swarm-models.md) | 参考模型、偏好和评测数据 |
| [工作流](guide/workflows.md) | 保存并重复运行一套步骤 |
| [电脑操作](guide/computer-use.md) | 内置浏览器、你的 Chrome / Edge、Windows 桌面 |
| [本机 skills](guide/skills.md) | 在任务里调用 Claude 和 Codex 的 skills |
| [记忆与历史](guide/history.md) | 查找过去的对话、备份与恢复 |
| [用量](guide/usage.md) | 上下文占用、账号额度、token 报表 |
| [更新与恢复](guide/updates.md) | 更新、切换版本、启动恢复、存储清理 |

## 参考

| 主题 | 内容 |
| --- | --- |
| [配置](reference/configuration.md) | 配置文件、环境变量、字段说明 |
| [权限](reference/permissions.md) | 权限档位、各客户端的审批选项、蜂群与工作流的权限 |
| [命令与快捷键](reference/commands.md) | 斜杠命令和键盘快捷键 |
| [模型连接](reference/model-connections.md) | API 密钥与账号登录 |
| [MCP 工具](reference/mcp.md) | 会话内的 Cleo 工具和独立 MCP 命令 |

## 开发

| 主题 | 内容 |
| --- | --- |
| [参与贡献](../CONTRIBUTING.md) | 提交 issue 和 PR |
| [开发指南](development/README.md) | 环境、代码地图、测试、文档约定 |
| [架构](development/architecture.md) | 组件、数据流和存储 |
| [后端代码导读](development/backend.md) | 按问题定位代码 |
| [桌面端](../ui/README.md) | Electron 与 React 子系统 |
| [构建与发布](development/releasing.md) | 依赖锁定、打包、发布流程 |
| [程序版本库](development/version-store.md) | 版本切换与运行环境的磁盘格式 |
| [架构决策记录](adr/README.md) | 每项决策的背景和取舍 |

专题资料：[客户端交互生命周期](development/harness-lifecycle.md)、[Codex 会话交接验证](development/codex-handoff-verification.md)、[后端行为基线](development/characterization-tests.md)、[电脑操作评测](development/computer-use-benchmark.md)。

各版本的发布说明在 [releases/](releases/)，早期设计稿和调研在 [archive/](archive/README.md)。
