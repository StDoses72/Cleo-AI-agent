# 开发任务客户端

[文档中心](../README.md) · [English](task-clients.en.md) · [任务交接](handoff.md)

在输入框下方打开模型菜单，点顶部返回客户端列表，选客户端，再选模型。**客户端**（harness）负责登录、运行工具和保存原生会话。**模型**决定谁回答这条消息。不同客户端可以提供同名模型，账号、用量和权限跟随所选入口。

## 选择客户端

在「设置 → 模型连接 → 开发任务客户端」查看配置提示。表中的 ID 用于识别客户端和关联会话。

| 客户端或账号 | 入口与接入方式 | 本机准备 |
| --- | --- | --- |
| Codex | `codex` · Codex SDK | 用 `codex login` 登录。桌面包带配套 CLI |
| Claude Code | `claude` · Claude Agent SDK | 在 Claude Code 中用 `/login` 确认账号 |
| GLM | `glm` · OpenCode SDK | 安装 Node SDK，在 OpenCode 中选择编程计划和模型。见 [GLM 配置](#glm-的配置) |
| Kimi Code | `kimi` · ACP | 运行 `kimi login` 登录并选择地区，确认 `kimi acp` 可用 |
| MiniMax Code | `minimax` · ACP | 运行 `mcode login` 并确认地区。Cleo 通过 `mcode acp --no-ptc` 直接提供 MCP 工具 |
| Qwen Code | `qwen` · ACP | 在 Qwen Code 中用 `/auth` 选择账号。Cleo 通过 `qwen --acp` 读取可用模型 |
| GitHub Copilot | `copilot-sdk` · Python SDK | 运行 `copilot login`，为 SDK 1.0.35 配置 CLI 1.0.112 |
| GitHub Copilot | `copilot` · ACP | 运行 `copilot login`，确认组织允许使用 CLI，并检查 `copilot --acp --stdio` 是否可用 |
| Google 个人账号 | `antigravity` · ACP | 安装 Antigravity CLI，运行 `agy acp --login` |
| Gemini API 或 Google Cloud | `antigravity-sdk` · Antigravity SDK | 设置 `GEMINI_API_KEY` 或配置云项目和应用默认凭据 |
| Gemini CLI | `gemini` · ACP | 在 Gemini CLI 中完成授权，确认 `gemini --acp` 可用 |
| OpenCode | `opencode` · ACP | 在 OpenCode 中配置提供方和模型，确认 `opencode acp` 可用。模板中此项默认关闭，使用时改为 `enabled: true` |
| Grok | `grok` · ACP | 在 Grok 客户端中登录，确认 `grok agent stdio` 可用 |

Cleo 的 Python 环境提供表中的 Python SDK。外部命令需要在桌面进程的 `PATH` 中。`harnesses.json` 中的同名配置优先，包括命令参数和 `enabled: false`。预设保存方式和自定义 ACP 示例见[配置参考](../CONFIGURATION.md)。

## 几个容易混淆的入口

- **开发任务与模型连接**。在任务里选择客户端，沿用该客户端的登录。「设置 → 模型连接」里添加的 API 或订阅配置供 Cleo 自己的调用使用，例如任务边界判断。详见[连接设置](../SUBSCRIPTION_CHAT.md)。
- **GLM 与 OpenCode**。`glm` 通过 SDK 在 `data/opencode/` 下按会话保存数据。已有的 `glm.db` 仍可用于恢复原会话。`opencode` 使用 ACP。继续旧任务时保留原入口。
- **Swarm 中的千问模型**。指定模型时使用 Qwen Code 模型列表返回的完整 ID，保留客户端给出的前缀和后缀。
- **Copilot 两种接入**。`copilot` 和 `copilot-sdk` 的会话 ID 各自独立。SDK 的 CLI 查找顺序为 `COPILOT_CLI_PATH`、SDK 缓存、`PATH` 上的 `copilot-1.0.112`、`copilot`。
- **已配置与已登录**。「账号未验证」表示检测到了配置。先在客户端检查账号、地区、模型和额度。「未连接」时先检查命令路径、配置和版本。macOS 从 Finder 启动时的路径见[平台说明](../PLATFORMS.md)。

### GLM 的配置

1. 在可信的 OpenCode 用户配置里设置国内 `zhipuai-coding-plan` 或国际 `zai-coding-plan`，添加该计划提供的模型。可用 `OPENCODE_CONFIG` 指定文件。
2. 在 OpenCode CLI 旁安装 `@opencode/sdk@2.6.6`，或将 `CLEO_OPENCODE_SDK` 指向包含该包 `package.json` 的绝对目录。
3. 选择 `glm`，按完整的 `提供方/模型` 确认地区。列表为空时先检查该计划的模型配置。

## 工具与权限

| 任务需要 | 选择依据 |
| --- | --- |
| 编辑之前的用户消息、回合内 Steer、结构化问答 | Codex 和 Claude Code 提供这三项能力 |
| 对客户端发出的权限请求逐次决定 | Qwen、GLM、MiniMax 和 Copilot SDK 可将原生权限请求交给 Cleo。客户端可自行放行部分只读工具 |
| 使用 Cleo 的记忆、电脑或委派工具 | Qwen 和 MiniMax 通过 ACP 加载对应的 MCP 服务，GLM 通过 OpenCode SDK 注册。可用工具取决于当前任务启用的服务 |
| 工作流或子任务强制只读 | Codex、Claude Code 和 Antigravity SDK 支持只读步骤。蜂群子任务继承父会话的只读要求 |

## 本地验证与账号验收

本地验证使用模拟服务，各客户端的版本和测试方式如下。

| 客户端 | 测试组合 |
| --- | --- |
| GLM | Node.js 24.22.3 和 OpenCode SDK 2.6.6 |
| Kimi Code | CLI 2.10.1，使用 ACP。该版本不接受旧 Node SDK 的 Wire 启动参数 |
| MiniMax Code | mcode 0.8.9，使用 ACP |
| Qwen Code | CLI 0.30.8，使用 ACP |
| GitHub Copilot | SDK 1.0.35 和 CLI 1.0.112。CLI 1.0.129 与该 SDK 的协议不匹配 |

Qwen、MiniMax 和 GLM 在首轮和恢复原生会话后都通过 MCP 调用了 `memory_list_sources`。Kimi、GLM 和配对版 Copilot 还测试了拒绝写入和取消后再发。GLM 拒绝工具后结束本轮。一次 Qwen 对话可能产生多次请求。

用真实账号验收时，可按以下步骤记录结果。

1. 在官方客户端核对账号、地区、计划、用量和额外收费设置。记录客户端版本、模型和测试前用量。
2. 在临时项目新建 `sample.txt`，写入任意短句。让客户端只读文件并复述内容。关闭、重新打开同一任务，追问第一轮的短句。
3. 在支持逐次审批的客户端分别拒绝和允许一次修改，检查文件内容。取消一轮后再发。
4. 试一次[客户端交接](handoff.md)，检查原任务和简报。对照官方用量页记录测试后的消耗。报告保留版本、地区、模型、结果和费用归属，省略凭据和登录链接。

实现入口见[客户端注册](../../cleo/desktop/task_harnesses.py)和[能力声明](../../cleo/harnesses/capabilities.py)。
