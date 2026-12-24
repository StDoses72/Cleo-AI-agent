// node_modules/.bin/electron tests/element-picker.smoke.mjs
// Real browser views and mouse events. Use an isolated local page, no credentials or account.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import electron from "electron";
import { CleoBrowser } from "../electron/computer/browser.mjs";
import { createElementPicker } from "../electron/computer/element-picker.mjs";

const { app, BrowserWindow } = electron;
const scratch = mkdtempSync(join(tmpdir(), "cleo-picker-"));
app.setPath("userData", scratch);
app.once("quit", () => { try { rmSync(scratch, { recursive: true, force: true }); } catch {} });
const page = `<!doctype html>
  <style>body{margin:0} h1,button,p,form{display:block;height:44px;width:290px;margin:0} h1{font-size:18px}input{height:36px}</style>
  <h1>Example</h1><button aria-pressed="false" onclick="this.innerText='Saved'"><i aria-hidden="true">hidden icon</i>Save<span style="opacity:0">opaque</span></button>
  <p>name@example.com</p><form><input type="password" value="sensitive"></form>
  <p>Token: 1234567890</p><p contenteditable>hidden draft</p><p>Keep this page</p>`;
const server = createServer((_req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(page);
});

async function until(condition, label) {
  for (let i = 0; i < 100; i++) {
    if (await condition()) return;
    await delay(50);
  }
  throw Error("Timed out: " + label);
}

