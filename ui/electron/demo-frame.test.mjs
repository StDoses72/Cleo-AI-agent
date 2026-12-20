import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { DEMO_CSP, DEMO_MAX_BYTES, demoResponse, guardDemoFrames } from "./demo-frame.mjs";

const url = (html, host = "0123456789abcdef") => `cleo-demo://${host}/?d=${Buffer.from(html).toString("base64url")}`;

test("a demo is served whole under its own policy, with the load reporter before it", async () => {
  const response = demoResponse({ url: url("<p>演示</p>") });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-security-policy"), DEMO_CSP);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  const body = await response.text();
  assert.match(body, /^<script>[^]*cleo-demo:ready[^]*<\/script><p>演示<\/p>$/);
  // No network, no files, no frames, no forms; only its own inline code and data: images.
  assert.equal(DEMO_CSP, "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; "
    + "form-action 'none'; base-uri 'none'; sandbox allow-scripts");
});

test("a leading doctype stays first, so the demo keeps standards mode", async () => {
  for (const doctype of ["<!doctype html>", "\n  <!DOCTYPE html>", "<!DOCTYPE html PUBLIC \"-//W3C//DTD HTML 4.01//EN\">"]) {
    const body = await demoResponse({ url: url(`${doctype}<html><body>x</body></html>`) }).text();
    assert.ok(body.startsWith(`${doctype}<script>`), doctype);
    assert.ok(body.endsWith("</script><html><body>x</body></html>"), doctype);
  }
});

/** Runs the served document's scripts in order in one realm, as a browser runs classic scripts:
 * they share one global lexical scope. `parent`, `ResizeObserver` and the rest are configurable
 * globals a demo's `let` may shadow; `window` and `document` are not, as in a browser. */
async function runDemo(html) {
  const body = await demoResponse({ url: url(html) }).text();
  const messages = [];
  const observed = [];
  const listeners = [];
  class EventTarget { addEventListener(type, listener, capture) { listeners.push({ target: this, type, listener, capture }); } }
  const realm = vm.createContext({
    EventTarget,
    parent: { postMessage: (message, origin) => messages.push({ ...message, origin }) },
    ResizeObserver: class { constructor(callback) { this.callback = callback; } observe(target) { observed.push(target); } },
  });
  const global = vm.runInContext("globalThis", realm);
  Object.setPrototypeOf(global, EventTarget.prototype);
  for (const name of ["top", "self", "frames"]) global[name] = global;
  global.postMessage = () => {};
  const documentElement = { scrollHeight: 321.4 };
  for (const [name, value] of [["window", global], ["document", { documentElement }]]) {
    Object.defineProperty(global, name, { value, configurable: false, writable: false, enumerable: true });
  }
  const scripts = [...body.matchAll(/<script>([^]*?)<\/script>/g)].map(match => match[1]);
  for (const script of scripts) {
    try { vm.runInContext(script, realm); } catch { /* A demo's own error does not stop the page. */ }
  }
  for (const type of ["DOMContentLoaded", "load"]) {
    for (const entry of listeners.filter(entry => entry.type === type && entry.target === global)) entry.listener();
  }
  return { messages, observed, documentElement };
}

test("the reporter says the demo ran and reports its height", async () => {
  const { messages, observed, documentElement } = await runDemo("<!doctype html><p>x</p><script>var ran = 1</script>");
  assert.deepEqual(messages, [
    { type: "cleo-demo:ready", origin: "*" }, { type: "cleo-demo:height", height: 322, origin: "*" },
    { type: "cleo-demo:height", height: 322, origin: "*" },
  ]);
  assert.deepEqual(observed, [documentElement]);
});

