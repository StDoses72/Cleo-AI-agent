// Run from ui with node_modules/.bin/electron tests/browser-views.smoke.mjs
// Uses a temporary Electron profile, offscreen windows and three offline pages.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import electron from "electron";
import { ComputerUse } from "../electron/computer/index.mjs";

const { app, BrowserWindow } = electron;
const scratch = mkdtempSync(join(tmpdir(), "cleo-views-"));
app.setPath("userData", scratch);
app.once("quit", () => { try { rmSync(scratch, { recursive: true, force: true }); } catch {} });

async function verify() {
  const win = new BrowserWindow({ show: false, x: -12000, y: -12000, width: 1100, height: 780, frame: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  win.setIgnoreMouseEvents(true);
  await win.loadURL("about:blank");
  win.showInactive();
  const ui = new ComputerUse({ electron, app, backend: { request: async () => ({}) } });
  ui.installedBrowsers = () => [];
  ui.controls.update = () => {};
  ui.attachWindow(win);
  const browser = ui.browser;
  const layout = (...views) => ui.handle(win, "viewport", { threadId: "a", views });
  const left = { x: 5, y: 41, width: 426, height: 603 };
  const right = { x: 465, y: 41, width: 598, height: 525 };
  const panel = (tab, rect) => ({ threadId: tab.context.threadId, tabId: tab.id, rect });
  const open = async thread => {
    const state = await ui.handle(win, "browser", { threadId: thread.threadId, action: "newTab" });
    const tab = thread.requireTab(state.createdTabId);
    await tab.initialLoad;
    await tab.wc.loadURL("data:text/html," + encodeURIComponent(
      '<body style="height:1800px"><button onclick="this.textContent=123">A</button></body>'));
    return tab;
  };
  try {
    await layout();
    const a = browser.forThread("a"), draft = browser.forThread("!manual-test");
    const first = await open(a), second = await open(a), third = await open(draft);
    assert.notEqual(first.wc.session, third.wc.session);
    assert.equal(first.wc.session, second.wc.session);
    assert.equal(third.wc.session.isPersistent(), false);
    await layout(panel(first, left), panel(second, right));
    await delay(150);
    for (const [tab, rect] of [[first, left], [second, right]]) {
      assert.deepEqual(tab.view.getBounds(), rect);
      assert.ok(tab.view.getVisible());
      assert.equal(await tab.wc.executeJavaScript("window.innerWidth"), rect.width);
    }
    const { contexts } = (await ui.handle(win, "state")).browser;
    assert.equal(contexts.a.tabs.length, 2);
    assert.equal(contexts[draft.threadId].tabs.length, 1);
    assert.ok(!browser.state().contexts, "the tool-facing state excludes the strip");
    await first.wc.executeJavaScript("window.scrollTo(0, 300)");
    const shot = await a.capture(second.id);
    assert.deepEqual([shot.width, shot.height], [right.width, right.height]);
    await a.click(second.id, 16, 16);
    assert.equal(await second.wc.executeJavaScript("document.querySelector('button').textContent"), "123");
    await layout(panel(third, left), panel(second, right));
    assert.equal(browser.visibleBounds(first), null);
    browser.setAgentOverlay(true, ["a", draft.threadId]);
    assert.equal(browser.overlays.size, 2);
    assert.equal(browser.overlayOwner(browser.overlays.get(third).webContents), draft.threadId);
    assert.deepEqual(browser.overlays.get(third).getBounds(), left);
    assert.deepEqual(browser.overlays.get(second).getBounds(), right);
    browser.setAgentOverlay(false);
    await layout(panel(first, left), panel(third, right));
    assert.equal(await first.wc.executeJavaScript("window.scrollY"), 300);
    assert.deepEqual(third.view.getBounds(), right);
    const hidden = once(win, "hide");
    win.hide();
    await hidden;
    assert.equal(browser.visibleBounds(third), null);
    const shown = once(win, "show");
    win.showInactive();
    await shown;
    assert.deepEqual(browser.visibleBounds(third), right);
    const background = await a.capture(second.id);
    assert.deepEqual([background.width, background.height], [right.width, right.height]);
    await ui.handle(win, "browser", { action: "close", threadId: draft.threadId, tabId: third.id });
    assert.equal(browser.hasContext(draft.threadId), false);
    console.log("PASS: split pages, isolated sessions, input, overlays, swap, keeper and draft cleanup");
  } finally {
    await ui.close();
    win.destroy();
  }
}

setTimeout(() => { console.error("Browser views smoke timed out"); app.exit(1); }, 25000).unref();
app.whenReady().then(verify).then(() => app.quit(), error => { console.error(error); app.exit(1); });
