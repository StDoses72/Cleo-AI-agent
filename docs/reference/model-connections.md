# 模型连接

[文档首页](../README.md) · [English](model-connections.en.md)

模型连接供 Cleo 自己的调用使用，例如[按任务统计用量](../guide/usage.md#按任务统计)时判断目标是否改变。编程任务使用[客户端](../guide/clients.md)自己的登录，无需添加连接。

## 添加连接

1. 打开「设置 → 模型连接」，点「新增连接」，选择「API 密钥」或「账号登录」。
2. API 连接支持 OpenAI 兼容、Anthropic 和 Google Gemini 接口，填写密钥和服务地址。账号连接按官方客户端的提示完成授权。
3. 选择模型，或手动填写模型 ID。账号连接可以填 `default`，跟随客户端的默认模型。
4. 保存后，在连接详情里点验证。

## 账号登录

| 账号 | 登录方式 |
| --- | --- |
| ChatGPT / Codex | 从设置打开浏览器授权 |
| Claude Code | `claude auth login` |
| GitHub Copilot | `copilot login` |
| Grok | `grok login` |
| Gemini CLI | 在 Gemini CLI 中授权 |

账号连接与官方客户端共用凭据，登录和退出会同时影响两边。用量计入对应的账号。

## 管理连接

一个连接可以保存多个模型。删除默认连接前，先把另一个连接设为默认。删除连接会同时删除保存在本机的 API 密钥。对应的文件字段见[配置](configuration.md#模型连接profilesagents)。
