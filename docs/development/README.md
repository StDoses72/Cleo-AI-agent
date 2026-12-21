# 开发指南

[文档首页](../README.md) · [架构](architecture.md) · [后端导读](backend.md) · [桌面端](../../ui/README.md) · [构建与发布](releasing.md)

## 本地环境

按[从源码运行](../guide/getting-started.md#从源码运行)准备 Python 3.12、Node.js 24、虚拟环境、两份配置和 UI 依赖。本文的命令从仓库根目录运行。

| 目标 | 操作 |
| --- | --- |
| 启动桌面应用 | 激活虚拟环境，运行 `npm --prefix ui start` |
| 用演示数据查看界面 | 在 `ui/` 运行 `npm exec -- vite --host 127.0.0.1` |
| 单独启动 Python 服务 | `python -m cleo.desktop.server`，等待逐行 JSON 输入，Ctrl+C 退出 |
| 指定后端解释器 | 设置 `CLEO_PYTHON`。默认在 `PATH` 中查找 `python3`，Windows 查找 `python` |

## 代码地图

| 目录 | 职责 |
| --- | --- |
| `cleo/bootstrap/`、`cleo/config/` | 进程装配、配置校验、热加载和回合快照 |
| `cleo/desktop/` | JSONL 方法表、任务、运行登记、审批、归档与时间线 |
| `cleo/harnesses/`、`cleo/integrations/harnesses/` | 公共契约、交接、SDK 和 ACP 适配 |
| `cleo/sessions/`、`cleo/memory/` | 事件、原生消息引用、会话目录、原生来源查询 |
| `cleo/runtime/` | 导航、计时、上下文读数和任务用量 |
| `cleo/routing/`、`cleo/workflows/` | 蜂群分工、模型选择、工作流定义和执行 |
| `cleo/computer/`、`cleo/mcp/` | 电脑操作桥接、会话工具和独立 MCP 入口 |
| `ui/src/`、`ui/electron/` | React 界面、Electron 主进程与 preload |
| `tests/`、`ui/tests/` | Python 测试、Node 单元测试和桌面场景 |
| `download/`、`scripts/`、`.github/workflows/` | 官网、下载脚本、依赖锁定、构建和发布 |

## 常见改动

### 桌面协议

新增调用时同步 `cleo/desktop/rpc.py`、`ui/electron/main.mjs`、preload、`CleoClient`、模拟实现和类型，然后运行方法表测试。后端 stdout 只传 JSONL，日志写 stderr。读取模型连接时返回 `hasApiKey`，密钥只通过更新接口写入。

### 会话与历史

- 事件包含任务绑定和递增的序号，更新投影前先写日志。
- 普通事件和原生引用是两条写入路径，测试要分别覆盖。原生文件缺失时保留状态和来源信息。
- `load_timeline` 以 `latest`、`before`、`after` 游标分页。顺序代次变化后重新定位，见 [ADR 0018](../adr/0018-history-pages-follow-the-reader.md) 和 [ADR 0029](../adr/0029-timeline-order-epochs.md)。
- 迁移要覆盖重启、重复执行和目标已存在三种情况。测试使用临时目录和模拟 provider。

### 客户端适配

- 在具体适配器内把原生消息转换成 Cleo 事件。`AgentAdapter` 处理共有操作，历史、模型、用量和线程管理按能力提供。
- 同步配置类型、provider 工厂、能力表、权限预设、模型选择器和连接提示，保留已有 ID、命令行参数和禁用状态。
- 审批由 `PermissionBroker` 处理，结构化提问由 `QuestionBroker` 处理。
- 分别测试取消、关闭、断连和进程退出时的最终状态。各客户端的结束信号见[交互生命周期](harness-lifecycle.md)，Codex 写锁见[交接验证](codex-handoff-verification.md)。

### 浏览器授权

Codex 的 `mcpServer/elicitation/request` 与命令、文件审批是两种协议。Cleo 支持无字段的确认表单和 HTTP(S) 链接授权；带字段的请求显示说明和取消按钮。取消或关闭时返回 `action: cancel`，这样浏览器工具不会留下拒绝规则。协议见 [App Server 文档](https://learn.chatgpt.com/docs/app-server)，用 `CLEO_TEST_CODEX_BIN` 指定 CLI 后运行 `tests/integrations/test_codex_elicitation_protocol.py` 验证。

### 蜂群、工作流和界面

前台对话、后台蜂群和子任务各有自己的停止和插话操作。改动执行逻辑时，同时检查卡片位置、审批、重试和恢复。样式入口是 `ui/src/index.css`，全局变量在 `ui/src/styles/tokens.css`，组件样式放在组件旁。界面文案写入中英文词条。

## 测试

```sh
python -m ruff check cleo tests
python -m pytest -q
npm --prefix ui run typecheck
npm --prefix ui run test:backend
npm --prefix ui run test:context
npm --prefix ui run test:versions
npm --prefix ui run smoke
```

先运行与改动相关的测试，再运行完整套件。

| 范围 | 测试 |
| --- | --- |
| 配置与方法表 | `tests/config`、`tests/desktop/test_rpc_registry.py` |
| 客户端与 SDK | `tests/desktop/test_task_harness_selection.py`、`tests/integrations/test_task_sdks.py` |
| 原生历史和交接 | `tests/memory/test_native_queries.py`、`tests/desktop/test_harness_switch.py`、`tests/desktop/test_handoff_brief.py` |
| 蜂群和工作流 | `tests/desktop/test_background_swarm.py`、`tests/desktop/test_swarm_runs.py`、`tests/workflows` |
| 会话和项目数据 | `tests/sessions`、`tests/desktop/test_chat_migration.py`、`tests/desktop/test_archive.py` |
| 桌面场景 | `smoke:history`、`smoke:swarm`、`smoke:workflows`、`smoke:permissions`、`smoke:layout`，见[桌面端](../../ui/README.md#验证) |
| 真实后端和安装包 | `smoke:real`、`smoke:packaged` |
| 后端行为快照 | [特征测试](characterization-tests.md) |

## 文档约定

- `X.md` 是中文，`X.en.md` 是英文，同一次改动里一起更新。
- `guide/` 按用户要做的事组织，`reference/` 列出完整的字段和选项，`development/` 面向贡献者。同一个事实写在一处，其他地方链接过去。
- 写当前版本的行为。版本之间的变化写进 `docs/releases/vX.md` 和根目录的 `CHANGELOG.md`。
- 重要的设计决策写成 [ADR](../adr/README.md)。完成使命的方案和调查移到 `archive/`。
- 界面名称与 `ui/electron/locales.json` 中的词条一致。
- 截图来自演示工作区，按语言和明暗主题成组放在 `docs/assets/`。
