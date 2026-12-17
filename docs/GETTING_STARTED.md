# Cleo 快速开始

[English](GETTING_STARTED.en.md)

本指南面向第一次使用 Cleo 的用户。完成后，你将能够配置模型、运行通用聊天、启动一个开发者 harness，并知道数据保存在哪里。

## 选择运行方式

| 方式 | 适合场景 | 前置条件 |
| --- | --- | --- |
| 桌面安装包 | 日常使用、最少环境配置 | Windows x64、macOS Apple Silicon / Intel 或 Linux x64；一个可用的模型 API 或订阅登录 |
| Python 源码 | 开发、调试 | Python 3.12（不支持 3.13）；Node.js（运行桌面端，CI 使用 24） |

## 桌面安装包

### 1. 下载与安装

在 [Cleo 官网](https://stdoses72.github.io/Cleo-AI-agent/)下载并双击对应平台的安装器：Windows EXE、macOS PKG 或 Debian / Ubuntu DEB。安装器会下载主程序和经过验证的运行环境。各平台的安装细节、数据位置与 macOS 的签名限制见[平台与安装](PLATFORMS.md)。

Windows 用户如果已经克隆仓库，也可以运行：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\download.ps1 -Launch
```

下载器会验证 SHA-256 后再替换程序目录，并保留现有用户数据。Windows 默认位置：

```text
%LOCALAPPDATA%\Programs\Cleo\   程序
%LOCALAPPDATA%\Cleo\            配置、会话、记忆、skills、workspace 与运行环境
%USERPROFILE%\.codex\           Codex 原生目录：登录、配置、会话、skills
%USERPROFILE%\.claude\          Claude 原生目录
```

Codex 和 Claude 与本机原生客户端共用登录和历史，`CODEX_HOME` / `CLAUDE_CONFIG_DIR` 优先；详见[配置说明](CONFIGURATION.md)。

### 2. 配置模型

打开「设置 → 模型连接」，新增或更新一个连接（配置文件中称为 profile）：

- `provider`：当前通用聊天使用的 chat-model provider 标识；默认模板使用 `openai`。
- `model`：provider 可识别的模型名称。
- `api_key`：该 provider 的 API Key。
- `base_url`：OpenAI-compatible 服务的可选 endpoint。
- `max_tokens`：单次回复的生成上限；上下文窗口取自模型元数据，不由它决定。

对话使用默认连接。DreamAgent 使用的模型在「设置 → 记忆整理」中选择：可以跟随对话，也可以单独指定成本或能力不同的模型。也可以用官方 CLI 的订阅登录代替 API Key，见[订阅登录与 DreamAgent](SUBSCRIPTION_CHAT.md)。

### 3. 创建第一个会话

在 Chat 中发送一条消息，例如：

```text
请把我接下来提供的产品需求整理成目标、非目标和验收标准。
```

新对话默认不关联项目（后端记作 `general`）。要把长期主题分到不同项目，在输入框的项目选择器里选择或「添加项目…」；项目是记忆边界，不要求对应代码目录。侧栏按项目分组列出对话，不关联项目的对话列在「独立对话」下。

### 4. 启动 Productivity

切换到开发任务。新任务默认是独立任务（不关联项目，在 Cleo 自己的目录里运行）；要在某个代码目录里工作，在输入框的项目选择器里选择项目或「添加项目…」选一个文件夹。输入框里的模型控件显示「harness · 模型」：点开先列出当前 harness 的模型，标题可以回到 harness 列表；检查未通过的 harness 仍会列出，标为未连接。思考深度是旁边独立的控件，它的菜单里还有速度（标准，以及当前模型提供的档位）和恢复默认。会话权限在创建前就可以在权限控件里选。在「设置 → 蜂群协作」里设置「允许自动启动蜂群」的默认值，也可以在单个对话中调整。

可选的 harness：

| Harness | 条件 |
| --- | --- |
| Codex | 默认配置已注册；使用本机 Codex 的登录 |
| Claude | 内置；使用本机 Claude Code 的登录 |
| Gemini（`antigravity` / `antigravity-sdk`） | 内置；分别需要 Antigravity CLI 登录，或 Gemini API Key / Google Cloud 凭据，见下文「常见启动问题」 |
| OpenCode、Gemini CLI、Copilot、Grok | 内置 ACP 预设；需要先安装对应的 CLI 并完成它自己的登录 |
| 其他 ACP agent | 在 `harnesses.json` 中添加，见[配置说明](CONFIGURATION.md) |

发送按钮旁的圆环显示上下文占用，点开可看数值和 Codex / Claude 账号的用量窗口。任务运行时，思考以正文写进时间线，每段工具调用收成一行；回复出现后整段折叠为一行摘要。

Productivity 中的工作目录是真实代码边界。开始任务前确认界面显示的 cwd、Git branch、sandbox 和 approval 模式符合预期。

### 5. 接下来可以试试

- **工作流**：把任务拆成由不同 agent 执行的步骤，见[工作流](workflows.md)。
- 即使关闭了自动启动，也能输入 `/swarm 检查这次改动可能引入的回归和漏掉的测试`。分工列在回答下方的「子任务」里，点一行打开对应的子会话，用法见[蜂群协作](swarm.md)；也可以在指令里[指定 harness 和模型](benchmark-routing.md)。
- **电脑使用**：在任务中输入 `/computeruse 操作需求`，让 agent 操作内置浏览器、你自己的浏览器或本机 Windows 桌面；连接浏览器扩展在「设置 → 电脑操作」中完成，见[电脑使用](computer-use.md)。
- **本机 skills**：在 Claude 或 Codex 任务里输入 `/`，见[本地 skills](local-skills.md)。

## 日常使用

- **界面语言**：在「设置 → 外观 → 语言」中选择 **简体中文** 或 **English**，不跟随系统语言。选择以 `ui_language` 字段保存在 runtime 状态文件中（通常为 `data/runtime.json`），重启和升级后保留。切换不会中断正在运行的任务或清空草稿，也不会翻译聊天原文、项目名称和模型回复。
- **托盘驻留**：关闭主窗口后，Cleo 继续在 Windows 系统托盘或 macOS 菜单栏运行；Linux 需要桌面环境支持托盘。可从托盘菜单重新打开 Cleo、进入记忆管理，或明确退出程序。
- **后台记忆整理**：在「设置 → 记忆整理」中开启，默认关闭；关闭时仍可手动整理。开启后，每 30 分钟或积压 5 个可整理会话时开始整理，任一条件满足即可；两个阈值均可调整。前台对话优先，错误和待处理来源可在记忆管理中查看。明确退出程序会停止后台整理；下次启动后，若自动整理仍开启且满足触发条件，可从保留的检查点继续。整理使用所选记忆模型，可能产生模型调用费用。
- **消息操作**：鼠标移到消息上可复制；移到自己之前的消息上点编辑，对话会回到那条消息之前并发送修改后的内容。适用于 Cleo 对话，以及最近一次切换 harness 之后的 Codex、Claude 开发任务；之后回合已写入的文件不会回退。
- **运行中输入**：Cleo 工作时发送的消息进入输入框上方的队列。点 **Steer** 立即送入当前回合；不操作则在本回合结束后作为下一条消息发送。停止或失败的回合会保留队列，可逐条发送、编辑或移除。
- **更新版本**：在「设置 → 关于与更新」检查正式版本，「其他版本」可选择历史或预发布版本。启动失败时回到上一个程序。详见[程序版本与恢复](program-versions.md)。

## 从源码运行

### 1. 创建环境

PowerShell：

```powershell
git clone https://github.com/StDoses72/Cleo-AI-agent.git
Set-Location Cleo-AI-agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".[dev]"
```

Bash：

```bash
git clone https://github.com/StDoses72/Cleo-AI-agent.git
cd Cleo-AI-agent
python3.12 -m venv .venv
source .venv/bin/activate
pip install -e '.[dev]'
```

浏览器工具还需要：

```bash
npm install -g agent-browser@0.33.1
```

### 2. 创建配置

PowerShell：

```powershell
New-Item -ItemType Directory -Force config | Out-Null
Copy-Item cleo\config\templates\cleo.example.json config\cleo.json
Copy-Item cleo\config\templates\harnesses.example.json config\harnesses.json
```

Bash：

```bash
mkdir -p config
cp cleo/config/templates/cleo.example.json config/cleo.json
cp cleo/config/templates/harnesses.example.json config/harnesses.json
```

编辑 `config/cleo.json`，替换模板中的 API Key 和模型信息。配置文件缺失时，Cleo 也会生成默认模板并终止启动，提示用户补全配置。

### 3. 启动桌面端

```bash
npm ci --prefix ui
npm --prefix ui start
```

桌面端会从源码目录启动 Python 后端（`python -m cleo.desktop.server`）。启动时保持虚拟环境处于激活状态，或用环境变量 `CLEO_PYTHON` 指向它的解释器；否则桌面端使用 PATH 中的 `python3`（Windows 为 `python`）。Cleo 不再提供终端 CLI，后端只通过桌面端和 MCP 入口使用；配置模板可以直接从 `cleo/config/templates/` 复制。

## 第一次使用后的检查

- 新建会话后，可以在侧栏对应项目下看到它的标题。
- 正常结束后，session 目录应包含 `manifest.json`、`events.jsonl` 和 `compact.json`。
- 关键长期信息经过 DreamAgent 后，可以在 Memory 视图或对应项目的 `MEMORY.md` 中查看 evidence-backed 投影。
- 如果启用了 shell/browser 工具，确认它们的目录、命令和网络权限符合预期。
- 不要提交 `config/cleo.json`、runtime 数据库、event log、API Key 或用户附件。

## 常见启动问题

### 配置文件刚被创建，程序立即退出

这是预期行为。打开错误信息中的 `cleo.json` 路径，填写真实模型与 API Key 后重新启动。

### 通用聊天可用，但 Productivity 不能启动

检查 `config/harnesses.json` 的 `default_provider` 是否存在且启用，并确认对应 SDK 的认证状态或 ACP 命令可用。OpenCode、Gemini CLI、Copilot 和 Grok 是内置的 ACP 预设，需要单独安装对应的 CLI。

Gemini 有两个内置的开发任务 harness（见 [ADR 0016](adr/0016-antigravity-sdk-and-cli-harnesses.md)）：

- `antigravity`：运行 Antigravity CLI 自带的 ACP 服务 `agy acp`，使用 Google AI Pro / Ultra 订阅额度。需要先安装 Antigravity CLI，并在 `agy` 或 `agy acp --login` 中用 Google 账号登录一次。
- `antigravity-sdk`：通过随 Cleo 分发的 Antigravity SDK 调用 Gemini API。需要设置环境变量 `GEMINI_API_KEY`，或者在 Google Cloud 上设置 `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` 并执行 `gcloud auth application-default login`。SDK 不支持用 Google 账号登录，因此用不了订阅额度。

### 浏览器工具不可用

源码运行需要可执行的 `agent-browser` 命令，以及本机 Chrome 或 Edge。桌面发布包已包含 Node runtime 和固定版本的 `agent-browser`。

### 首次记忆整理较慢

DreamAgent 会直接读取经过校验的 compact 投影并调用所选模型。较长 session 的首次整理可能需要数分钟；Memory 页面会显示运行状态，完成或失败后写入持久状态。

下一步：阅读[配置与安全边界](CONFIGURATION.md)或[架构说明](ARCHITECTURE.md)。
