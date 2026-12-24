import { t as tr } from "../i18n.mjs";
/** Wires Cleo's computer use into Electron: built-in browser, the user's browser through the Cleo
 * extension, host control, bridge, files. */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CleoBrowser } from "./browser.mjs";
import { createElementPicker } from "./element-picker.mjs";
import { ComputerBridge } from "./bridge.mjs";
import { ComputerBroker } from "./broker.mjs";
import { FILE_SCHEME, WorkspaceFiles } from "./files.mjs";
import { HostControls, readPreferences, writePreferences } from "./host-ui.mjs";
import { UserBrowser } from "./user-browser.mjs";
import { UserBrowserSetup, installedBrowsers } from "./user-browser-setup.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const appUrl = new URL("../../dist/index.html", import.meta.url).href;

export { registerComputerSchemes } from "./schemes.mjs";

/** Forwards host-desktop operations to the Python backend, which owns SendInput. */
export class HostClient {
  constructor(backend) { this.backend = backend; }

  async call(op, args, signal) {
    signal?.throwIfAborted();
    const cancel = () => { void this.backend.request("computer_host_stop", { reason: "cancel" }).catch(() => {}); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await this.backend.request("computer_host", { op, arguments: args });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  stop({ reason = "stop" } = {}) {
    return this.backend.request("computer_host_stop", { reason });
  }
}

/** Websites the user allowed for their own browser, kept with the other computer-use preferences. */
export class PreferenceSitePolicy {
  constructor(path) { this.path = path; }
  entries() { const value = readPreferences(this.path).sites; return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
  allowed(host) { const entries = this.entries(); return entries["*"] === "always" || entries[host] === "always"; }
  allow(host) { writePreferences(this.path, { sites: { ...this.entries(), [host]: "always" } }); }
  remove(host) { const next = { ...this.entries() }; delete next[host]; writePreferences(this.path, { sites: next }); }
  list() { const entries = this.entries(); return Object.keys(entries).filter(host => entries[host] === "always").sort(); }
}

export class ComputerUse {
  constructor({ electron, app, backend }) {
    this.electron = electron;
    this.app = app;
    this.backend = backend;
    this.files = new WorkspaceFiles();
    this.browser = new CleoBrowser({
      electron,
      downloadsDir: join(app.getPath("downloads"), "Cleo"),
      overlay: { html: join(here, "agent-overlay.html"), preload: join(here, "overlay-preload.cjs") },
    });
    this.preferencesPath = join(app.getPath("userData"), "computer-use-ui.json");
    const bridgeDirectory = join(app.getPath("userData"), "computer-bridge");
    this.userBrowser = new UserBrowser({ electron, enabled: () => !this.userBrowserPreferences().disabled });
    this.userBrowserSetup = new UserBrowserSetup({ userData: app.getPath("userData"), bridgeDirectory });
    this.broker = new ComputerBroker({ browser: this.browser, host: new HostClient(backend), backend, platform: process.platform,
      userBrowser: this.userBrowser, sites: new PreferenceSitePolicy(this.preferencesPath) });
    this.controls = new HostControls({ electron, broker: this.broker,
      preferencesPath: this.preferencesPath,
      files: { preload: join(here, "overlay-preload.cjs"), statusHtml: join(here, "host-status.html") } });
    this.bridge = new ComputerBridge({ directory: bridgeDirectory,
      handler: (request, signal) => this.dispatch(request, signal),
      onLink: (socket, request, rest) => this.userBrowser.accept(socket, request, rest) });
    this.windows = new Set();
    this.pushTimer = null;
    this.bridgeError = "";
    this.broker.on("state", () => this.push());
    this.broker.on("sites", () => this.push());
    this.userBrowser.on("state", () => this.push());
    this.browser.on("state", () => this.push());
    this.browser.on("user-input", ({ tab, event, input }) => this.userInput(tab, event, input));
    this.browser.on("file-chooser", () => this.push());
    this.browser.on("hibernated", () => this.push());
    this.browser.on("tabs", threadId => {
      // A tab may also close itself. Let hibernation finish saving its URLs first.
      if (!threadId?.startsWith("!manual-") || this.browser.closed) return;
      queueMicrotask(() => {
        const context = this.browser.contexts.get(threadId);
        if (context && !context.tabs.size && !context.hibernated) void this.forgetThread(threadId);
      });
    });
  }

  /** Purpose: Start the bridge before the backend so tool processes can find it. */
  async start() {
    const { session } = this.electron;
    const handler = request => this.files.respond(request);
    // Every conversation's isolated session serves workspace previews; sessions are created lazily.
    this.browser.registerProtocol(FILE_SCHEME, handler);
    if (!await session.defaultSession.protocol.isProtocolHandled(FILE_SCHEME)) {
      session.defaultSession.protocol.handle(FILE_SCHEME, handler);
    }
    try {
      process.env.CLEO_COMPUTER_BRIDGE = await this.bridge.start();
    } catch (error) {
      this.bridgeError = tr("index.could_not_start_the_computer_control_channel_value", { p0: error.message });
      delete process.env.CLEO_COMPUTER_BRIDGE;
    }
    // Pages nobody used for ten minutes are released unless an action is still in flight.
    this.browser.startIdleReclaim?.({ busy: threadId => this.broker.threadBusy(threadId) });
    // After the user connected a browser once, keep the host's paths current across updates.
    if (this.userBrowserPreferences().setup) void this.userBrowserSetup.prepare().catch(() => {});
  }

  userBrowserPreferences() {
    const value = readPreferences(this.preferencesPath).userBrowser;
    return value && typeof value === "object" ? value : {};
  }

  /** Purpose: Connect or disconnect the user's browser from Settings. */
  async userBrowserAction(params = {}) {
    if (params.action === "connect") {
      writePreferences(this.preferencesPath, { userBrowser: { ...this.userBrowserPreferences(), setup: true, disabled: false } });
      const { extensionDir } = await this.userBrowserSetup.prepare();
      if (params.kind) this.userBrowserSetup.openExtensionsPage(String(params.kind));
      if (params.reveal !== false) this.electron.shell.showItemInFolder(join(extensionDir, "manifest.json"));
      this.push();
      return;
    }
    if (params.action === "disconnect") {
      writePreferences(this.preferencesPath, { userBrowser: { ...this.userBrowserPreferences(), disabled: true } });
      await this.userBrowser.disconnect();
      return;
    }
    if (params.action === "reveal") {
      this.electron.shell.showItemInFolder(join(this.userBrowserSetup.extensionDir, "manifest.json"));
      return;
    }
    throw new Error(tr("index.unknown_computer_panel_action"));
  }

  async dispatch(request, signal) {
    const identity = request?.identity && typeof request.identity === "object" ? request.identity : {};
    if (request?.op === "tools") return this.broker.catalog(identity);
    if (request?.op === "call") return this.broker.call(identity, request.name, request.arguments ?? {}, signal);
    throw new Error(tr("index.unknown_computer_control_request"));
  }

  attachWindow(window) {
    this.windows.add(window);
    this.browser.attachWindow(window);
    this.picker?.dispose();
    const picker = createElementPicker({ electron: this.electron, browser: this.browser, window, onChange: () => this.push() });
    this.picker = picker;
    window.once("closed", () => {
      this.windows.delete(window);
      if (this.picker === picker) {
        picker.dispose();
        this.picker = null;
      }
    });
  }

  /** Which browsers are installed; looked up at most every 30 s, since state is pushed often. */
  installedBrowsers() {
    const now = Date.now();
    if (!this.browserScan || now - this.browserScan.at > 30_000) {
      this.browserScan = { at: now, list: installedBrowsers().map(({ kind, name, executable }) => ({ kind, name, installed: Boolean(executable) })) };
    }
    return this.browserScan.list;
  }

  state() {
    const preferences = this.userBrowserPreferences();
    const state = this.broker.state();
    // Only the trusted renderer gets the complete tab strip. The broker's tool
    // contract and individual thread facades never enumerate other threads' tabs.
    const contexts = Object.fromEntries([...this.browser.contexts].map(([id, c]) => [id, this.browser.contextState(c)]));
    return { ...state, browser: { ...state.browser, contexts }, elements: this.picker?.state(),
      ...this.controls.status(), bridgeError: this.bridgeError,
      userBrowserSetup: { browsers: this.installedBrowsers(),
        prepared: Boolean(preferences.setup), disabled: Boolean(preferences.disabled), extensionDir: this.userBrowserSetup.extensionDir } };
  }

  push() {
    this.controls.update();
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      const state = this.state();
      for (const window of this.windows) {
        // Match the IPC handler's trusted top-level page for unsolicited state too.
        if (!window.isDestroyed() && window.webContents.getURL() === appUrl) {
          window.webContents.send("cleo:computer:state", state);
        }
      }
    }, 60);
  }

  /** Real keyboard input into the page while the AI operates it counts as taking over. */
  userInput(tab, _event, input) {
    const context = tab.context;
    if (!context) return;
    this.browser.touch(context);
    if (input.type !== "keyDown" || !this.broker.browserEngaged(context.threadId)) return;
    if (tab.id !== context.activeId) return;
    void this.broker.takeover("browser", "keyboard", context.threadId);
  }

  /** Purpose: Convert renderer CSS pixels to window DIPs and place the shown conversation's browser. */
  setViewport(window, rect, threadId = null, views) {
    const zoom = window.webContents.getZoomFactor() || 1;
    const toDips = value => {
      const [left, top, w, h] = ["x", "y", "width", "height"].map(key => Number(value?.[key]) * zoom);
      if (![left, top, w, h].every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)) {
        throw new Error(tr("index.invalid_browser_bounds"));
      }
      // Round shared edges once: two adjoining views should never overlap at fractional zoom.
      const x = Math.round(left), y = Math.round(top);
      return { x, y, width: Math.round(left + w) - x, height: Math.round(top + h) - y };
    };
    if (views !== undefined) {
      if (!Array.isArray(views) || views.length > 2) throw new Error(tr("index.invalid_browser_bounds"));
      this.browser.setViewports(threadId, views.map(view => ({
        threadId: String(view?.threadId || ""), tabId: String(view?.tabId || ""), rect: toDips(view?.rect),
      })));
      return;
    }
    // The panel names the conversation it shows. With none selected (a new draft, nothing open)
    // the previously shown browser leaves the window and panel actions have no target.
    this.browser.setForeground(threadId ? String(threadId) : null);
    if (!rect) { this.browser.setViewport(null); return; }
    this.browser.setViewport(toDips(rect));
  }