test("a demo's own top-level names cannot stop the reporter (#286)", async () => {
  for (const script of [
    "let parent = null;", "const top = null;", "let self = 1, frames = 2;", "let postMessage = null;",
    "let ResizeObserver = null;", "var parent = null; var ResizeObserver = null;", "let Math = null, EventTarget = null, Function = null;",
    "function addEventListener() {}", "window.addEventListener = () => {}; EventTarget.prototype.addEventListener = () => {};",
    "let parent = null; throw new Error('the demo fails');",
  ]) {
    const { messages, observed } = await runDemo(`<!doctype html><p>x</p><script>${script}</script>`);
    assert.deepEqual(messages.map(message => message.type).slice(0, 2), ["cleo-demo:ready", "cleo-demo:height"], script);
    assert.equal(messages[1].height, 322, script);
    assert.equal(observed.length, 1, script);
  }
});

test("empty, oversized, malformed and foreign requests get no document", () => {
  for (const request of [
    url(""), url("x".repeat(DEMO_MAX_BYTES + 1)), "cleo-demo://0123456789abcdef/?d=not+base64",
    url("<p>x</p>", "frame"), url("<p>x</p>").replace("/?d=", "/other?d="), "cleo-demo://0123456789abcdef/",
  ]) {
    const response = demoResponse({ url: request });
    assert.equal(response.status, 404, request.slice(0, 60));
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  }
  assert.equal(demoResponse({ url: url("x".repeat(DEMO_MAX_BYTES)) }).status, 200, "The limit itself is allowed");
});

test("a demo frame cannot navigate away from its own scheme", () => {
  let handler;
  guardDemoFrames({ on: (name, listener) => { assert.equal(name, "will-frame-navigate"); handler = listener; } });
  const navigate = (from, to, isMainFrame = false) => {
    let prevented = false;
    handler({ isMainFrame, frame: { url: from }, url: to, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  const demo = url("<p>x</p>");
  for (const target of ["cleo-file://root/a.html", "file:///etc/hosts", "https://example.com/", "cleo-demo://frame/x", "about:blank"]) {
    assert.equal(navigate(demo, target), true, target);
  }
  assert.equal(navigate(demo, url("<p>y</p>", "fedcba9876543210")), false, "Another demo may replace it");
  assert.equal(navigate("", demo), false, "A new frame loads its demo");
  assert.equal(navigate("cleo-file://root/a.pdf", "cleo-file://root/b.pdf"), false, "Other frames are not affected");
  assert.equal(navigate(demo, "https://example.com/", true), false, "The main window has its own guard");
});

test("what may come before a doctype stays before it, so the demo keeps standards mode", async () => {
  for (const prelude of ["<!-- demo -->", "\uFEFF \n<!-- a --> <!-- b -->\n", "<!---->", "<!-->", "<!--->", "<!-- x --!>",
    "<!-- a -- b -> c -->", "<?xml version=\"1.0\"?>", "<!bogus>", "<!-- a --><?x?><!b>\t"]) {
    const doctype = "<!doctype html>";
    const body = await demoResponse({ url: url(`${prelude}${doctype}<p>Demo</p>`) }).text();
    // Decoding the response drops a byte-order mark.
    assert.ok(body.startsWith(`${prelude.replace(/^\uFEFF/, "")}${doctype}<script>`), JSON.stringify(prelude));
    assert.ok(body.endsWith("</script><p>Demo</p>"), JSON.stringify(prelude));
  }
  // Without a doctype, or with one that is no longer first, the demo is in quirks mode anyway:
  // the reporter goes at the very start.
  for (const html of ["<!-- unclosed <!doctype html>", "<p>x</p><!doctype html>", "<!-- a --><p>x</p>"]) {
    assert.ok((await demoResponse({ url: url(html) }).text()).startsWith("<script>"), html);
  }
  // Many comments and no doctype are stepped over once each, not tried every way.
  const many = "<!--a-->".repeat(30_000);
  const started = performance.now();
  assert.ok((await demoResponse({ url: url(`${many}<p>x</p>`) }).text()).startsWith("<script>"));
  assert.ok(performance.now() - started < 500);
});
