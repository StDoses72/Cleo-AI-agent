# Run your first development task

[Documentation](README.en.md) · [中文](GETTING_STARTED.md)

Have a project folder and a signed-in coding client such as Codex or Claude Code ready. Cleo uses that client's account. To explore the interface without an account, [preview the sample workspace](#preview-the-sample-workspace).

## Install the desktop app

[Download Cleo](https://stdoses72.github.io/Cleo-AI-agent/). Choose the EXE for Windows x64, the Apple silicon or Intel PKG for your Mac, or the DEB for Debian or Ubuntu x64. Installation needs a network connection. On macOS, the first launch also prepares the runtime for your account. See [platforms and installation](PLATFORMS.en.md) for paths, signing and system requirements.

## Open a project

1. Select **New task** or press ⌘N / Ctrl+N. The **+** beside a project folder starts a task in that project.
2. Add a code folder in the project selector. A standalone task runs in a directory provided by Cleo.
3. Open the client and model control below the composer. Its first menu lists models for the current client. Use the heading to return to the client list. Pick a signed-in client and a model, then review permissions. The UI and configuration also call a client a **harness**.
4. Check the working directory with `/cwd`. For Git projects, check the branch, worktree and changes with `/git`.

## Send a message

In a project with a README or build scripts, try this request.

> Find the entry point and test command for this project. Show the paths that define them. Leave files unchanged and skip running tests for now.

The task appears under **Development**. Compare the reply with the scripts it cites. Open **Needs you** to answer a question or review an approval. Use **Changes** to inspect file edits.

Follow up with “Which test would you run first after changing the login page, and why?” You can select another client in the same task before sending that question. See [task handoff](harness/handoff.en.md) for a worked example.

## Explore the workspace

| Goal | Action |
| --- | --- |
| Use Kimi, GLM, MiniMax, Qwen or another client | Check [client setup and availability](harness/task-clients.en.md) |
| Delegate implementation and review | Describe a goal with `/swarm` and follow the [subtask card](swarm.en.md) |
| Repeat a review process | Draft a [workflow](workflows.en.md) with `/create-workflow` and run it with `/workflow` |
| Check the result in a browser | See [computer use (Chinese)](computer-use.md) for the built-in browser, extension and Windows desktop |
| Use a local skill | Type `/` in a Codex or Claude task to find [local skills](local-skills.en.md) |
| Revisit earlier work | Search the sidebar, [look up native history](MEMORY_READING.en.md) or restore a task under **Settings → Archived** |

Change the language under **Settings → Appearance → Language**. On systems with a tray or menu bar icon, closing the window keeps Cleo running. Quit from the tray or app menu to stop the backend.

## Run from source

Use Git, Python 3.12 and Node.js (CI uses 24). In an existing checkout, start at the repository root and skip the first two lines. The commands preserve existing configuration.

### macOS and Linux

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

`npm start` builds the UI and starts Electron, which launches `python -m cleo.desktop.server`. To start again, activate the environment and run `npm --prefix ui start` at the repository root. You can also set `CLEO_PYTHON` to the virtual environment's interpreter.

### Preview the sample workspace

From the repository root, skip the first line if UI dependencies are already installed.

```sh
npm ci --prefix ui
cd ui
npm exec -- vite --host 127.0.0.1
```

Open the local address in a regular browser. The preview uses sample tasks and mock replies. Use the desktop app for real project work. Stop the preview with Ctrl+C.

## Troubleshoot first launch

| Symptom | What to check |
| --- | --- |
| Client missing or disconnected | Check that the desktop process can find its command and that `config/harnesses.json` does not disable the same ID |
| Account unverified | Cleo found a configuration. Check sign-in, region and model access in the client before trying a small task |
| The source build created a configuration and exited | Review the generated `cleo.json` and restart. Development tasks use client sign-in. The sample key is for an optional model connection |
| Missing Python module | Check `python --version`, the active environment and `CLEO_PYTHON`, then repeat the Python installation step |
| Looking for an old Chat | Migrated conversations appear as standalone tasks. See [version recovery](program-versions.en.md) for program rollback |

See [configuration](CONFIGURATION.en.md) for file locations, data directories and permission presets.