  /** The conversation a panel request belongs to: explicit, else the one being shown. */
  threadFor(params = {}) {
    const threadId = String(params.threadId || this.browser.foregroundId || "");
    if (!threadId) throw new Error(tr("broker.select_a_task_first"));
    return threadId;
  }

  async browserAction(window, params = {}) {
    const { action } = params;
    const threadId = this.threadFor(params);
    const view = this.browser.forThread(threadId);
    const tab = () => view.requireTab(params.tabId || view.activeId);
    // A user steering a conversation's browser takes control of it away from the AI first.
    const userAction = !["openDownloads", "pickFiles", "cancelFiles", "dialog"].includes(action);
    if (userAction && this.broker.browserEngaged(threadId)) await this.broker.takeover("browser", "chrome", threadId);
    view.touch();
    let createdTabId;
    const actions = {
      navigate: () => view.navigate((params.tabId ? tab() : view.ensureTab()).id, params.url),
      back: () => view.history(tab().id, "back"),
      forward: () => view.history(tab().id, "forward"),
      reload: () => view.history(tab().id, "reload"),
      stop: () => view.history(tab().id, "stop"),
      newTab: () => {
        createdTabId = view.createTab({ activate: true }).id;
        return params.url ? view.navigate(createdTabId, params.url) : null;
      },
      activate: () => view.activate(params.tabId),
      close: () => view.hibernated ? this.browser.closeSleeping(threadId, params.tabId) : view.close(params.tabId),
      wake: () => view.wake(),
      zoomIn: () => view.setZoom(tab().id, tab().wc.getZoomFactor() + 0.1),
      zoomOut: () => view.setZoom(tab().id, tab().wc.getZoomFactor() - 0.1),
      zoomReset: () => view.setZoom(tab().id, 1),
      dialog: () => view.handleDialog(tab().id, params.accept === true, typeof params.text === "string" ? params.text : ""),
      cancelFiles: () => view.cancelFileChooser(tab().id),
      pickFiles: async () => {
        const current = tab();
        if (!current.fileChooser) throw new Error(tr("index.the_page_has_no_pending_file_chooser"));
        const result = await this.electron.dialog.showOpenDialog(window, { title: tr("index.choose_files_to_upload_to_the_page"),
          properties: current.fileChooser.mode === "selectMultiple" ? ["openFile", "multiSelections"] : ["openFile"] });
        if (result.canceled || !result.filePaths.length) return null;
        return view.setFiles(current.id, result.filePaths);
      },
      openDownloads: () => {
        const item = view.downloads.find(download => download.id === params.downloadId);
        if (item) this.electron.shell.showItemInFolder(item.path);
        else this.electron.shell.openPath(this.browser.downloadsDir);
      },
    };
    if (!Object.hasOwn(actions, action)) throw new Error(tr("index.unknown_browser_operation"));
    await actions[action]();
    return createdTabId ? { ...this.state(), createdTabId } : this.state();
  }

