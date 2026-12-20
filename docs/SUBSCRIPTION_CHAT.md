# 订阅登录

「设置 → 模型连接」里的连接可以使用 API Profile，也可以运行用户本机安装的官方 agent CLI。这些连接供 Cleo 自己的只读调用使用，例如按任务统计用量时的任务边界判断（支持 API、Codex 和 Claude Code 连接）。开发任务使用所选 harness 自己的登录，独立的 Chat 已移除。
订阅连接使用官方 CLI 的账号存储；Cleo 不读取、复制或保存 OAuth token，也不提供
网页 Cookie 代理。各 CLI 的模型、订阅额度及计费仍由服务商决定。

Codex 连接使用 ChatGPT 订阅中的 **Codex 额度**。普通 ChatGPT 的聊天额度未接入；通过 ChatGPT 账号登录不改变
实际请求使用的服务与计费规则。

## 支持的连接

| 连接 | 官方运行接口 | 登录方式 |
| --- | --- | --- |
| ChatGPT / Codex | Codex App Server，经现有 Python SDK | 在 Cleo 设置页打开官方浏览器登录 |
| Gemini | `gemini --acp` | 设置页调用官方 Google 登录，或在 `gemini` 中选择 Google 登录 |
| GitHub Copilot | `copilot --acp --stdio` | 设置页运行 `copilot login` |
| Grok | `grok agent stdio` | 设置页运行 `grok login` |
| Claude Code | 未修改的本机 `claude -p`，stream-json | 设置页运行 `claude auth login` |

先安装相应的官方 CLI，并放入 PATH，或在 Profile 中填写完整可执行文件路径。
通过「设置 → 模型连接」查看、切换和管理已有连接，点击「新增连接」添加新的连接。
“新增连接”使用 **API 密钥 / 账号登录** 标签页。选择服务商后验证密钥或完成官方登录，
再勾选需要添加的模型。验证读取模型元数据，不发送 prompt；保存订阅连接时再次检查认证。
API 支持 OpenAI 兼容、Anthropic 和 Google Gemini 接口。服务没有模型列表端点时允许手动
填写模型 ID，此时不会把未验证的连接标成已验证。
选择账号返回的模型，或填写 `default` 使用官方运行时默认模型。
部分运行时不提供动态模型列表，可以填入官方支持的模型名。
订阅的 `default` 跟随服务商默认值；需要固定模型时应选择具体模型 ID。

API Key 配置继续可用。订阅 Profile 不接受 API Key 或 Base URL。
多个同服务的 Profile 共用该运行时的账号；它们不是相互独立的账号槽位。
Codex 和 Claude 复用本机原生目录，尊重 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`。所有入口使用同一目录，登录或退出可能影响其他原生客户端。旧专用目录的可移植会话与文本按文件校验迁移，冲突、认证、配置及数据库保留；不会静默切换账号。详见[配置与恢复边界](CONFIGURATION.md)。
Cleo 不主动在额度耗尽后切换付费 API，也不自动购买额度。
官方 CLI 本身的既有配置、组织策略、额外用量设置仍然适用。

「模型连接」页只负责查看与管理已有连接。连接显示名称可以修改，内部 Profile ID 保持不变。
一个连接可保存多个 `models`，`model` 是该连接的默认模型；旧的单模型配置仍然有效。
列表默认显示“已配置”，需要在连接详情中验证后才显示“已验证”。
默认连接不能移除；原因仅在“移除连接”
按钮旁的悬停/点击浮窗中显示。移除其他连接会删除其本地配置和 API Key。

## 调用边界

这些调用在一次性目录里运行，不接入任务的工作区：Codex 使用只读原生沙箱，Claude Code 关闭内建工具。
认证失败和普通运行错误不触发重新发送，也不跨服务回退。
用量展示不把未知值伪装成零；各家 CLI 未统一提供精确额度接口。

## 官方依据（核对于 2026-09-06）

- [Codex App Server](https://learn.chatgpt.com/docs/app-server) 与
  [ChatGPT 订阅认证](https://learn.chatgpt.com/docs/auth)。
- [Gemini ACP](https://geminicli.com/docs/cli/acp-mode/) 与
  [Google AI Pro / Ultra 配额](https://geminicli.com/docs/resources/quota-and-pricing/)。
- [Copilot ACP](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)。
- [Grok ACP](https://docs.x.ai/build/cli/headless-scripting) 与
  [Grok 官方订阅第三方接入公告](https://x.ai/news/grok-opencode)。普通
  [xAI API 仍独立计费](https://docs.x.ai/console/faq/accounts)。
- [Claude Code 集成条件](https://code.claude.com/docs/en/legal-and-compliance)：
  本连接运行用户安装的未经修改的官方 CLI，由用户通过 Anthropic 自身流程认证。
  不实现第三方 Claude.ai OAuth、不收集凭据、不转售用量；部署方需遵守该页的
  商业条款及运行 Claude Code 的条件。非交互调用是否计入订阅及如何计费，以账号
  当前规则为准，不等同于网页聊天额度。
- [Qwen 认证](https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/) 已移除
  原 Qwen OAuth 入口，因此不把它列为可用订阅登录。需要 API Key 的 Coding Plan
  可通过已有 API Profile 配置，不能作为网页登录订阅宣传。

自动化测试覆盖配置、取消和错误传播。
每家服务的账号资格和真实推理仍需在拥有对应订阅的环境中验证。
