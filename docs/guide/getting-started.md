# 快速开始

[文档首页](../README.md) · [English](getting-started.en.md)

你需要一个代码目录，以及一个已登录的编程客户端，例如 Codex 或 Claude Code。Cleo 直接使用客户端在本机的登录。

## 1. 安装

按[安装指南](installation.md)下载并运行适合本机的安装器。

## 2. 打开项目

1. 点侧栏的「新建任务」，或按 ⌘N / Ctrl+N。
2. 在输入框的项目选择器里添加代码文件夹。留空时，任务作为「独立任务」在 Cleo 管理的目录里运行，适合提问和一次性脚本。
3. 点输入框下方的「客户端 · 模型」。菜单先列出当前客户端的模型，点顶部返回客户端列表。
4. 在旁边选择[权限](../reference/permissions.md)。「请求批准」会把超出授权的操作交给你决定。

界面和配置里，客户端也叫 **harness**。

## 3. 发出第一条消息

在一个有 README 或构建脚本的项目里试试：

> 找出这个项目的启动入口和测试命令，给出对应文件的路径。先不要改文件。

任务始终显示在侧栏「开发」下的原项目里。需要审批或回答问题时，任务行会显示提示。点回复里的文件链接，可以在右侧「文件」页查看原文。

Codex 和 Claude 的结构化提问会在输入框上方逐题显示。单选后自动进入下一题，多选或填写文字后点「下一题」。可以返回修改，也可以点「稍后回答」收起卡片。最后点「提交答案」，助手才会收到整组回答。

接着让它动手改点东西，然后打开「变更」查看差异、写评论、提交。见[审查与提交](review.md)。

### 并排看任务和网页

点侧栏任务、搜索结果或「新任务」会替换当前标签的内容。分屏时只替换当前操作的那一栏。目标已打开时，直接切到已有标签。替换或关闭标签会保留会话、未发送的草稿和正在运行的任务。

要保留当前页并多开一个标签，可以把侧栏任务拖到**顶部标签栏**或对话区，也可以点**右上角「＋」**新建会话或独立网页。项目分组旁的「＋」会在当前标签里打开该项目的会话或网页。新任务草稿只有一个标签，首次发送后会原地变成会话。

标签按项目文件夹分组。点文件夹名折叠分组，蓝色虚线标出 Cleo 创建的独立工作树。右键固定标签可以让它在组内靠前，仍可原地替换。用「全部标签」按标题、网址、项目或分支搜索，也能重新打开仍在内置浏览器中运行的网页。

把任务或网页标签拖到工作区的左、右边缘就能分屏。已有两栏时，把标签拖到想替换的那一栏，原标签会保留在顶部。拖动当前显示的标签到另一栏可以互换位置。拖动中线调整宽度，双击中线恢复等宽。点右上角的「合并分屏」回到单栏。拖动标签或整组标签只改变显示位置，任务仍在原目录运行。两个任务如果使用同一目录，仍会改到同一份文件。

两栏可以分别输入和发送消息。检查器和审批快捷键跟随当前栏，蓝色标记显示哪一栏正在接收操作。

## 4. 继续探索

| 想做什么 | 怎么做 |
| --- | --- |
| 换一个客户端接着做 | 在模型菜单里选另一个客户端，再发消息。见[任务交接](handoff.md) |
| 让几个 agent 分工 | 输入 `/swarm 目标`。见[蜂群协作](swarm.md) |
| 重复一套步骤 | 用 `/create-workflow` 起草，用 `/workflow` 运行。见[工作流](workflows.md) |
| 让 agent 操作浏览器 | 输入 `/computeruse 操作需求`。见[电脑操作](computer-use.md) |
| 调用本机 skills | 输入 `/` 查找。见[本机 skills](skills.md) |
| 接上以前的讨论 | 直接让 agent 去找。见[记忆与历史](history.md) |

按 ⌘K / Ctrl+K 搜索命令和所有对话，按 ⌘/ 或 Ctrl+/ 查看全部快捷键。语言在「设置 → 外观」中切换。关闭窗口后任务继续在后台运行，从托盘或应用菜单退出 Cleo。

## 从源码运行

需要 Git、Python 3.12 和 Node.js 24。

macOS 和 Linux：

```bash
git clone https://github.com/StDoses72/Cleo-AI-agent.git
cd Cleo-AI-agent
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install -e '.[dev]'
mkdir -p config
test -e config/cleo.json || cp cleo/config/templates/cleo.example.json config/cleo.json
test -e config/harnesses.json || cp cleo/config/templates/harnesses.example.json config/harnesses.json
npm ci --prefix ui
npm --prefix ui start
```

Windows PowerShell：

```powershell
git clone https://github.com/StDoses72/Cleo-AI-agent.git
Set-Location Cleo-AI-agent
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -e ".[dev]"
New-Item -ItemType Directory -Force config | Out-Null
if (!(Test-Path config\cleo.json)) {
    Copy-Item cleo\config\templates\cleo.example.json config\cleo.json
}
if (!(Test-Path config\harnesses.json)) {
    Copy-Item cleo\config\templates\harnesses.example.json config\harnesses.json
}
npm ci --prefix ui
npm --prefix ui start
```

再次启动时，激活虚拟环境并运行 `npm --prefix ui start`。也可以用 `CLEO_PYTHON` 指定解释器。

## 用演示数据浏览界面

演示模式使用示例任务和模拟回复，无需登录任何客户端。

```sh
npm ci --prefix ui
cd ui
npm exec -- vite --host 127.0.0.1
```

用浏览器打开终端打印的地址，按 Ctrl+C 停止。

## 排查启动问题

| 现象 | 处理 |
| --- | --- |
| 客户端显示「未连接」 | 确认命令已安装，并在桌面进程的 `PATH` 中。检查 `config/harnesses.json` 是否禁用了同名条目 |
| 显示「账号未验证」 | Cleo 已找到配置。在客户端里确认登录、地区和模型，然后发一条消息 |
| 源码启动后退出，并提示已生成配置 | 打开提示路径里的 `cleo.json` 检查一遍，再次启动 |
| 找不到 Python 模块 | 确认 `python --version` 是 3.12，检查虚拟环境和 `CLEO_PYTHON`，重新安装依赖 |
| 找不到旧版的 Chat 对话 | 它们已迁移为「独立任务」，可以在侧栏搜索 |
