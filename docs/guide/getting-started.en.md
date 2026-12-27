# Getting started

[Documentation](../README.en.md) · [简体中文](getting-started.md)

You need a code directory and a coding client you are signed in to, such as Codex or Claude Code. Cleo uses the sign-in the client already has on your machine.

## 1. Install

Download and run the installer for your machine from the [installation guide](installation.en.md).

## 2. Open a project

1. Select **New task** in the sidebar, or press ⌘N / Ctrl+N.
2. Add your code folder in the project selector of the message box. Left empty, the task is standalone and runs in a directory Cleo manages, which suits questions and one-off scripts.
3. Select **client · model** below the message box. The menu lists the current client's models first; select the top row to go back to the client list.
4. Choose the [permissions](../reference/permissions.en.md) next to it. **Request approval** leaves operations beyond the granted access to you.

The interface and configuration also call a client a **harness**.

## 3. Send the first message

In a project with a README or build scripts, try:

> Find this project's startup entry point and test command, with the paths of the files. Don't change anything yet.

The task stays in its project under **Development**. Its row shows when an approval or an answer is needed. Select a file link in a reply to view the source in the **Files** tab on the right.

Structured questions from Codex and Claude appear one at a time above the message box. A single choice advances automatically. For multiple selections or text, choose **Next**. Go back to revise an answer or choose **Answer later** to collapse the card. The agent receives all answers together when you submit the last one.

Then ask for a change, and open **Changes** to read the diff, comment, and commit. See [Review and commit](review.en.md).

### Work side by side

Selecting a task in the sidebar, opening a search result or choosing **New task** reuses the current tab. In a split, only the focused pane changes. If the task is already open, Cleo switches to it. Replacing or closing a tab keeps the conversation, unsent draft and running task.

To keep the current tab, drag a sidebar task onto the **tab strip** or the conversation area. The **+ at the top right** adds a session or a standalone page. The **+ beside a project** opens a session or page for that project in the current tab. New tasks share one draft tab, which becomes a session on first send.

Tabs are grouped by project folder. Select the folder name to collapse the group. A dashed blue outline marks a Cleo worktree. Pinning a tab moves it to the front of the group and still allows in-place replacement. **All tabs** searches titles, URLs, projects and branches, including pages still running in the built-in browser.

Drag a session or page to either edge to split the workspace. With both panes open, drop a tab onto the pane to replace. Its previous tab stays open. Drag a visible tab onto the opposite pane to swap them. Drag the divider to resize the panes or double-click it for equal widths. Choose **Merge panes** at the top right to return to one pane. Moving a tab or group keeps its working directory. Tasks in the same directory can still edit the same files.

You can compose and send messages independently. The blue indicator marks the pane that controls the inspector and approval shortcuts.

## 4. Go further

| To | Do this |
| --- | --- |
| Continue with another client | Pick one in the model menu and send a message. See [Handoffs](handoff.en.md) |
| Split work between agents | Type `/swarm goal`. See [Swarm](swarm.en.md) |
| Repeat a set of steps | Draft with `/create-workflow`, run with `/workflow`. See [Workflows](workflows.en.md) |
| Let an agent use a browser | Type `/computeruse request`. See [Computer use](computer-use.en.md) |
| Use your local skills | Type `/` to search. See [Local skills](skills.en.md) |
| Pick up an earlier discussion | Ask the agent to find it. See [Memory and history](history.en.md) |

Press ⌘K / Ctrl+K to search commands and all conversations, and ⌘/ or Ctrl+/ for every shortcut. Change the language under **Settings → Appearance**. Tasks keep running in the background when you close the window; quit Cleo from the tray or the app menu.

## Run from source

You need Git, Python 3.12, and Node.js 24.

macOS and Linux:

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

Windows PowerShell:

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

To start again, activate the virtual environment and run `npm --prefix ui start`. `CLEO_PYTHON` selects a specific interpreter.

## Browse the interface with demo data

Demo mode uses sample tasks and simulated replies, with no client sign-in.

```sh
npm ci --prefix ui
cd ui
npm exec -- vite --host 127.0.0.1
```

Open the address printed in the terminal. Press Ctrl+C to stop.

## Startup problems

| Symptom | Fix |
| --- | --- |
| A client shows **Not connected** | Check that its command is installed and on the desktop process's `PATH`, and that `config/harnesses.json` does not disable an entry of the same name |
| A client shows **Account unverified** | Cleo found the configuration. Check sign-in, region, and model in the client, then send a message |
| A source run exits and reports that it generated configuration | Review the `cleo.json` at the path shown, then start again |
| A Python module is missing | Check that `python --version` is 3.12, check the virtual environment and `CLEO_PYTHON`, and reinstall dependencies |
| An old Chat conversation is missing | Those are now standalone tasks; search for them in the sidebar |
