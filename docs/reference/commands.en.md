# Commands and shortcuts

[Documentation](../README.en.md) · [简体中文](commands.md)

## Slash commands

Type `/` in the message box of a development task to open the menu.

| Command | Purpose |
| --- | --- |
| `/swarm <goal>` | Start a [swarm](../guide/swarm.en.md); also accepts a JSON task graph |
| `/create-workflow <description>` | Draft a [workflow](../guide/workflows.en.md) |
| `/workflow <id> <task>` | Run a saved workflow |
| `/workflow retry` | Continue the latest workflow run |
| `/computeruse <request>` | [Use a browser or the computer](../guide/computer-use.en.md) |
| `/new` | New task in the current project |
| `/cwd`, `/cd <path>` | Show the working directory; start a task in another directory |
| `/project`, `/project move <name>` | Show the project; move the task to another project |
| `/git`, `/diff` | Show repository status; refresh the Changes tab |
| `/model`, `/effort` | Show or set the model and reasoning effort |
| `/access`, `/approval` | Show or set [permissions](permissions.en.md) |
| `/sessions`, `/resume <id>` | List tasks; open a task |
| `/resume-native <id>` | Continue a session by the client's native session ID |
| `/native <id>` | View a native Codex session |
| `/account` | Show the client account |
| `/rename <title>`, `/archive` | Rename; archive and start a new task |
| `/fork`, `/compact` | Fork the session; compact the context (Codex) |
| `/help` | List commands |

Your local [skills](../guide/skills.en.md) are in the same menu.

## Keyboard shortcuts

Use ⌘ on macOS and Ctrl on Windows and Linux. Press ⌘/ or Ctrl+/ to see this list in the app.

| App | |
| --- | --- |
| ⌘K | Search commands and conversations |
| ⌘N | New task |
| Ctrl+Tab, Ctrl+Shift+Tab | Next, previous conversation |
| ⌘B | Show or hide the sidebar |
| ⌘⇧D | Show or hide the right panel |
| ⌘, | Settings |

| Message box | |
| --- | --- |
| Enter | Send; queue while a turn is running |
| ⌘Enter | Steer the current turn |
| Shift+Enter | New line |
| `/`, `@` | Commands; mention a file |
| ⌘L | Focus the message box |
| ⌘⇧M, ⌘⇧A | Open the model menu, the permissions menu |
| Esc | Stop the run |

| Review | |
| --- | --- |
| ↑ ↓ | Move the line cursor |
| Enter or C | Comment on the line |
| ⌘Enter | Save the comment |
| ← → | Switch tabs in the right panel |

A message can carry up to 20 files of up to 50 MB each.
