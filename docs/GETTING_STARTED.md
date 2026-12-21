# 用 Cleo 完成第一条开发任务

[文档中心](README.md) · [English](GETTING_STARTED.en.md)

准备一个可以浏览的代码目录和一个已登录的编程客户端，例如 Codex 或 Claude Code。Cleo 沿用客户端的账号。只想先看界面，可以直接[运行演示数据](#用演示数据浏览界面)。

## 安装桌面版

从[官网下载](https://stdoses72.github.io/Cleo-AI-agent/)适合本机的安装器。Windows x64 选 EXE，Mac 按芯片选 ARM64 或 Intel PKG，Debian / Ubuntu x64 选 DEB。首次安装需要联网，macOS 在第一次打开时还会为当前用户准备运行环境。安装位置、签名说明和系统要求见[平台与安装](PLATFORMS.md)。

## 打开项目，确认工作目录

1. 点侧栏「新任务」，或按 ⌘N / Ctrl+N。已有项目时，点项目文件夹旁的「+」即可在该目录里开始。
2. 在输入框的项目选择器里添加代码文件夹。留在「独立任务」时，客户端使用 Cleo 提供的目录。
3. 点输入框下方的「客户端 · 模型」。菜单先显示当前客户端的模型，点顶部返回客户端列表。选择已登录的客户端和可用模型，再确认权限。客户端在界面和配置里也叫 **harness**。
4. 如果正在使用 Git，确认分支和工作树。输入 `/cwd` 可以查看当前目录，`/git` 可以查看仓库状态。

## 发出第一条消息

选一个有 README 或构建脚本的项目，发送下面这条请求。

> 找出这个项目的启动入口和测试命令。给出对应文件的路径，先不要改文件或运行测试。

任务会出现在侧栏「开发」下。打开回复引用的文件，对照实际的启动脚本。遇到审批或提问时，从「需要你处理」进入对应任务。若产生文件修改，在「变更」里逐项查看差异。

第二轮可以直接追问「改登录页时，应该先跑哪一项测试？为什么？」。也可以在同一个任务中改选另一个客户端，让它从下一条消息接手。完整示例见[任务交接](harness/handoff.md)。

## 接下来可以做什么

| 目标 | 操作 |
| --- | --- |
| 选择 Kimi、GLM、MiniMax、Qwen 或其他客户端 | 查看[客户端入口和准备步骤](harness/task-clients.md) |
| 同时做实现和审查 | 在对话里用 `/swarm` 描述分工，打开[子任务卡片](swarm.md)跟踪结果 |
| 重复一套检查 | 用 `/create-workflow` 起草[工作流](workflows.md)，用 `/workflow` 运行 |
| 查看项目在浏览器中的结果 | 从[电脑操作](computer-use.md)了解内置浏览器、浏览器扩展和 Windows 桌面 |
| 调用本机技能 | 在 Codex 或 Claude 任务里输入 `/` 查找[本机 skills](local-skills.md) |
| 找回之前的工作 | 从侧栏搜索，或按需[查询原生历史](MEMORY_READING.md)。归档内容在「设置 → 已归档」中恢复 |

「设置 → 外观 → 语言」可以切换中英文。关掉窗口后，支持托盘的系统会让 Cleo 在后台运行。需要彻底停止后端时，从托盘或应用菜单退出。

## 从源码运行

需要 Git、Python 3.12 和 Node.js（CI 使用 24）。已有仓库时从仓库根目录创建虚拟环境，跳过前两行。以下命令保留现有配置。

### macOS 和 Linux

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

### Windows PowerShell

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

`npm start` 构建界面并启动 Electron，Electron 再通过 `python -m cleo.desktop.server` 启动本机服务。再次运行时，激活虚拟环境，在仓库根目录执行 `npm --prefix ui start`。也可以让 `CLEO_PYTHON` 指向虚拟环境中的解释器。

### 用演示数据浏览界面

在仓库根目录执行以下命令。已有 UI 依赖时可以跳过第一行。

```sh
npm ci --prefix ui
cd ui
npm exec -- vite --host 127.0.0.1
```

在普通浏览器打开终端打印的本地地址。这个页面使用示例任务和模拟回复，适合熟悉布局。真实项目操作在桌面应用中完成。按 Ctrl+C 停止预览。

## 第一次启动遇到问题

| 现象 | 先检查 |
| --- | --- |
| 找不到客户端或显示未连接 | 确认对应命令对桌面进程可见，再检查 `config/harnesses.json` 是否有同名的禁用项 |
| 显示账号未验证 | 已发现候选配置。到客户端确认登录、地区和模型权限，再试一条小任务 |
| 源码启动提示已生成配置 | 打开报错路径里的 `cleo.json`，确认配置可读后重启。开发任务使用客户端登录，模板中的示例密钥只涉及可选的[模型连接](SUBSCRIPTION_CHAT.md) |
| Python 模块找不到 | 确认 `python --version` 为 3.12，检查 `CLEO_PYTHON` 和当前虚拟环境，重新执行安装依赖的步骤 |
| 升级后找不到原来的 Chat | 旧对话迁移为「独立任务」。要恢复程序版本，参阅[版本与恢复](program-versions.md) |

配置文件位置、数据目录和权限预设见[配置参考](CONFIGURATION.md)。