async function verify() {
  let phase = "startup";
  setTimeout(() => { console.error("Picker smoke timed out during " + phase); app.exit(1); }, 16000).unref();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const win = new BrowserWindow({ show: false, x: -3600, y: 30, width: 1150, height: 630, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false,
  } });
  await win.loadURL("about:blank");
  win.showInactive();
  const browser = new CleoBrowser({ electron, partition: "picker-smoke", downloadsDir: scratch });
  browser.attachWindow(win);
  const thread = browser.forThread("owner");
  const first = thread.createTab({ url: origin + "/?password=mustNotLeak" });
  const second = thread.createTab({ url: origin + "/second" });
  await Promise.all([first.initialLoad, second.initialLoad]);
  const bounds = [first, second].map((tab, i) => ({ threadId: "owner", tabId: tab.id,
    rect: { x: 350 + i * 380, y: 40, width: 380, height: 510 } }));
  browser.setViewports("owner", bounds);
  const picker = createElementPicker({ electron, browser, window: win, onChange() {} });
  const source = { threadId: "owner", tabId: first.id, targetId: "recipient" };
  const act = (action, extra = {}) => picker.handle({ ...source, action, ...extra });
  const groups = () => picker.state().drafts;
  const navigate = text => first.wc.executeJavaScript(text);
  const start = async (other = {}) => {
    await act("pick", other);
    const view = win.contentView.children.at(-1);
    assert(view.webContents.getURL().endsWith("element-layer.html"));
    assert.deepEqual(view.getBounds(), bounds[other.tabId === second.id ? 1 : 0].rect);
    assert.equal(view.webContents.getLastWebPreferences().sandbox, true);
    await delay(80);
    return view.webContents;
  };
  const click = async (wc, x, y, x2 = x, y2 = y) => {
    const send = (type, x, y) => wc.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
    send("mouseMove", x, y);
    send("mouseDown", x, y);
    send("mouseMove", x2, y2);
    await delay(90);
    send("mouseUp", x2, y2);
    await delay(120);
  };
  try {
    assert.equal(await navigate("typeof window.require"), "undefined");
    assert.equal(await navigate("typeof window.__cleoPickedNodes"), "undefined");
    phase = "pick";
    await click(await start(), 130, 66);
    assert.equal(groups().length, 1);
    assert.equal(groups()[0].source, origin);
    assert.equal(groups()[0].targetId, "recipient");
    const key = groups()[0].key, id = groups()[0].items[0].id;
    const button = () => groups()[0].items[0];
    assert.equal(button().data.text, "Save");
    assert.equal(await navigate("document.querySelector('button').innerText.includes('Save')"), true, "picker must suppress clicks");
    assert.equal(button().tracking, false);
    await navigate("document.querySelector('button').click()");
    assert.equal(button().data.text, "Save");
    assert.equal(button().log.length, 0);
    await act("track", { targetId: "wrong", key, id, enabled: true });
    assert.equal(button().tracking, false);
    await act("track", { key, id, enabled: true });
    assert.equal(button().tracking, true);
    assert.equal(button().data.text, "Saved");
    await navigate("document.querySelector('button').innerText='Save'");
    await until(() => button().log.length === 1, "change");
    assert.equal(button().data.state["aria-pressed"], "false");
    await act("locate", { key, id });
    await act("track", { key, id, enabled: false });
    await navigate("document.querySelector('button').innerText='Offline'");
    await delay(490);
    assert.equal(button().tracking, false);
    assert.equal(button().data.text, "Save");
    await act("track", { key, id, enabled: true });
    await navigate("new Promise(r=>{let i=0;const interval=setInterval(()=>{document.querySelector('button').innerText='Draft '+(++i);if(i===10){clearInterval(interval);r()}},15)})");
    await until(() => button().data.text === "Draft 10", "coalesced changes");
    assert.equal(button().log.length, 6);
    await navigate("document.querySelector('button').outerHTML='<button>New</button>'");
    await until(() => button().detached, "replacement");
    assert.equal(button().tracking, false);

    phase = "blocked";
    const blocked = await start();
    await click(blocked, 46, 150); // password
    await click(blocked, 46, 241); // contenteditable
    assert.equal(groups().length, 1);
    blocked.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    await until(() => !picker.state().active, "Escape");

    phase = "box";
    await click(await start({ tabId: second.id }), 306, 324, 1, 1);
    assert.equal(groups().length, 2);
    const group = groups()[1];
    assert.equal(group.group, true);
    assert.deepEqual(group.items.map(r => r.data.text), ["Example", "Save", "[email]", "[redacted]", "Keep this page"]);
    assert(!/mustNotLeak|sensitive|hidden draft|1234567890|name@example/.test(JSON.stringify(picker.state())));
    phase = "remove";
    await act("remove", { key: group.key, id: group.items[1].id });
    assert.equal(group.items.length, 4);
    await act("track", { key: group.key, id: group.items[0].id, enabled: true });
    assert(group.items[0].tracking);
    phase = "navigate";
    await second.wc.executeJavaScript("history.pushState({},'', '/next')");
    await until(() => group.items.every(r => r.detached && !r.tracking), "route changed");
    phase = "clear";
    await act("clear", { keys: [key] });
    assert.equal(groups().length, 1, "a delayed send must not clear newer references");
    phase = "drag";
    await click(await start({ composer: { x: 40, y: 300, width: 240, height: 160 } }), 100, 66, -120, 310);
    assert.equal(groups().length, 2);
    assert.equal(groups()[1].items[0].data.text, "New");
    await act("clear", { keys: groups().map(g => g.key) });
    assert.equal(groups().length, 0);
    phase = "limit";
    await navigate("document.body.innerHTML='<div style=height:18px>Example</div>'.repeat(24)");
    await click(await start(), 2, 1, 365, 460);
    assert.equal(groups()[0].items.length, 20);
    await assert.rejects(act("pick"), /20/);
    await act("track", { key: groups()[0].key, id: groups()[0].items[0].id, enabled: true });
    picker.forgetThread("recipient");
    assert.equal(groups().length, 0);
    await start();
    phase = "hide";
    browser.setViewports("owner", [bounds[1]]);
    await until(() => !picker.state().active, "hidden tab");
    await assert.rejects(act("pick"), /visible|可见/);
    console.log("PASS: grouped DOM selection, privacy, input interception, identity, tracking, detach, send and drag");
  } finally {
    phase = "dispose";
    picker.dispose();
    phase = "shutdown";
    await browser.shutdown();
    win.destroy();
    server.close();
  }
}
app.whenReady().then(verify).then(() => app.quit(), error => { console.error(error); app.exit(1); });
