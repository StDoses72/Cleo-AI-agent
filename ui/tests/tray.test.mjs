import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { loadWorkspaceWindow, reopenWorkspaceWindow, workspaceInterfaceStarted, workspaceWindowState } from "../electron/workspace-window.mjs";
import { createTrayController } from "../electron/tray.mjs";
import { createQuitBarrier } from "../electron/shutdown.mjs";

test("memory navigation arriving before React subscribes is delivered once and unsubscribes cleanly", () => {
  const ipcRenderer = new EventEmitter();
  const exposed = {};
  runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
    process: { platform: "win32", argv: ["--cleo-desktop-mock"] },
    require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } } }),
  });
  ipcRenderer.emit("cleo:open-memory");
  let calls = 0;
  const unsubscribe = exposed.cleoWindow.onOpenMemory(() => calls++);
  assert.equal(calls, 1);
  ipcRenderer.emit("cleo:open-memory");
  assert.equal(calls, 2);
  unsubscribe();
  ipcRenderer.emit("cleo:open-memory");
  assert.equal(calls, 2);
  const finalUnsubscribe = exposed.cleoWindow.onOpenMemory(() => calls++);
  assert.equal(calls, 3);
  finalUnsubscribe();
});

function event() {
  return { prevented: false, preventDefault() { this.prevented = true; } };
}

function fixture({ platform = "win32", failure, canOpen = () => true, reopenWindow } = {}) {
  const windows = [], trays = [], errors = [], memory = [];
  const app = new EventEmitter();
  app.quitCalls = 0;
  app.quit = () => {
    app.quitCalls++;
    const request = event();
    app.emit("before-quit", request);
    if (request.prevented) return;
    for (const window of windows) if (!window.isDestroyed()) window.close();
    app.emit("will-quit");
  };
  class Window extends EventEmitter {
    visible = true;
    minimized = false;
    destroyed = false;
    focused = false;
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; }
    show() { this.visible = true; this.emit("show"); }
    hide() { this.visible = false; this.focused = false; }
    focus() { this.focused = true; }
    close() {
      const request = event();
      this.emit("close", request);
      if (!request.prevented) this.destroy();
      return request;
    }
    destroy() { this.destroyed = true; this.visible = false; this.emit("closed"); }
  }
  class Tray extends EventEmitter {
    destroyed = false;
    constructor() {
      super();
      if (failure === "create") throw new Error("Tray unavailable");
      trays.push(this);
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    setToolTip() {}
    setContextMenu(menu) {
      if (failure === "menu") throw new Error("Tray menu unavailable");
      this.menu = menu;
    }
  }
  const image = { isEmpty: () => failure === "image", resize: () => image };
  const createWindow = () => {
    const window = new Window();
    windows.push(window);
    controller.attachWindow(window);
    return window;
  };
  const controller = createTrayController({
    app, Tray, nativeImage: { createFromPath: () => image }, iconPath: "cleo.png",
    Menu: { buildFromTemplate: items => items }, platform, canOpen, createWindow, reopenWindow,
    onError: error => errors.push(error),
    onOpenMemory: window => memory.push({ window, visible: window.isVisible() }),
  });
  controller.start();
  const window = createWindow();
  const click = label => trays[0].menu.find(item => item.label === label).click();
  return { app, controller, window, windows, trays, errors, memory, click };
}

test("closing hides the live main window and tray or activation restores that same window", () => {
  const f = fixture();
  assert.equal(f.window.close().prevented, true);
  assert.equal(f.controller.isVisible(), false);
  assert.equal(f.window.isDestroyed(), false);
  assert.equal(f.app.quitCalls, 0);
  f.window.minimized = true;
  f.click("打开 Cleo");
  assert.equal(f.window.isVisible(), true);
  assert.equal(f.window.isMinimized(), false);
  assert.equal(f.window.focused, true);
  f.window.hide();
  f.trays[0].emit("click");
  assert.equal(f.window.isVisible(), true);
  f.window.hide();
  f.app.emit("activate");
  assert.equal(f.window.isVisible(), true);
  assert.equal(f.windows.length, 1);
});

test("opening Cleo again asks the window it already has for its workspace", () => {
  const asked = [];
  const f = fixture({ reopenWindow: window => asked.push(window) });
  f.window.hide();
  f.click("打开 Cleo");
  assert.deepEqual(asked, [f.window]);
  f.window.destroy();
  f.click("打开 Cleo");
  assert.equal(f.windows.length, 2);
  assert.deepEqual(asked, [f.window]);
});

