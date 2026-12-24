/** Element selection belongs to the user's draft, not to a browser automation session.
 * Only the local overlay can send hit coordinates. Readers receive bounded, inert
 * descriptions, never a handle for input into the tab or an arbitrary page script.
 */
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getLanguage } from "../i18n.mjs";
import { elementTargets } from "./element-targets.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const WORLD = 1107;
const MAX_ELEMENTS = 20;
const WORLD_TIMEOUT = 2500;
const SAME_SOURCE = (a, b) => a.threadId === b.threadId && a.tabId === b.tabId;
const text = (zh, en) => getLanguage() === "zh-CN" ? zh : en;

async function inspect(tab, operation, args) {
  if (!tab || tab.wc.isDestroyed()) throw Error("No page");
  let timer;
  try {
    // Only the operation name, numeric coordinates, booleans and main-generated ids
    // enter the script. Page content and draft text never become source code.
    const code = `(${elementTargets.toString()})(${JSON.stringify(operation)},${JSON.stringify(args)})`;
    return await Promise.race([
      tab.wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Page timeout")), WORLD_TIMEOUT); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function originLabel(url) {
  if (!URL.canParse(url)) return "";
  const parsed = new URL(url);
  if (parsed.protocol === "cleo-file:") return "cleo-file:";
  if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.origin;
  return "";
}

export function createElementPicker({ electron, browser, window, onChange }) {
  let overlay = null, active = null, closed = false, revision = 0, selectionId = 0, lastTargetId = null;
  let pollTimer = null, polling = false;
  const targets = new Map(); // internal identities, never serialized into the app state
  const listeners = new Map();
  let drafts = [];

  function state() {
    const picking = active && { threadId: active.threadId, tabId: active.tabId, targetId: active.targetId };
    return { revision, selectionId, lastTargetId, active: picking, drafts };
  }

  function changed() {
    if (closed) return;
    revision++;
    const live = drafts.some(group => group.items.some(item => item.tracking));
    if (live && !pollTimer) pollTimer = setInterval(poll, 450);
    if (!live && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    for (const [tab, unsubscribe] of listeners) {
      if (active?.tab === tab || [...targets.values()].includes(tab)) continue;
      unsubscribe();
      listeners.delete(tab);
    }
    onChange();
  }

  function forget(tab, ids) {
    if (ids.length && !tab.wc.isDestroyed()) void inspect(tab, "forget", { ids }).catch(() => {});
  }
  function detach(tab) {
    let dirty = false;
    if (active?.tab === tab) { dismiss(); dirty = true; }
    const ids = [];
    for (const group of drafts) for (const item of group.items) {
      if (targets.get(item.id) !== tab) continue;
      item.tracking = false;
      item.detached = true;
      ids.push(item.id);
      targets.delete(item.id);
      dirty = true;
    }
    forget(tab, ids);
    if (dirty) changed();
  }

  function observe(tab) {
    if (listeners.has(tab)) return;
    const leave = () => detach(tab);
    const navigate = event => { if (event.isMainFrame !== false) leave(); };
    const inPage = (_event, _url, main) => { if (main) leave(); };
    const events = ["destroyed", "did-navigate", "render-process-gone"];
    for (const name of events) tab.wc.on(name, leave);
    tab.wc.on("did-start-navigation", navigate);
    tab.wc.on("did-navigate-in-page", inPage);
    listeners.set(tab, () => {
      for (const name of events) tab.wc.off(name, leave);
      tab.wc.off("did-start-navigation", navigate);
      tab.wc.off("did-navigate-in-page", inPage);
    });
  }

  function updateItems(items, results) {
    let dirty = false;
    for (const result of results) {
      const item = items.find(i => i.id === result.id);
      if (!item || !targets.has(item.id)) continue;
      if (result.detached) {
        item.detached = true;
        item.tracking = false;
        targets.delete(item.id);
        dirty = true;
      } else if (result.log && item.tracking) {
        if (result.log.length || JSON.stringify(result.latest) !== JSON.stringify(item.data)) {
          item.log = [...item.log, ...result.log].slice(-6);
          item.data = result.latest;
          dirty = true;
        }
      }
    }
    if (dirty) changed();
  }

  async function poll() {
    if (polling || closed) return;
    polling = true;
    try {
      for (const tab of new Set(targets.values())) {
        if (closed) break;
        const items = drafts.flatMap(g => g.items).filter(r => r.tracking && targets.get(r.id) === tab);
        if (!items.length) continue;
        if (!browser.visibleBounds(tab)) { detach(tab); continue; }
        try {
          updateItems(items, await inspect(tab, "read", { ids: items.map(r => r.id) }));
        } catch { detach(tab); }
      }
    } finally { polling = false; }
  }

  function dismiss() {
    active = null;
    if (overlay && !overlay.webContents.isDestroyed()) {
      overlay.setVisible(false);
      overlay.webContents.send("cleo:picker:reset");
    }
  }

  function reconcile() {
    if (closed) return;
    for (const tab of listeners.keys()) {
      if (tab.wc.isDestroyed() || browser.contexts.get(tab.context.threadId)?.tabs.get(tab.id) !== tab) {
        detach(tab);
        continue;
      }
      const bounds = browser.visibleBounds(tab);
      if (!bounds) {
        if (active?.tab === tab || drafts.some(g => g.items.some(r => r.tracking && targets.get(r.id) === tab))) detach(tab);
        continue;
      }
      if (active?.tab === tab && overlay) {
        const old = overlay.getBounds();
        if (old.x !== bounds.x || old.y !== bounds.y || old.width !== bounds.width || old.height !== bounds.height) {
          overlay.setBounds(bounds);
          overlay.webContents.send("cleo:picker:reset");
        }
      }
    }
  }

  async function hit(event, box, finish) {
    const current = active;
    if (!current || !overlay || event.sender !== overlay.webContents || !box || current.committing) return [];
    const { tab, targetId } = current;
    if (!browser.visibleBounds(tab) || tab.wc.getURL() !== current.url) { detach(tab); return []; }
    const { x, y, w, h } = box;
    if (![x, y, w, h].every(Number.isFinite) || w < 0 || h < 0) return [];
    if (box.release) {
      const dest = current.composer;
      const bounds = browser.visibleBounds(tab);
      const scale = window.webContents.getZoomFactor() || 1;
      const rx = (bounds.x + box.release.x) / scale, ry = (bounds.y + box.release.y) / scale;
      if (!dest || !(rx >= dest.x && ry >= dest.y && rx <= dest.x + dest.width && ry <= dest.y + dest.height)) return [];
    }
    const limit = MAX_ELEMENTS - drafts.reduce((n, g) => n + (g.targetId === targetId ? g.items.length : 0), 0);
    if (limit < 1) { dismiss(); changed(); return []; }
    const key = randomUUID();
    const opts = { key, group: Boolean(box.group), x, y, w, h, zoom: tab.wc.getZoomFactor(), limit };
    if (finish) current.committing = true;
    try {
      const results = await inspect(tab, finish ? "capture" : "preview", opts);
      if (current !== active || !browser.visibleBounds(tab) || tab.wc.getURL() !== current.url) {
        if (finish) forget(tab, results.map(r => r.id));
        return [];
      }
      if (finish && results.length) {
        const items = results.map(({ id, data }) => {
          targets.set(id, tab);
          return { id, data, initial: data, detached: false, tracking: false, log: [] };
        });
        drafts = [...drafts, { key, targetId, group: opts.group, source: originLabel(current.url), items }];
        lastTargetId = targetId;
        selectionId++;
        dismiss();
        changed();
      }
      return results.map(r => r.rect);
    } catch {
      if (active === current) { dismiss(); changed(); }
      return [];
    } finally {
      current.committing = false;
    }
  }

  async function pick({ threadId, tabId, targetId, composer }) {
    if (active) {
      const same = SAME_SOURCE(active, { threadId, tabId }) && targetId === active.targetId;
      dismiss(); changed();
      if (same) return;
    }
    const tab = browser.contexts.get(threadId)?.tabs.get(tabId);
    const bounds = tab && browser.visibleBounds(tab);
    if (!bounds || !tab || tab.wc.isDestroyed() || tab.error || !originLabel(tab.wc.getURL())) {
      throw Error(text("请先打开可见网页。", "Open a visible web page first."));
    }
    if (drafts.filter(g => g.targetId === targetId).flatMap(g => g.items).length >= MAX_ELEMENTS) {
      throw Error(text("每条消息最多引用 20 个元素。", "Limit of 20 elements per message."));
    }
    observe(tab);
    const current = { threadId, tabId, targetId, tab, url: tab.wc.getURL(), composer };
    active = current;
    if (!overlay || overlay.webContents.isDestroyed()) {
      overlay = new electron.WebContentsView({ webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false, partition: "cleo-element-picker",
        preload: join(here, "element-layer.cjs"),
      } });
      overlay.setBackgroundColor("#00000000");
      const wc = overlay.webContents;
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      wc.on("will-navigate", event => event.preventDefault());
      wc.ipc.handle("cleo:picker:hit", hit);
      wc.ipc.on("cleo:picker:cancel", () => { if (active) { dismiss(); changed(); } });
      try { await wc.loadFile(join(here, "element-layer.html")); }
      catch (error) { dismiss(); changed(); throw error; }
    }
    if (active !== current || closed) return;
    const latest = browser.visibleBounds(tab);
    if (!latest || tab.wc.getURL() !== current.url) { detach(tab); return; }
    window.contentView.addChildView(overlay);
    overlay.setBounds(latest);
    overlay.setVisible(true);
    overlay.webContents.send("cleo:picker:reset", getLanguage());
    overlay.webContents.focus();
    changed();
  }

  function remove(targetId, keys, id) {
    for (const group of drafts) {
      if (group.targetId !== targetId || !keys.includes(group.key)) continue;
      const removed = group.items.filter(item => !id || item.id === id);
      for (const item of removed) {
        const tab = targets.get(item.id);
        if (tab) forget(tab, [item.id]);
        targets.delete(item.id);
      }
      group.items = group.items.filter(item => !removed.includes(item));
    }
    drafts = drafts.filter(group => group.items.length);
    changed();
  }

  async function handle(params) {
    const { action, targetId, key, id } = params;
    if (closed || typeof targetId !== "string" || !targetId) return;
    if (action === "pick") return pick(params);
    if (action === "cancel") {
      if (active?.targetId === targetId && SAME_SOURCE(active, params)) { dismiss(); changed(); }
      return;
    }
    if (action === "remove") return remove(targetId, [key], id);
    if (action === "clear") return remove(targetId, Array.isArray(params.keys) ? params.keys : []);
    const group = drafts.find(g => g.key === key && g.targetId === targetId);
    const item = group?.items.find(r => r.id === id);
    const tab = item && targets.get(id);
    if (!item || !tab || !["locate", "track"].includes(action)) return;
    if (!browser.visibleBounds(tab)) throw Error(text("请先切回源网页。", "Show the source page first."));
    try {
      const enabled = action === "track" && Boolean(params.enabled);
      const results = await inspect(tab, action === "track" ? "watch" : "locate", { ids: [id], enabled });
      if (closed || targets.get(id) !== tab) return;
      if (!browser.visibleBounds(tab)) { detach(tab); return; }
      if (enabled) item.tracking = true;
      updateItems([item], results);
      if (!enabled && action === "track") item.tracking = false;
      changed();
    } catch { detach(tab); }
  }

  const events = ["tabs", "state", "foreground", "geometry"];
  events.forEach(name => browser.on(name, reconcile));
  function forgetThread(id) {
    if (active?.targetId === id) dismiss();
    remove(id, drafts.map(g => g.key));
  }
  function dispose() {
    if (closed) return;
    closed = true;
    if (pollTimer) clearInterval(pollTimer);
    events.forEach(name => browser.off(name, reconcile));
    for (const unsubscribe of listeners.values()) unsubscribe();
    listeners.clear();
    for (const tab of new Set(targets.values())) {
      forget(tab, [...targets].filter(([, source]) => source === tab).map(([id]) => id));
    }
    targets.clear();
    drafts = [];
    active = null;
    if (overlay && !overlay.webContents.isDestroyed()) {
      if (!window.isDestroyed()) window.contentView.removeChildView(overlay);
      overlay.webContents.close();
    }
    overlay = null;
  }
  return { handle, state, dispose, forgetThread };
}
