# 开发任务的订阅与 Harness 接入盘点

2026-12-20 · [#290](https://github.com/StDoses72/Cleo-AI-agent/issues/290) 调研，范围为 Codex 和 Claude Code 以外的客户端。这里记录上游接口和 Cleo 代码现状，尚未用各家的真实账号验证。排序是首轮验证建议，不代表用户量排名或 v1.0 支持承诺。

> 这是接入前的调研记录。已选的首批客户端、当前 SDK 和 ACP 路径以及测试范围见[客户端配置和账号验收](../guide/clients.md)。下方的自定义 ACP 示例会覆盖同名预设。

## 先看用户已经有什么

- **已登录编程客户端**：优先用厂商自己的 CLI 运行 ACP，由 CLI 选择账号、模型和额度。Cleo 只负责会话与交互。先确认该账号在这个客户端有权使用，再检查额外用量和组织策略。
- **有编程套餐专用 Key**：让用户在套餐支持的客户端中配置。与按量 API Key 分开展示。交互式编程、无人值守工作流和批量子任务的适用范围要分别核对。
- **只有 API Key 或云项目**：可以用相应 SDK 或已配置的多模型客户端。不能仅凭能调用同名模型就判断会扣订阅额度。

开发任务入口见 [task_providers](../../cleo/desktop/task_harnesses.py)，「设置 → 模型连接」另走 [subscriptions.py](../../cleo/integrations/subscriptions.py)。新增 ACP 预设不会自动增加设置页登录、原生历史读取或用量显示。

## 已有入口，先检查实际体验

| 客户端 | Cleo 现有路径 | 账号与验证重点 |
| --- | --- | --- |
| Google Antigravity | [`agy acp`](https://antigravity.google/docs/cli/acp/) | 个人账号可先用 `agy acp --login`。核对 [Free / Plus、Pro、Ultra](https://antigravity.google/docs/plans/) 的模型、配额和额外 credits。个人订阅优先指向这里。 |
| Antigravity SDK | [Cleo 适配器](../../cleo/integrations/harnesses/antigravity.py) | 当前实现用 Gemini API Key 或 Google Cloud ADC。与个人登录分开。[SDK 认证](https://antigravity.google/docs/sdk/authentication/) |
| Gemini CLI | `gemini --acp` | [Google 已停止原个人账号路径](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)。保留给有可用配置的用户。核实设置页旧 Google 登录提示，不能把它当作 Pro / Ultra 入口。 |
| GitHub Copilot | [`copilot --acp --stdio`](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | [各档计划](https://docs.github.com/en/copilot/get-started/plans)含 CLI，受额度、模型和组织策略限制。先测现有 ACP，有明确能力缺口再评估 [Copilot SDK](https://github.com/microsoft/copilot-sdk) 与 BYOK。 |
| OpenCode | [`opencode acp`](https://opencode.ai/docs/cli/acp) | 可用 [OpenCode Go](https://opencode.ai/console/go) 或[已配置的提供方](https://opencode.ai/docs/providers)。验证当前 provider 与计费来源。[初始配置](../../cleo/config/settings.py) 的 opencode 条目标为禁用，测试新装与显式禁用的区别，避免覆盖偏好。需要嵌入时另有 [SDK](https://opencode.ai/docs/build/sdk)。 |
| Grok Build / 旧 Cursor CLI | [`grok agent stdio`](https://docs.grok.com/build/cli/headless-scripting#acp) | [统一 CLI 与旧版迁移](https://docs.grok.com/build/whats-new)。先识别安装的版本和账号，再测旧 `cursor-agent acp` 兼容性。不要自动迁移或把两者当作两份独立额度。[旧套餐](https://docs.grok.com/build/agents-window/account/pricing/legacy-cursor-plans) |

## 建议新增的 ACP 验证顺序

优先用用户已安装的可执行文件试验。先跑两轮真实任务，再决定是否展示为内置项。下列命令均为上游入口。

| 顺序 | 候选与命令 | 账号路径 | 首个需要验证的问题 |
| --- | --- | --- | --- |
| 1 | [Kimi Code](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp) · `kimi acp` | [Kimi 会员的编程权益](https://www.kimi.com/en/help/kimi-code/membership-guide)，先在官方 CLI 用 `/login`。直接调用其 API 另需 Key。 | [新旧 CLI 同名](https://www.kimi.com/en/help/kimi-code/cli-migration)，识别版本。新版声明支持历史回放、取消和 MCP，适合首测。 |
| 2 | [Kiro](https://kiro.dev/docs/cli/acp/) · `kiro-cli acp` | `kiro-cli login`，[计划页](https://kiro.dev/pricing/)明确列出 ACP 客户端使用范围。 | 通过原生接口测试工作区信任、MCP、会话加载。V2 和 V3 的模型选择方式不同。 |
| 3 | [Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/) · `qwen --acp` | [chat.qwen.ai Plus / Pro 登录](https://qwenlm.github.io/qwen-code-docs/zh/users/configuration/auth/)与地区相关的 Token Plan、标准 API 分开。 | 在 CLI 中交互登录，验证 ACP 子进程是否复用。旧免费 OAuth 已停用。[账号说明](https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/) |
| 4 | [JetBrains Junie](https://junie.jetbrains.com/docs/junie-cli-acp.html) · `junie --acp true` | [JetBrains 账号或 BYOK](https://junie.jetbrains.com/docs/junie-cli.html) | 同一模型同时配置订阅与 BYOK 时，官方说明优先扣 BYOK。验证用户能否识别实际来源。 |
| 5 | [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) · `mcode acp --no-ptc` | `mcode login`，选择地区，[Token Plan](https://platform.minimax.io/subscribe/token-plan) 或 BYOK。另有 Node.js / Python 接口。 | 确认地区、ACP 模型切换及用量回报。 |
| 6 | [Qoder](https://docs.qoder.com/cli/acp) · `qoder --acp` | `qoder login` 与 ACP 共享登录，[套餐与额外 credits](https://docs.qoder.com/cli/glossary)。 | 检查本地命令名、登录恢复、模型和审批。 |
| 7 | [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli/) · `vibe-acp` | 账号或 Key，区分免费、付费计划和按量配置。 | 验证登录、可执行文件发现和重启接续。 |

如果首批试用者集中使用其他客户端，按能拿到真实账号与真实任务的顺序调整。首轮建议只让前三个进入真机测试，不一次增加整张菜单。

## 其他值得保留的方向

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/acp-app/README.md)（[#191](https://github.com/StDoses72/Cleo-AI-agent/issues/191)）：先按 `dsh --profile acp` 和 API Key 评估。[上游协议](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md)有 `session/resume`，不提供 `session/load` 和旧消息回放。[Cleo 的 ACP 恢复](../../cleo/integrations/harnesses/acp.py)依赖 `load_session`。应分别验收能继续发送、能看见历史，不承诺完整恢复。
- [GLM Coding Plan](https://docs.z.ai/api-reference/introduction)、[阿里云 Coding Plan](https://help.aliyun.com/zh/model-studio/coding-plan-faq)：先核对官方允许的工具、专用端点与使用范围。例如[百炼在 Qwen Code 中的配置](https://help.aliyun.com/zh/model-studio/qwen-code)。不能默认把交互套餐用于 Swarm、定时任务或应用后端。
- [Amp SDK](https://ampcode.com/docs/sdk) 可复用本地 CLI 登录。待有明确需求时评估 SDK 适配工作量。[Devin CLI](https://docs.devin.ai/cli/acp/jetbrains)、[Auggie](https://docs.augmentcode.com/cli/setup-auggie/authentication)、[GitLab Duo CLI](https://docs.gitlab.com/user/gitlab_duo_cli/use/) 可按团队用户需求调查。
- [ACP 注册表](https://github.com/agentclientprotocol/registry)还列出 Factory Droid、CodeBuddy Code、Cline 等。收录仅代表有协议实现，需检查发布者、登录与计费。[Cline 官方账户与积分正在退出](https://docs.cline.bot/joining-replit)，仅考虑自带模型提供方的需求。

## 最小验证方法

以下为测试用 `harnesses.json` 示例。已有配置只需合并 `providers` 中的条目，保留原默认值与禁用设置。先在对应客户端完成登录，不在文件中填写凭据。

```json
{
  "default_provider": "kimi",
  "providers": {
    "kimi": {"type": "acp", "enabled": true, "options": {"command": "kimi", "args": ["acp"], "auto_approve": false}},
    "kiro": {"type": "acp", "enabled": true, "options": {"command": "kiro-cli", "args": ["acp"], "auto_approve": false}},
    "qwen": {"type": "acp", "enabled": true, "options": {"command": "qwen", "args": ["--acp"], "auto_approve": false}}
  }
}
```

1. 记录平台、CLI 版本、登录方式、套餐和额外计费设置。无登录时确认能给出修复指引。握手成功与有额度完成请求分开记录。
2. 用非敏感的临时仓库测试只读分析、第二轮追问、切换模型、批准和拒绝写入、取消与退出。核对拒绝后文件未变，断线后无重复执行。
3. 重启并核对会话 ID、历史回放、继续发送与跨 Agent 交接。验证 Cleo 的 MCP 工具是否可达。只有适用范围和权限都确认后才测试自动协作。
4. 对照厂商用量页确认扣费来源，无法区分时标为未知。按「通过 / 受限 / 失败 / 未测」逐项记录，不将未测能力显示为可用。[Cleo 能力声明](../../cleo/harnesses/capabilities.py)
