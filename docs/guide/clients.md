# 客户端

[文档首页](../README.md) · [English](clients.en.md)

**客户端**（harness）负责登录、运行工具和保存原生会话，**模型**负责回答。Cleo 沿用每个客户端自己的账号、额度和模型列表。

在输入框下方打开模型菜单，点顶部返回客户端列表，选客户端，再选模型。

## 内置客户端

| 客户端 | ID | 接入方式 | 准备 |
| --- | --- | --- | --- |
| Codex | `codex` | Codex SDK | `codex login`。桌面版自带 CLI |
| Claude Code | `claude` | Claude Agent SDK | 在 Claude Code 中运行 `/login` |
| Kimi Code | `kimi` | ACP | `kimi login`，选择地区 |
| Qwen Code | `qwen` | ACP | 在 Qwen Code 中用 `/auth` 选择账号 |
| MiniMax Code | `minimax` | ACP | `mcode login`，确认地区 |
| GLM | `glm` | OpenCode SDK | 配置智谱或 Z.ai 编程计划，见[配置 GLM](#配置-glm) |
| GitHub Copilot | `copilot` | ACP | `copilot login` |
| GitHub Copilot SDK | `copilot-sdk` | Copilot SDK | `copilot login`，使用 CLI 1.0.112 |
| Antigravity · Google 账号 | `antigravity` | ACP | 安装 Antigravity CLI，沿用已登录的账号，也可从[账号登录](../reference/model-connections.md#账号登录)授权 |
| Gemini API、Google Cloud | `antigravity-sdk` | Antigravity SDK | 设置 `GEMINI_API_KEY`，或配置云项目和应用默认凭据 |
| Gemini CLI | `gemini` | ACP | 在 Gemini CLI 中完成授权 |
| Grok | `grok` | ACP | `grok login` |
| OpenCode | `opencode` | ACP | 在 OpenCode 中配置提供方，并在 `harnesses.json` 中设为 `"enabled": true` |

客户端命令需要在桌面进程的 `PATH` 中。其他支持 [Agent Client Protocol](https://agentclientprotocol.com) 的客户端可以在 [`harnesses.json`](../reference/configuration.md#harnessesjson) 里添加。

使用 Google 订阅开发时，从客户端列表选择「Antigravity · Google 账号」，再选 Gemini 模型。打开「用量」可查看客户端提供的五小时和每周已用比例。不同模型组的额度分开显示。

## 连接状态

| 状态 | 含义 |
| --- | --- |
| 未连接 | 检查命令路径、版本和配置 |
| 账号未验证 | 已找到配置，发送消息时由客户端完成验证 |

## 能力对照

| 能力 | Codex | Claude Code | ACP 客户端 | GLM、Copilot SDK | Antigravity SDK |
| --- | :-: | :-: | :-: | :-: | :-: |
| 审批交给你决定 | ✓ | ✓ | ✓ | ✓ | ✓ |
| Cleo 的 MCP 工具 | ✓ | ✓ | ✓ | ✓ | ✓ |
| 作为交接的任一方 | ✓ | ✓ | ✓ | ✓ | ✓ |
| 回合中插话（插入运行） | ✓ | ✓ | 下一轮 | 下一轮 | 下一轮 |
| 编辑旧消息并重发 | ✓ | ✓ | | | |
| 结构化提问 | ✓ | ✓ | | | |
| 强制只读的步骤和子任务 | ✓ | ✓ | | | ✓ |
| 工作流的评审和清单步骤 | ✓ | ✓ | ✓ | | |
| 被其他客户端检索历史 | ✓ | ✓ | | | |
| 速度档位、`/fork`、`/compact` | ✓ | | | | |

各客户端的审批选项见[权限](../reference/permissions.md)。

## 配置 GLM

1. 在 OpenCode 的用户配置里设置 `zhipuai-coding-plan`（国内）或 `zai-coding-plan`（国际），并添加计划提供的模型。`OPENCODE_CONFIG` 可以指定配置文件。
2. 在 OpenCode CLI 旁安装 `@opencode/sdk@2.6.6`，或把 `CLEO_OPENCODE_SDK` 指向包含该包 `package.json` 的绝对目录。
3. 在 Cleo 里选择 `glm`，再选完整的 `提供方/模型`。

GLM 的每个会话在 `data/opencode/` 下有独立的数据库。

## 配置 Copilot SDK

如果登录成功但客户端返回空模型列表，选择「Copilot default」即可让客户端决定模型。登录失败时入口仍显示未连接。

SDK 1.0.35 搭配 CLI 1.0.112 使用。查找顺序是 `COPILOT_CLI_PATH`、SDK 缓存、`PATH` 上的 `copilot-1.0.112`、`copilot`。使用其他 CLI 版本时选择 `copilot`（ACP）。两个入口各自保存会话，继续旧任务时沿用原来的入口。

## 与其他应用共用会话

Codex 和 Claude Code 的会话保存在它们的原生目录里，与命令行和官方桌面应用共用。Codex 会话空闲时，Cleo 会释放写锁，你可以在 Codex 应用或 CLI 里继续同一个线程，再回到 Cleo 时会看到新增的回合。