  /** Purpose: Serve Cleo's own UI. Input: validated IPC from the main window. Output: state. */
  async handle(window, action, params = {}) {
    if (action === "state") return this.state();
    if (action === "viewport") { this.setViewport(window, params.rect || null, params.threadId ? String(params.threadId) : null, params.views); return null; }
    if (action === "elements") {
      if (params.action === "pick") {
        const id = this.threadFor(params);
        if (this.broker.browserEngaged(id)) await this.broker.takeover("browser", "chrome", id);
      }
      await this.picker?.handle(params);
      return this.state();
    }
    if (action === "browser") return this.browserAction(window, params);
    if (action === "authorize") { await this.broker.answerAuthorization(String(params.id || ""), params.granted === true); return this.state(); }
    if (action === "site") { this.broker.answerSite(String(params.id || ""), String(params.choice || "")); return this.state(); }
    if (action === "removeSite") { this.broker.sites.remove(String(params.host || "")); this.push(); return this.state(); }
    if (action === "userTabs") { await this.userBrowser.refreshTabs(); return { ...this.state(), userTabs: this.userBrowser.tabs() }; }
    if (action === "userTarget") { this.broker.pickUserTarget(String(params.threadId || ""), String(params.tabId || "")); return this.state(); }
    if (action === "userBrowser") { await this.userBrowserAction(params); return this.state(); }
    if (action === "takeover") { await this.broker.takeover(params.target, "user", params.threadId ? String(params.threadId) : null); return this.state(); }
    if (action === "handback") { await this.broker.handback(params.target, params.threadId ? String(params.threadId) : null); return this.state(); }
    if (action === "stop") return { ...this.state(), stopResult: await this.broker.stop({ source: "panel", threadId: params.threadId ? String(params.threadId) : null }) };
    if (action === "shortcut") { this.controls.setShortcut(String(params.value || "")); return this.state(); }
    if (action === "preview") {
      const file = await this.files.read(String(params.root || ""), String(params.path || ""));
      if (!["html", "pdf", "image", "text", "markdown"].includes(file.kind)) throw new Error(tr("index.this_file_cannot_be_previewed_in_the_built_in_browser"));
      const threadId = this.threadFor(params);
      const view = this.browser.forThread(threadId);
      if (this.broker.browserEngaged(threadId)) await this.broker.takeover("browser", "preview", threadId);
      const tab = view.createTab({ activate: true });
      await view.navigate(tab.id, file.url);
      return { ...this.state(), createdTabId: tab.id };
    }
    throw new Error(tr("index.unknown_computer_panel_action"));
  }

