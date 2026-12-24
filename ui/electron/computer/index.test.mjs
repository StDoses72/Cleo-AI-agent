import assert from "node:assert/strict";
import test from "node:test";
import { ComputerUse } from "./index.mjs";
import { FILE_SCHEME } from "./schemes.mjs";

test("only the trusted UI receives the full browser tab strip", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const owner = { tabs: new Map([["t1", {}]]) };
  const sleeping = { tabs: new Map(), hibernated: { tabs: [{ id: "t2" }] } };
  const pushed = [];
  const window = url => ({ isDestroyed: () => false, webContents: {
    getURL: () => url, send: (channel, state) => pushed.push([url, channel, state]),
  } });
  const appUrl = new URL("../../dist/index.html", import.meta.url).href;
  const brief = { browser: { threadId: "a", activeTabId: "t1" } };
  const ui = Object.assign(Object.create(ComputerUse.prototype), {
    windows: new Set([window(appUrl), window("https://example.org/"), window(appUrl + "#changed")]),
    broker: { state: () => brief },
    browser: {
      contexts: new Map([["a", owner], ["b", sleeping]]),
      contextState: context => ({ tabs: [...context.tabs.keys()], hibernated: context.hibernated }),
    },
    controls: { update() {}, status: () => ({}) },
    installedBrowsers: () => [], userBrowserPreferences: () => ({}), userBrowserSetup: {},
  });
  ui.push();
  t.mock.timers.tick(60);
  assert.equal(pushed.length, 1);
  const [url, channel, state] = pushed[0];
  assert.equal(url, appUrl);
  assert.equal(channel, "cleo:computer:state");
  assert.equal(state.browser.activeTabId, "t1");
  assert.deepEqual(state.browser.contexts.a.tabs, ["t1"]);
  assert.deepEqual(state.browser.contexts.b.hibernated, sleeping.hibernated);
  assert.ok(!Object.hasOwn(brief.browser, "contexts"), "broker's state is never augmented in place");
});

test("the UI reports a complete two-page layout with shared edges at fractional UI zoom", () => {
  const reports = [];
  const browser = { setViewports: (...args) => reports.push(args) };
  const window = { webContents: { getZoomFactor: () => 1.25 } };
  const report = views => ComputerUse.prototype.setViewport.call({ browser }, window, null, "chat", views);
  const left = { threadId: "a", tabId: "t1", rect: { x: 2, y: 30, width: 201, height: 400 } };
  const right = { threadId: "b", tabId: "t1", rect: { x: 203, y: 30, width: 210, height: 400 } };
  report([left, right]);
  assert.deepEqual(reports[0], ["chat", [
    { ...left, rect: { x: 3, y: 38, width: 251, height: 500 } },
    { ...right, rect: { x: 254, y: 38, width: 262, height: 500 } },
  ]]);
  assert.throws(() => report([left, right, left]));
  assert.throws(() => report([left, { ...right, rect: { ...right.rect, width: NaN } }]));
  assert.equal(reports.length, 1, "a malformed update cannot partially replace a split");
  report([]);
  assert.deepEqual(reports[1], ["chat", []]);
});

