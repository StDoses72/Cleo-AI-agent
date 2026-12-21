# 模型连接与账号登录

[文档中心](README.md) · [English](SUBSCRIPTION_CHAT.en.md) · [配置参考](CONFIGURATION.md)

要让 Codex、Claude Code 或其他客户端写代码，直接在任务输入框下方[选择客户端](harness/task-clients.md)，沿用它在本机的登录。要为 Cleo 的辅助调用选择模型，打开「设置 → 模型连接」。例如开启[按任务统计用量](USAGE.md)后，Cleo 可以通过 API、Codex 或 Claude Code 判断下一条请求是否开始了新目标。

## 新增连接

1. 选择「新增连接」，按凭据类型选「API 密钥」或「账号登录」。
2. **API 密钥**支持 OpenAI 兼容、Anthropic 和 Google Gemini 接口。填写密钥和服务地址后验证。**账号登录**使用本机官方 CLI，按提示完成授权。找不到命令时可以指定完整路径。
3. 选择要保存的模型。服务没有返回列表时，手动填写模型 ID。订阅连接可填 `default`，跟随客户端默认模型。需要固定版本时选择具体 ID。
4. 保存后，在连接详情中验证。验证读取认证状态和模型元数据。列表里的「已配置」表示已保存，「已验证」表示验证通过。

## 账号登录入口

| 连接 | 本机接口 | 登录方式 |
| --- | --- | --- |
| ChatGPT / Codex | Codex App Server，经 Python SDK | 从设置打开浏览器授权，使用 Codex 额度 |
| Claude Code | `claude -p`，stream-json | `claude auth login` |
| GitHub Copilot | `copilot --acp --stdio` | `copilot login` |
| Grok | `grok agent stdio` | `grok login` |
| Gemini CLI | `gemini --acp` | 兼容已有环境。使用 Google 个人账号开发时，见 [Antigravity CLI](harness/task-clients.md) |

## 管理连接

- 一个连接可以保存多个模型。`model` 指定默认模型，`models` 列出可选模型。修改显示名称会保留内部 ID。要删除默认连接，先切换默认项。移除连接会一并删除它保存在本机的 API 密钥。
- API 密钥和服务地址保存在 API 连接中。账号连接使用官方客户端的凭据存储。同一原生目录下的多个连接共享登录，登录或退出也会影响使用该目录的其他应用。Codex 和 Claude Code 的路径与旧版迁移见[配置参考](CONFIGURATION.md)。
- 额度和计费由服务商及组织设置决定。用量耗尽时 Cleo 会显示错误，保留当前连接。订阅方式的任务边界判断在临时目录运行，Codex 使用只读沙箱，Claude Code 关闭内建工具。

## 官方依据（2026-09-06 整理，2026-12-20 更新 Google 与 Qwen）

- [Codex App Server](https://learn.chatgpt.com/docs/app-server) 与
  [ChatGPT 订阅认证](https://learn.chatgpt.com/docs/auth)。
- [Google 的个人账号迁移说明](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)、
  [Antigravity CLI 的 ACP 登录](https://antigravity.google/docs/cli/acp/)与[配额](https://antigravity.google/docs/plans/)。
- [Copilot ACP](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)。
- [Grok ACP](https://docs.x.ai/build/cli/headless-scripting) 与
  [Grok 官方订阅第三方接入公告](https://x.ai/news/grok-opencode)。普通
  [xAI API 仍独立计费](https://docs.x.ai/console/faq/accounts)。
- [Claude Code 集成条件](https://code.claude.com/docs/en/legal-and-compliance)。连接通过用户安装的官方 CLI 和 Anthropic 登录流程工作。非交互调用的用量归属以账号规则为准。

- [Qwen Code 认证](https://qwenlm.github.io/qwen-code-docs/zh/users/configuration/auth/)支持使用
  chat.qwen.ai 的 Plus / Pro 订阅登录。这与[已停用的旧免费 OAuth 额度](https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/)及套餐专用 Key 分开。Cleo 当前没有 Qwen 设置页登录入口。

本地测试与真实账号的验收步骤见[开发任务客户端](harness/task-clients.md)。
