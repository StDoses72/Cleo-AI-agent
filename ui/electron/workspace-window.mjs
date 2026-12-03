import { t as tr } from "./i18n.mjs";

const windows = new WeakMap();

/** Opening Cleo again asks for a workspace that failed to show; one that is showing stays as it is. */
export function reopenWorkspaceWindow(window) {
  windows.get(window)?.reload();
}

/** The window's interface reported itself (its loading screen or workspace is on screen, #195). */
export function workspaceInterfaceStarted(window) {
  windows.get(window)?.interfaceStarted();
}

/** Purpose: What a launch record says about the window (#195). Input: window or null.
 * Output: whether it exists, is visible, loaded its page, started its interface, or is failing. */
export function workspaceWindowState(window) {
  if (!window || window.isDestroyed()) return { exists: false };
  return { exists: true, visible: window.isVisible?.() ?? null, minimized: window.isMinimized?.() ?? null,
    ...(windows.get(window)?.state() ?? {}) };
}

/** Reload the local workspace only on request; repeated failures must not start a crash loop.
 * A page that loads but never starts its interface (a blank window, #195) and a window that stops
 * responding get the same visible message and reload as a page that fails to load.
 * `interfaceTimeoutMs: null` leaves out the wait for the interface, for a window that never reports it. */
export function loadWorkspaceWindow(window, { index, dialog, isQuitting, timeline = null, interfaceTimeoutMs = 20000 }) {
  let prompting = false;
  // Set from a failure until the next load starts: a dismissed message leaves the window empty.
  let failed = false;
  let pageLoaded = false;
  let started = false;
  let unresponsive = false;
  // A renderer this module ended itself to reload a hung page is not a crash to report.
  let replacing = false;
  let watchdog = null;
  let lastError = null;
  const canRecover = () => !isQuitting() && !window.isDestroyed();
  const load = () => {
    failed = false;
    pageLoaded = false;
    started = false;
    unresponsive = false;
    clearTimeout(watchdog);
    return window.loadFile(index).catch(error => {
      if (error.code !== "ERR_ABORTED") return recover("load-failed", error.message);
    });
  };
  windows.set(window, {
    reload: () => { if (failed && !prompting && canRecover()) void load(); },
    interfaceStarted: () => {
      if (started) return;
      started = true;
      clearTimeout(watchdog);
      timeline?.mark("interfaceStarted");
    },
    state: () => ({ pageLoaded, interfaceStarted: started, failed, unresponsive }),
  });
  async function recover(reason, detail) {
    failed = true;
    timeline?.failed(reason, detail);
    if (!canRecover() || prompting) return;
    prompting = true;
    console.error("Workspace window:", reason, detail);
    const { response } = await dialog.showMessageBox(window, {
      type: "error", title: "Cleo", message: tr(reason === "unresponsive" ? "main.workspace_not_responding"
        : "main.workspace_display_failed"), detail,
      buttons: [tr("computerpanel.reload"), tr("main.dismiss_window_error")], defaultId: 0, cancelId: 1,
    });
    prompting = false;
    if (response !== 0 || !canRecover()) return;
    if (unresponsive) {
      // A hung renderer does not take a new page; it is replaced.
      replacing = true;
      window.webContents.forcefullyCrashRenderer?.();
    }
    await load();
  }
  window.webContents.on("did-finish-load", () => {
    pageLoaded = true;
    timeline?.mark("pageLoaded");
    clearTimeout(watchdog);
    if (started || interfaceTimeoutMs === null) return;
    watchdog = setTimeout(() => {
      if (!started) void recover("interface-not-started", lastError ?? tr("main.workspace_interface_did_not_start"));
    }, interfaceTimeoutMs);
    watchdog.unref?.();
  });
  // What the page reported before its interface came up names a blank window's cause.
  window.webContents.on("console-message", (...args) => {
    const details = args[0] && typeof args[0] === "object" && "message" in args[0] ? args[0] : { level: args[1], message: args[2] };
    if (!started && (details.level === "error" || details.level === 3)) lastError = String(details.message).slice(0, 500);
  });
  window.webContents.on("preload-error", (_event, _path, error) => { lastError = String(error?.message ?? error).slice(0, 500); });
  window.webContents.on("unresponsive", () => {
    unresponsive = true;
    void recover("unresponsive");
  });
  window.webContents.on("responsive", () => { unresponsive = false; });
  window.webContents.on("render-process-gone", (_event, details) => {
    if (replacing) { replacing = false; unresponsive = false; return; }
    if (details.reason !== "clean-exit") void recover("renderer-gone", details.reason);
  });
  return load();
}