test("manual navigation, preview and selection address the explicit page owner, even with another chat focused", async () => {
  const events = [];
  const page = {
    activeId: "t2", touch() {}, requireTab: id => ({ id }), createTab: () => ({ id: "t3" }),
    history: (id, action) => events.push([id, action]),
    navigate: (id, url) => events.push([id, url]),
  };
  const ui = Object.assign(Object.create(ComputerUse.prototype), {
    browser: {
      foregroundId: "chat",
      forThread(id) { assert.equal(id, "owner"); return page; },
      overlayOwner: sender => sender === "visible" ? "owner" : null,
    },
    broker: { browserEngaged: id => id === "owner", takeover: (...args) => events.push(args) },
    controls: { isStatusWindow: () => false },
    files: { read: async () => ({ kind: "html", url: "cleo-file://preview" }) },
    picker: { handle: params => events.push([params.threadId, params.tabId, params.action]) },
    state: () => ({}),
  });
  for (const action of ["back", "forward", "reload", "stop"]) {
    await ui.handle(null, "browser", { threadId: "owner", tabId: "t1", action });
    assert.deepEqual(events.splice(0), [["browser", "chrome", "owner"], ["t1", action]]);
  }
  const created = await ui.handle(null, "browser", { threadId: "owner", action: "newTab", url: "https://example.org" });
  assert.equal(created.createdTabId, "t3");
  assert.deepEqual(events.splice(0), [["browser", "chrome", "owner"], ["t3", "https://example.org"]]);
  const preview = await ui.handle(null, "preview", { threadId: "owner" });
  assert.equal(preview.createdTabId, "t3");
  assert.deepEqual(events.splice(0), [["browser", "preview", "owner"], ["t3", "cleo-file://preview"]]);
  await ui.handle(null, "elements", { threadId: "owner", tabId: "t1", action: "pick" });
  assert.deepEqual(events.splice(0), [["browser", "chrome", "owner"], ["owner", "t1", "pick"]]);
  ui.overlay("stale", "takeover-browser");
  ui.overlay("visible", "takeover-browser");
  assert.deepEqual(events, [["browser", "overlay", "owner"]]);
});

test("a viewport report without a conversation hides the shown browser and leaves panel actions without a target", () => {
  const foregrounds = [];
  const viewports = [];
  const browser = {
    foregroundId: "thread-a",
    setForeground(threadId) { this.foregroundId = threadId; foregrounds.push(threadId); },
    setViewport(rect) { viewports.push(rect); },
  };
  const window = { webContents: { getZoomFactor: () => 1 } };
  const rect = { x: 10, y: 20, width: 300, height: 200 };
  ComputerUse.prototype.setViewport.call({ browser }, window, rect, "thread-b");
  assert.deepEqual(foregrounds, ["thread-b"], "a named conversation becomes the foreground");
  ComputerUse.prototype.setViewport.call({ browser }, window, rect, null);
  assert.deepEqual(foregrounds, ["thread-b", null], "no conversation selected clears the foreground");
  assert.deepEqual(viewports.at(-1), rect, "the viewport itself is still placed");
  assert.throws(() => ComputerUse.prototype.threadFor.call({ browser }, {}), /选择|select/i,
    "address bar and tab actions have no conversation to fall back to");
  assert.equal(ComputerUse.prototype.threadFor.call({ browser }, { threadId: "thread-c" }), "thread-c");
});

for (const handled of [false, true]) {
  test(`workspace previews register in the UI session when handled=${handled}`, async () => {
    const registrations = [];
    const protocol = name => ({
      async isProtocolHandled(scheme) { assert.equal(scheme, FILE_SCHEME); return handled; },
      handle(scheme, handler) { registrations.push(name); assert.equal(scheme, FILE_SCHEME); assert.equal(typeof handler, "function"); },
    });
    const previousBridge = process.env.CLEO_COMPUTER_BRIDGE;
    try {
      let reclaim = null;
      await ComputerUse.prototype.start.call({
        electron: { session: { defaultSession: { protocol: protocol("ui") } } },
        browser: { registerProtocol: (scheme, handler) => { registrations.push("browser"); assert.equal(scheme, FILE_SCHEME); assert.equal(typeof handler, "function"); },
          startIdleReclaim: options => { reclaim = options; } },
        broker: { threadBusy: () => false },
        files: { respond: () => {} },
        bridge: { start: async () => "test-bridge" },
        // A browser connected once keeps its host registration current; one never connected is left alone.
        userBrowserPreferences: () => ({ setup: handled }),
        userBrowserSetup: { prepare: async () => { registrations.push("user-browser"); return {}; } },
      });
      assert.equal(typeof reclaim?.busy, "function", "idle reclaim starts with the broker's busy check");
      assert.deepEqual(registrations, handled ? ["browser", "user-browser"] : ["browser", "ui"]);
    } finally {
      if (previousBridge === undefined) delete process.env.CLEO_COMPUTER_BRIDGE;
      else process.env.CLEO_COMPUTER_BRIDGE = previousBridge;
    }
  });
}