  handleFiles(op, params = {}) {
    const root = String(params.root || "");
    if (op === "list") return this.files.list(root, String(params.path || ""));
    if (op === "read") return this.files.read(root, String(params.path || ""));
    if (op === "locate") return this.files.locate(root, String(params.href || ""));
    throw new Error(tr("index.unknown_file_operation"));
  }

  /** Clicks from the overlay page or the always-on-top host status bar. */
  overlay(sender, action) {
    const fromOverlay = this.browser.overlayOwner(sender);
    const fromStatus = this.controls.isStatusWindow(sender);
    if (!fromOverlay && !fromStatus) return;
    if (action === "takeover-browser" && fromOverlay) void this.broker.takeover("browser", "overlay", fromOverlay);
    else if (action === "takeover-desktop" && fromStatus) void this.broker.takeover("desktop", "status-bar");
    else if (action === "handback-desktop" && fromStatus) void this.broker.handback("desktop");
    else if (action === "stop" && fromStatus) void this.broker.stop({ source: "status-bar" });
  }

  /** Purpose: Release a deleted conversation's browser, queue and site data. */
  async forgetThread(threadId) {
    this.picker?.forgetThread?.(String(threadId));
    this.broker.forgetThread(String(threadId));
    await this.browser.releaseThread(String(threadId));
  }

  async close() {
    clearTimeout(this.pushTimer);
    this.picker?.dispose();
    this.picker = null;
    await this.broker.close().catch(() => {});
    this.controls.close();
    await this.bridge.close().catch(() => {});
    await this.browser.shutdown().catch(() => {});
  }
}