test("memory management opens the window before delivering navigation", () => {
  const f = fixture();
  f.window.close();
  f.click("记忆管理");
  assert.deepEqual(f.memory, [{ window: f.window, visible: true }]);
});

test("tray quit waits for all application writers and then closes the window and tray", async () => {
  const f = fixture();
  const writer = Promise.withResolvers();
  let closes = 0;
  f.app.on("before-quit", createQuitBarrier({
    close: [() => { closes++; return writer.promise; }],
    onError: assert.fail, quit: () => f.app.quit(),
  }));
  const finished = new Promise(resolve => f.app.once("will-quit", resolve));
  f.window.hide();
  f.click("退出 Cleo");
  assert.equal(f.controller.isQuitting(), true);
  assert.equal(closes, 1);
  assert.equal(f.window.isDestroyed(), false);
  f.click("打开 Cleo");
  f.app.emit("activate");
  assert.equal(f.window.isVisible(), false);
  writer.resolve();
  await finished;
  assert.equal(closes, 1);
  assert.equal(f.window.isDestroyed(), true);
  assert.equal(f.trays[0].isDestroyed(), true);
});

test("application quit used by updates is never converted into hiding", () => {
  const f = fixture();
  f.app.quit();
  assert.equal(f.window.isDestroyed(), true);
  assert.equal(f.trays[0].isDestroyed(), true);
});

for (const platform of ["win32", "linux"]) for (const failure of ["image", "create", "menu"]) {
  test(`${platform} tray ${failure} failure preserves normal window close and application exit`, () => {
    const f = fixture({ platform, failure });
    assert.equal(f.errors.length, 1);
    assert.equal(f.window.close().prevented, false);
    f.app.emit("window-all-closed");
    assert.equal(f.app.quitCalls, 1);
    assert.ok(f.trays.every(tray => tray.isDestroyed()));
  });
}

test("macOS without a tray keeps normal application-menu and dock lifecycle", () => {
  const f = fixture({ platform: "darwin", failure: "create" });
  f.window.close();
  f.app.emit("window-all-closed");
  assert.equal(f.app.quitCalls, 0);
  f.app.emit("activate");
  assert.equal(f.windows.length, 2);
  assert.equal(f.controller.getWindow(), f.windows[1]);
});

test("Windows session shutdown begins cleanup without preventing the session-end event", () => {
  const f = fixture();
  const request = event();
  f.window.emit("query-session-end", request);
  assert.equal(request.prevented, false);
  assert.equal(f.app.quitCalls, 1);
  assert.equal(f.window.isDestroyed(), true);
});

test("a destroyed window can be recreated and repeated startup does not duplicate the tray", () => {
  const f = fixture();
  f.controller.start();
  assert.equal(f.trays.length, 1);
  f.window.destroy();
  f.click("打开 Cleo");
  assert.equal(f.windows.length, 2);
  assert.equal(f.controller.getWindow(), f.windows[1]);
});

test("restart preparation prevents opening or memory navigation", () => {
  const f = fixture({ canOpen: () => false });
  f.window.hide();
  f.click("打开 Cleo");
  f.click("记忆管理");
  assert.equal(f.window.isVisible(), false);
  assert.equal(f.memory.length, 0);
});

test("failed workspace load and renderer crash offer a retry without a reload loop", async () => {
  const window = { webContents: new EventEmitter(), isDestroyed: () => false,
    async loadFile(path) {
      assert.equal(path, "workspace");
      if (++loads === 1) throw new Error("failed to load");
    } };
  let loads = 0;
  let quitting = false;
  const reasons = [];
  const dialog = { async showMessageBox(owner, options) {
    assert.equal(owner, window);
    reasons.push(options.detail);
    return { response: reasons.length === 1 ? 0 : 1 };
  } };
  await loadWorkspaceWindow(window, { index: "workspace", dialog, isQuitting: () => quitting });
  assert.equal(loads, 2);
  window.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reasons, ["failed to load", "crashed"]);
  assert.equal(loads, 2);
  quitting = true;
  window.webContents.emit("render-process-gone", {}, { reason: "killed" });
  assert.equal(reasons.length, 2);
});

