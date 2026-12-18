# Getting started with Cleo

[中文](GETTING_STARTED.md) | [Documentation](README.en.md)

Cleo brings chat, development agents, and project memory into one workspace.

## Install the desktop app

Download the installer for your platform from the [Cleo website](https://stdoses72.github.io/Cleo-AI-agent/), or download a package from [GitHub Releases](https://github.com/StDoses72/Cleo-AI-agent/releases/latest). See [platform installation](PLATFORMS.en.md) for package formats and data locations.

Windows users with a source checkout can also use the verified installer:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\download.ps1 -Launch
```

It verifies SHA-256 and installs the program under `%LOCALAPPDATA%\Programs\Cleo`. User configuration, conversations, and memory live separately under `%LOCALAPPDATA%\Cleo`.

## Configure a model

Open **Settings → Model connections** and add a connection with your provider, model name, API key, and optional base URL, or sign in to a subscription through its official CLI. Chat uses the default connection. The model DreamAgent uses is chosen under **Settings → Memory consolidation**: it can follow the chat model or be set separately. See [configuration](CONFIGURATION.en.md).

Start a Chat conversation, for example:

```text
Help me turn my product idea into requirements and acceptance criteria.
```

A new chat is standalone by default (the backend records it under `general`). To keep topics and memory apart, pick a project from the composer's project selector or add one there; a chat project does not need a code directory. The sidebar lists threads under their project, with standalone ones below.

For development, a new task is standalone by default and runs in Cleo's own directory. To work inside a code directory, pick the project from the composer's project selector or add a folder there. The model control reads "harness · model": its menu lists the current harness's models, and its heading leads back to the harness list. A harness that fails its check stays listed, marked as not connected. Reasoning effort is a control of its own beside it; its menu also holds speed (Standard, plus the tiers the current model offers) and reset. Session permissions can be chosen before the task is created. Set the default for **Allow automatic swarms** in **Settings → Swarm**. You can override it for one conversation. Authentication belongs to the selected harness.

Harnesses you can pick:

| Harness | Requirement |
| --- | --- |
| Codex | Registered by the default configuration; uses the local Codex login |
| Claude | Built in; uses the local Claude Code login |
| Gemini (`antigravity` / `antigravity-sdk`) | Built in; needs an Antigravity CLI login (`agy`), or `GEMINI_API_KEY` or Google Cloud credentials for the SDK. See [ADR 0016](adr/0016-antigravity-sdk-and-cli-harnesses.md) (Chinese) |
| OpenCode, Gemini CLI, Copilot, Grok | Built-in ACP presets; install the CLI and complete its own login first |
| Other ACP agents | Add them in `harnesses.json`; see [configuration](CONFIGURATION.en.md) |

The ring beside the send button shows context usage; click it for the figures and, on Codex and Claude, the account's usage windows. While a task runs, its thinking is written into the timeline as prose and each run of tool calls is one line; once the reply follows, that stretch folds behind one summary line.

## Next steps in the app

- **Workflows**: split a task into steps run by different agents. See [workflows](workflows.en.md).
- Try `/swarm Check the diff for regressions and missing tests` even with automatic swarms off. The tasks are listed under the answer as subtasks, and a row opens that task's conversation. See [Swarm](swarm.en.md) for naming a harness and model in the command.
- **Computer use**: type `/computeruse` followed by what you need in a task, and the agent operates the built-in browser, your own browser, or the local Windows desktop. Connect the browser extension under **Settings → Computer use**. See [computer use](computer-use.md) (Chinese).
- **Local skills**: type `/` in a Claude or Codex task. See [local skills](local-skills.en.md).

## Everyday use

- **Interface language**: choose **Settings → Appearance → Language** and select **简体中文** or **English**. The choice is saved as `ui_language` in the runtime state file (normally `data/runtime.json`) and survives restarts and upgrades. The operating system language does not change it. Switching preserves active tasks and drafts; conversation content, project names, and model replies are not translated.
- **System tray**: closing the main window keeps Cleo running in the Windows tray or macOS menu bar; Linux requires a desktop environment with tray support. Use the tray menu to reopen Cleo, open memory management, or quit.
- **Background memory**: enable it under **Settings → Memory consolidation**. It is off by default, and manual consolidation remains available while it is off. Once enabled, consolidation starts every 30 minutes or when 5 eligible sessions are waiting, whichever comes first; both thresholds are adjustable. Foreground conversations take priority, and errors and pending sources remain visible in memory management. Quitting stops background consolidation; saved checkpoints let it resume when Cleo next runs with automatic consolidation enabled and a trigger is met. Consolidation uses the selected memory model and may incur provider charges.
- **Messages**: hover a message to copy it. Hover one of your earlier messages and choose Edit to rewind the conversation to that point and resend the new text. This works for Cleo chat and for Codex and Claude development tasks after the latest harness switch; files already written by later turns are not reverted.
- **While Cleo is working**: new messages go into a queue above the input. Press **Steer** to deliver a queued message into the running turn; otherwise the queue is sent as the next message when the turn finishes. A stopped or failed turn keeps the queue so you can send, edit, or remove each message.
- **Version updates**: check official releases under **Settings → About and updates**, and pick an earlier or pre-release version under Other versions. A program that fails to start returns to the previous one. See [program versions and recovery](program-versions.en.md).

## Run from source

Use Python 3.12 (3.13 is not supported) and Node.js (CI uses 24). In PowerShell:

```powershell
git clone https://github.com/StDoses72/Cleo-AI-agent.git
Set-Location Cleo-AI-agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".[dev]"
New-Item -ItemType Directory -Force config | Out-Null
Copy-Item cleo\config\templates\cleo.example.json config\cleo.json
Copy-Item cleo\config\templates\harnesses.example.json config\harnesses.json
```

In Bash:

```bash
git clone https://github.com/StDoses72/Cleo-AI-agent.git
cd Cleo-AI-agent
python3.12 -m venv .venv
source .venv/bin/activate
pip install -e '.[dev]'
mkdir -p config
cp cleo/config/templates/cleo.example.json config/cleo.json
cp cleo/config/templates/harnesses.example.json config/harnesses.json
```

Fill in your model and credentials in `config/cleo.json`. Browser tools also need Node.js, a local Chrome or Edge installation, and `agent-browser`:

```bash
npm install -g agent-browser@0.33.1
```

Then install the desktop dependencies with `npm ci --prefix ui` and run `npm --prefix ui start`. The desktop app starts the Python backend (`python -m cleo.desktop.server`) from the source tree. Keep the virtual environment active when you start it, or point the `CLEO_PYTHON` environment variable at its interpreter; otherwise the desktop app uses `python3` from PATH (`python` on Windows). Cleo no longer ships a terminal CLI; configuration templates can be copied from `cleo/config/templates/`. See [platform requirements](PLATFORMS.en.md).

Next: explore [local skills](local-skills.en.md) or [program versions and recovery](program-versions.en.md).
