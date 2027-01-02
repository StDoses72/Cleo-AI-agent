# Computer use

[Documentation](../README.en.md) · [简体中文](computer-use.md)

In a Claude Code or Codex task, ask the agent to “open a browser” to get a new workspace tab. To check a UI change, try “Open localhost:5173, go to Settings and see whether the dialog covers the Save button.” If the page is already open, refer to “this page” or select elements and send them to the conversation.

You can also use `/computeruse request` to ask explicitly for computer control. The agent chooses a target for the task.

| Target | Suited to | Setup |
| --- | --- | --- |
| Built-in browser (default) | Ordinary web pages and local development previews | None |
| Your browser | Sites you are signed in to in Chrome or Edge | Connect the Cleo extension once, then allow sites |
| This computer (Windows) | Desktop apps, system dialogs, and work across apps | Allow once per task run |

Both browser targets work in the background, so you can keep using your mouse and keyboard.

## The Computer tab

For the browser extension and the local desktop, the **Computer** tab on the right shows the target and recent activity. The built-in browser opens in the workspace with takeover and stop controls above the page.

- **Take over**: the agent pauses at once. Clicking in the built-in browser view, or working in the target tab, also takes over.
- **Return control to AI**: the agent takes a new screenshot and continues.
- **Stop**: cancels queued actions and stops the task.

Permission requests appear above the message box, like other approvals.

## Built-in browser

Each task has its own browser with separate tabs, sign-ins, and downloads. You and the agent use the same view. Select **+ → Browser** at the top right or ask the agent to open a page. Moving a page into another project group preserves its original session, sign-in and permissions. A page opened before a conversation exists uses temporary storage.

### Send page elements to chat

1. Choose **Select** in the built-in browser. Click an element, drag it into the composer, or draw a box. A box includes elements whose center or at least half of their area is inside it. One box creates one group.
2. Expand the group to inspect or remove items. Optionally track an element to include its last six changes. Check the preview for private information before sending.
3. Sending ends tracking. Navigation detaches references and replacing a node does not silently select its replacement. Each message can include up to 20 elements.

This works on ordinary websites. The picker reads the visible top-level page and skips forms, editable areas, embedded frames and canvases.

### Browsing and downloads

- The address bar accepts URLs, development servers such as `localhost:5173`, and searches.
- Sign-ins are stored with the task, survive restarts, and are cleared when you delete the task.
- Downloads go to `Downloads/Cleo`. The agent can upload files from the current working directory.
- The browser sleeps after 10 idle minutes and reopens its pages when used again.

## Your browser

### Connect

1. Open **Settings → Computer use → Your browser** and select **Connect** in the Chrome or Edge row. Cleo opens the extensions page and the extension folder.
2. Turn on **Developer mode**, select **Load unpacked**, and choose the Cleo extension folder that opened.
3. The browser is ready when the row shows **Connected**.

Cleo uses your existing browser profile and sign-ins, and connects to one browser at a time.

### Allow sites

The agent asks the first time it visits a site. Allow it once, always allow the site, allow all sites, or deny. Manage allowed sites under **Settings → Computer use**. When a page moves to a new site, Cleo asks again.

### How it works

- The agent works in background tabs. New tabs go into a tab group named **Cleo**, and it closes only tabs it opened.
- **Change** in the Computer tab picks another target tab. If the target tab is closed, the agent asks which one to use next.
- The browser shows its debugging bar while the agent works and removes it when idle. Cancelling the bar, closing the browser, or disconnecting the extension stops the task.

## This computer (Windows)

When the agent needs a desktop app, it states why and asks for permission, which lasts for the current task run.

- A bar at the top of the screen shows the current action with **Take over** and **Stop**.
- `Ctrl+Alt+Esc` stops at once: it cancels all input, releases held keys, and revokes the permission. Change the shortcut under **Settings → Computer use**.
- The agent pauses when you move the mouse or press a key.
- Multiple displays and different scaling factors are supported.
- UAC prompts, the sign-in screen, and windows running as administrator are yours to operate.

One task controls the computer at a time.

## Security design

- Pages in the built-in browser run in a sandbox, separate from Cleo's interfaces and local files. Camera and microphone requests are always denied.
- Agent tools and the browser extension connect to Cleo through local named pipes or private Unix sockets.
- Only you can grant permission, in Cleo. Web pages and screen contents are treated as data.

[ADR 0017](../adr/0017-agent-chosen-computer-modes.md) covers the design of the three targets, and the [desktop client](../../ui/README.md) covers implementation and tests.