test("opening Cleo again loads a workspace whose failure was dismissed and leaves a working one alone", async () => {
  const failures = ["failed to load", "failed again"];
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let loads = 0;
  let dismiss;
  const window = { webContents: new EventEmitter(), isDestroyed: () => false,
    async loadFile() {
      loads++;
      if (failures.length) throw new Error(failures.shift());
    } };
  const dialog = { showMessageBox: () => new Promise(resolve => { dismiss = () => resolve({ response: 1 }); }) };
  const loading = loadWorkspaceWindow(window, { index: "workspace", dialog, isQuitting: () => false });
  await tick();
  reopenWorkspaceWindow(window);
  assert.equal(loads, 1, "the message is still open");
  dismiss();
  await loading;
  reopenWorkspaceWindow(window);
  assert.equal(loads, 2, "a dismissed first load is tried again");
  await tick();
  dismiss();
  await tick();
  reopenWorkspaceWindow(window);
  assert.equal(loads, 3, "a dismissed retry is tried again");
  await tick();
  reopenWorkspaceWindow(window);
  assert.equal(loads, 3, "a workspace that is showing is not loaded again");
  window.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await tick();
  dismiss();
  await tick();
  reopenWorkspaceWindow(window);
  assert.equal(loads, 4, "a dismissed crash is loaded again");
});

function blankWindow() {
  const window = { webContents: new EventEmitter(), loads: 0, crashed: 0, isDestroyed: () => false,
    isVisible: () => true, isMinimized: () => false, async loadFile() { this.loads++; } };
  window.webContents.forcefullyCrashRenderer = () => { window.crashed++; };
  return window;
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("a page that loads but never starts its interface says so, reloads on request, and is reloaded when Cleo opens again (#195)", async () => {
  const window = blankWindow();
  const asked = [], recorded = [], marks = [];
  const answers = [1, 0];
  const dialog = { showMessageBox: async (_window, options) => { asked.push(options); return { response: answers.shift() }; } };
  const timeline = { mark: name => marks.push(name), failed: (reason, detail) => recorded.push([reason, detail]) };
  await loadWorkspaceWindow(window, { index: "workspace", dialog, isQuitting: () => false, timeline, interfaceTimeoutMs: 15 });
  window.webContents.emit("console-message", { level: "error", message: "SyntaxError: Unexpected token '<'" });
  window.webContents.emit("did-finish-load");
  await wait(40);
  assert.deepEqual(recorded, [["interface-not-started", "SyntaxError: Unexpected token '<'"]]);
  assert.equal(asked[0].detail, "SyntaxError: Unexpected token '<'");
  assert.deepEqual(asked[0].buttons.length, 2, "the message offers a reload even though the page shows nothing");
  assert.deepEqual(workspaceWindowState(window), { exists: true, visible: true, minimized: false,
    pageLoaded: true, interfaceStarted: false, failed: true, unresponsive: false });
  reopenWorkspaceWindow(window);
  assert.equal(window.loads, 2, "opening Cleo again reloads the blank window");
  window.webContents.emit("did-finish-load");
  workspaceInterfaceStarted(window);
  await wait(40);
  assert.equal(asked.length, 1, "an interface that reported in time is left alone");
  assert.deepEqual(marks, ["pageLoaded", "pageLoaded", "interfaceStarted"]);
  reopenWorkspaceWindow(window);
  assert.equal(window.loads, 2, "a window that shows its interface is not reloaded");
});

test("a window that never reports its interface (the demo window) is not called blank, and still recovers from a crash", async () => {
  const window = blankWindow();
  const asked = [];
  const dialog = { showMessageBox: async (_window, options) => { asked.push(options.detail); return { response: 0 }; } };
  await loadWorkspaceWindow(window, { index: "workspace", dialog, isQuitting: () => false, interfaceTimeoutMs: null });
  window.webContents.emit("did-finish-load");
  await wait(40);
  assert.deepEqual(asked, []);
  window.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await wait(10);
  assert.deepEqual(asked, ["crashed"]);
  assert.equal(window.loads, 2);
});

test("a window that stops responding is replaced on request, without reporting its own end as a crash", async () => {
  const window = blankWindow();
  const asked = [];
  const dialog = { showMessageBox: async (_window, options) => { asked.push(options.message); return { response: 0 }; } };
  await loadWorkspaceWindow(window, { index: "workspace", dialog, isQuitting: () => false, interfaceTimeoutMs: 1000 });
  window.webContents.emit("did-finish-load");
  workspaceInterfaceStarted(window);
  window.webContents.emit("unresponsive");
  await wait(10);
  assert.equal(window.crashed, 1);
  assert.equal(window.loads, 2);
  window.webContents.emit("render-process-gone", {}, { reason: "killed" });
  await wait(10);
  assert.equal(asked.length, 1);
  window.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await wait(10);
  assert.equal(asked.length, 2, "a later crash is reported");
});
