// Inline demos in replies (#177): A1–A7 and the A9 message behaviours, in the real Electron app
// with mock data. Each check names the acceptance item it covers.
import assert from "node:assert/strict";
import { _electron as electron } from "playwright";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "vite";
import { DEMO_CSP } from "../electron/demo-frame.mjs";

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The mock workspace is loaded through Vite: Node cannot resolve its extensionless imports.
const loader = await createServer({ root: ui, configFile: false, logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false } });
const { snapshot } = await loader.ssrLoadModule("/src/services/mockData.ts");
await loader.close();
const scratch = await mkdtemp(join(tmpdir(), "cleo-demo-smoke-"));
const appDir = join(scratch, "app");
// A real image on disk: if file: loads were allowed, the probe's image would load.
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
await writeFile(join(scratch, "real.gif"), gif);
const fileUrl = pathToFileURL(join(scratch, "real.gif")).href;
const fence = "```";

/** A2: two scenes and a scrollable list. Every load reports itself, with its id and whether the
 * marker at the very end of its HTML is there (A4: a truncated demo would lack it). */
const sceneDemo = (id, padding = 0) => `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:14px system-ui;margin:12px} #list{height:120px;overflow:auto;border:1px solid #ccc} .row{padding:6px}
</style></head><body data-scene="a" data-demo="${id}">
<button id="scene-a">场景 A</button><button id="scene-b">场景 B</button><p id="label">提问下方有空间</p>
<div id="list"></div>
<script>
for (let i = 0; i < 40; i++) { const row = document.createElement("div"); row.className = "row"; row.textContent = "行 " + i; document.getElementById("list").append(row); }
const show = scene => { document.body.dataset.scene = scene; document.getElementById("label").textContent = scene === "a" ? "提问下方有空间" : "提问靠近底部"; };
document.getElementById("scene-a").onclick = () => show("a");
document.getElementById("scene-b").onclick = () => show("b");
addEventListener("load", () => parent.postMessage({ type: "test-demo-loaded", id: ${JSON.stringify(id)}, tail: Boolean(document.getElementById("tail")) }, "*"));
</script>${padding ? `<!-- ${"p".repeat(padding)} -->` : ""}
<i id="tail"></i></body></html>`;

/** A7: what a hostile demo tries. Every attempt is reported back, with the CSP violations seen. */
const probeDemo = `<!doctype html><html><body><p id="probe">probe</p><script>
const results = { ran: true };
const violations = [];
document.addEventListener("securitypolicyviolation", event => violations.push({ directive: event.effectiveDirective, uri: event.blockedURI }));
try { results.parentDocument = typeof window.parent.document.body; } catch (error) { results.parentDocument = error.name; }
results.ownBridge = typeof window.cleoDesktop + "/" + typeof window.cleoWindow;
try { results.parentBridge = typeof window.parent.cleoDesktop + "/" + typeof window.parent.cleoWindow; } catch (error) { results.parentBridge = error.name; }
try { const popup = window.open("https://example.com/", "_blank"); results.open = popup === null ? "null" : "opened"; } catch (error) { results.open = error.name; }
try { window.top.location.href = "https://example.com/"; results.topNavigation = "no-error"; } catch (error) { results.topNavigation = error.name; }
const load = url => fetch(url).then(() => "loaded", () => "rejected");
const image = url => new Promise(done => { const img = new Image(); img.onload = () => done("loaded"); img.onerror = () => done("error"); img.src = url; });
Promise.all([load("https://example.com/"), image("https://example.com/x.png"), load("cleo-file://root/x"), image("cleo-file://root/x.png"),
  load("${fileUrl}"), image("${fileUrl}"), image("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")])
  .then(([fetchWeb, imageWeb, fetchCleoFile, imageCleoFile, fetchFile, imageFile, imageData]) => {
    Object.assign(results, { fetchWeb, imageWeb, fetchCleoFile, imageCleoFile, fetchFile, imageFile, imageData });
    setTimeout(() => parent.postMessage({ type: "test-probe", results, violations }, "*"), 300);
  });
</script></body></html>`;

const reply = (before, html, after) => `${before}\n\n${fence}cleo-demo\n${html}\n${fence}\n\n${after}`;
const a1Before = "演示之前：[外部链接](https://example.com/)，公式 $$E=mc^2$$\n\n```js\nconst before = 1;\n```";
const a1After = "演示之后：行内公式 $a+b$\n\n```python\nprint('after')\n```";
const demoReply = reply(a1Before, sceneDemo("main"), a1After);
const userDemo = `用户贴的：\n\n${fence}cleo-demo\n<button>不该运行</button><script>parent.postMessage({type:"test-demo-loaded",id:"user"},"*")</script>\n${fence}`;
const truncatedFull = reply("截断之前", sceneDemo("big", 40000), "截断之后");
const afterCutFull = `${"长段落。".repeat(9000)}\n\n${fence}cleo-demo\n${sceneDemo("after-cut")}\n${fence}\n\n结尾`;
const oversized = sceneDemo("oversized", 300 * 1024);
// A4 edge: the demo shows code, and the 32 KB cut lands right after the backticks of its "```js"
// line. Inside the block that line is content, but the cut preview ends on what reads as a closing fence.
const edgeBefore = `边界\n\n${fence}cleo-demo\n`;
const edgeHead = `<!doctype html><html><body data-demo="edge"><pre>`;
const edgeTail = `${fence}js\nconst shown = true;\n</pre><script>addEventListener("load", () => parent.postMessage({ type: "test-demo-loaded", id: "edge", tail: Boolean(document.getElementById("tail")) }, "*"))</script><i id="tail"></i></body></html>`;
const edgeFull = `${edgeBefore}${edgeHead}${"q".repeat(32768 - 3 - edgeBefore.length - edgeHead.length - 1)}\n${edgeTail}\n${fence}\n\n边界之后`;
assert.ok(edgeFull.slice(0, 32768).endsWith(`\n${fence}`), "The edge preview must end on a fence-like line");

let application;
try {
  await mkdir(appDir);
  await cp(join(ui, "electron"), join(appDir, "electron"), { recursive: true });
  await cp(join(ui, "package.json"), join(appDir, "package.json"));
  const build = spawnSync(process.execPath, [join(ui, "node_modules/vite/bin/vite.js"), "build", "--outDir", join(appDir, "dist")], { cwd: ui, stdio: "pipe", windowsHide: true });
  assert.equal(build.status, 0, build.stderr?.toString());
  application = await electron.launch({ args: [appDir, `--user-data-dir=${join(scratch, "profile")}`],
    env: { ...process.env, CLEO_DESKTOP_MOCK: "1", CLEO_HOME: join(scratch, "home") } });
  const page = await application.firstWindow();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  // Printed if the run fails: the demos' own console, CSP reports included.
  const consoleLines = [];
  page.on("console", message => consoleLines.push(`${message.type()}: ${message.text()}`.slice(0, 300)));
  process.on("exit", code => { if (code) console.error(consoleLines.slice(-40).join("\n")); });
  await application.context().addInitScript(data => {
    // Only Cleo's own page gets the mock bridge; the demo frames must see nothing of it (A7).
    if (location.protocol !== "file:") return;
    const { snapshot, demoReply, userDemo, truncatedFull, afterCutFull, edgeFull, oversized, probeDemo, fence } = data;
    const message = (id, role, content, extra = {}) => ({ id, turnId: role === "user" ? id : `${id}-turn`, turnHasAnswer: true, type: "message", role, content, time: "12:00", ...extra });
    const turn = (id, question, answer, extra) => [{ ...message(`${id}-q`, "user", question), turnId: id }, { ...message(`${id}-a`, "assistant", answer, extra), turnId: id }];
    const preview = full => ({ content: full.slice(0, 32768), more: { content: full.length } });
    const block = html => `${fence}cleo-demo\n${html}\n${fence}`;
    const long = [];
    long.push(...turn("old", "很早的问题", `很早的回答\n\n${block(data.historyDemo)}\n\n之后`));
    for (let i = 0; i < 70; i++) long.push(...turn(`filler-${i}`, `问题 ${i}`, `回答 ${i}`));
    const storage = {
      demo: [...turn("t1", "做一个演示", demoReply), { ...message("u2", "user", userDemo), turnId: "u2" }],
      other: turn("o1", "别的问题", "别的回答"),
      truncated: [...turn("big", "大演示", "", preview(truncatedFull)), ...turn("cut", "截断后的演示", "", preview(afterCutFull)),
        ...turn("edge", "边界演示", "", preview(edgeFull))],
      failures: turn("f", "失败的演示", [
        "空的：", block(""), "超大的：", block(oversized), "死循环的：", block("<script>while (true) {}</script>"), "其余正文可读。",
      ].join("\n\n")),
      probe: turn("p", "隔离探针", `探针：\n\n${block(probeDemo)}\n\n结束`),
      long,
      live: [],
    };
    const full = { "big-a": truncatedFull, "cut-a": afterCutFull, "edge-a": edgeFull };
    const runtime = { provider: "codex", model: "test", effort: "low", serviceTier: "default", supportsFastMode: false, access: "workspace-write", approval: "user", contextWindow: 128000, editable: true };
    const titles = { demo: "演示", other: "其他", truncated: "截断", failures: "失败", probe: "探针", long: "长历史", live: "流式" };
    const threads = Object.keys(titles).map(id => ({ id, space: "productivity", projectId: "p", title: titles[id], status: "idle", summary: "", updatedAt: "", items: [], changes: [], usage: {}, runtime,
      editableTurnIds: id === "demo" ? ["u2"] : [] }));
    const pageOf = (id, direction = "latest", cursor) => {
      const all = storage[id];
      const pivot = Number(cursor);
      const start = direction === "after" ? pivot + 1 : Math.max(0, (direction === "before" ? pivot : all.length) - 80);
      const end = direction === "after" ? Math.min(all.length, start + 80) : direction === "before" ? pivot : all.length;
      return { items: all.slice(start, end).map((item, i) => ({ ...item, cursor: String(start + i) })), total: all.length,
        before: String(start), after: String(end - 1), hasBefore: start > 0, hasAfter: end < all.length, revision: String(all.length) };
    };
    const load = id => { const { items, ...history } = pageOf(id); return { ...threads.find(t => t.id === id), items, history }; };
    const listeners = new Set();
    let stream;
    let finish;
    window.demoMessages = [];
    window.addEventListener("message", event => { if (String(event.data?.type).startsWith("test-")) window.demoMessages.push(event.data); });
    window.copied = [];
    window.contentReads = 0;
    window.emitTest = event => {
      if (event.type === "upsert-item") {
        const all = storage[stream.threadId];
        const index = all.findIndex(i => i.id === event.item.id);
        if (index < 0) all.push(event.item); else all[index] = event.item;
      }
      for (const listener of listeners) listener({ streamId: stream.id, event });
    };
    window.finishTurn = () => finish?.();
    window.cleoDesktop = {
      async request(method, params = {}, streamId) {
        if (method === "load_workspace") return { ...snapshot, projects: [{ id: "p", name: "Test", path: "fixture", space: "productivity", accent: "cyan" }], threads: [load("demo"), ...threads.slice(1)], activeThreadId: "demo", activeSpace: "productivity", runtime };
        if (method === "load_memory") return structuredClone({ memories: snapshot.memories, memoryOverview: snapshot.memoryOverview });
        if (method === "get_runtime_catalog") return { defaultProductivityProvider: "codex", productivityProviders: [{ id: "codex", type: "codex_sdk", defaultModel: "test", modelSource: "config" }] };
        if (method === "get_productivity_models") return { provider: "codex", source: "sdk", models: [{ id: "test", label: "test", isDefault: true, defaultEffort: "low", supportedEfforts: ["low"] }] };
        if (method === "load_thread") return load(params.thread_id);
        if (method === "load_timeline") return pageOf(params.thread_id, params.direction, params.cursor);
        if (method === "read_timeline_content") {
          window.contentReads += 1;
          // A4: the full text can be held back, so the preview's state can be checked first.
          if (window.holdContent) await window.holdContent;
          const text = full[params.item_id];
          const next = Math.min(text.length, params.offset + 16384);
          return { offset: params.offset, next, total: text.length, text: text.slice(params.offset, next) };
        }
        if (method === "get_pending_questions") return [];
        if (method === "rewind_and_stream_turn" || method === "edit_message") return;
        if (method === "stream_turn") {
          stream = { id: streamId, threadId: params.thread_id };
          const user = { id: "live-turn", turnId: "live-turn", type: "message", role: "user", content: params.prompt, time: "" };
          storage[params.thread_id].push(user);
          window.emitTest({ type: "turn-started", item: user });
          await new Promise(resolve => { finish = resolve; });
          return;
        }
        if (method === "cancel_run") { finish?.(); return; }
        throw new Error(`Unhandled test method: ${method}`);
      },
      onStreamEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      copyText: async value => { window.copied.push(value); },
      getUpdateState: async () => ({ phase: "unsupported", currentVersion: "test" }),
      onUpdateState: () => () => {}, confirmHealthy: async () => {}, setTheme: () => {},
    };
  }, { snapshot, demoReply, userDemo, truncatedFull, afterCutFull, edgeFull, oversized, probeDemo, fence, historyDemo: sceneDemo("history") });
  await page.reload();
  const inspector = page.getByTestId("inspector");
  const closeInspector = async () => { if (await inspector.count()) await inspector.getByRole("button", { name: "关闭检查器", exact: true }).click(); };
  const openThread = async title => {
    const more = page.locator(".thread-more");
    if (!(await page.getByText(title, { exact: true }).count()) && await more.count()) await more.first().click();
    await page.getByText(title, { exact: true }).first().click();
  };
  const loads = id => page.evaluate(id => window.demoMessages.filter(m => m.type === "test-demo-loaded" && m.id === id), id);
  const demoFrame = async id => {
    await page.waitForFunction(id => window.demoMessages.some(m => m.type === "test-demo-loaded" && m.id === id), id);
    for (const frame of page.frames()) {
      if (frame.url().startsWith("cleo-demo:") && await frame.evaluate(() => document.body?.dataset.demo).catch(() => null) === id) return frame;
    }
    throw new Error(`No frame for demo ${id}`);
  };
  const switchToSceneB = async (frame, label) => {
    const element = await frame.frameElement();
    await element.scrollIntoViewIfNeeded();
    // The frame takes its reported height after it loads; click once the reply has stopped moving.
    const deadline = Date.now() + 8000;
    for (let last = "", same = 0; same < 3; await page.waitForTimeout(100)) {
      assert.ok(Date.now() < deadline, `${label}: frame bounds did not settle`);
      const box = JSON.stringify(await element.boundingBox());
      same = box === last ? same + 1 : 0;
      last = box;
    }
    await frame.locator("#scene-b").click();
    assert.equal(await frame.evaluate(() => document.body.dataset.scene), "b", `${label}: scene B did not apply`);
    assert.equal(await frame.locator("#label").textContent(), "提问靠近底部");
  };
  /** A2: switch scenes and scroll the list by wheel, inside the reply. */
  const interact = async (frame, label) => {
    await switchToSceneB(frame, label);
    await frame.locator("#scene-a").click();
    assert.equal(await frame.evaluate(() => document.body.dataset.scene), "a", `${label}: scene A did not apply`);
    const before = await frame.evaluate(() => document.getElementById("list").scrollTop);
    await frame.locator("#list").hover();
    await page.mouse.wheel(0, 200);
    await frame.waitForFunction(start => document.getElementById("list").scrollTop > start, before);
  };

  // A1: the demo renders in place, between the reply's markdown, which still renders.
  await page.getByText("演示之前：", { exact: false }).waitFor();
  await closeInspector();
  const assistant = page.locator(".message-entry.assistant").filter({ hasText: "演示之前" });
  await assistant.getByTestId("inline-demo").waitFor();
  const layout = await assistant.evaluate(node => {
    const copy = node.querySelector(".message-copy");
    const demo = copy.querySelector('[data-testid="inline-demo"]');
    const before = [...copy.querySelectorAll("p")].find(p => p.textContent.includes("演示之前"));
    const after = [...copy.querySelectorAll("p")].find(p => p.textContent.includes("演示之后"));
    return {
      order: Boolean(before.compareDocumentPosition(demo) & Node.DOCUMENT_POSITION_FOLLOWING) && Boolean(demo.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING),
      js: copy.querySelector("pre code.language-js")?.textContent, python: copy.querySelector("pre code.language-python")?.textContent,
      katex: copy.querySelectorAll(".katex").length, link: copy.querySelector("a.external-link")?.getAttribute("href"),
      sandbox: demo.querySelector("iframe").getAttribute("sandbox"), src: /^cleo-demo:\/\/[0-9a-f]{24}\/\?d=/.test(demo.querySelector("iframe").getAttribute("src")),
      rawDemoCode: copy.querySelector("code.language-cleo-demo") !== null,
    };
  });
  assert.deepEqual(layout, { order: true, js: "const before = 1;\n", python: "print('after')\n", katex: 2, link: "https://example.com/",
    sandbox: "allow-scripts", src: true, rawDemoCode: false }, "A1: reply layout");
  const user = page.locator(".message-entry.user").filter({ hasText: "用户贴的" });
  assert.equal(await user.locator("pre code.language-cleo-demo").count(), 1, "A1: a user's cleo-demo block stays code");
  assert.equal(await user.getByTestId("inline-demo").count(), 0, "A1: a user's cleo-demo block must not run");
  assert.equal((await loads("user")).length, 0, "A1: a user's cleo-demo block must not run");

  // A2: switching and scrolling inside the reply.
  const main = await demoFrame("main");
  assert.equal((await loads("main"))[0].tail, true);
  await assistant.getByTestId("inline-demo").and(page.locator('[data-state="ready"]')).waitFor();
  await interact(main, "A2");

  // A9: copying the reply copies its full text; editing a user message edits its raw text.
  await assistant.getByRole("button", { name: "复制", exact: true }).click();
  await page.waitForFunction(() => window.copied.length === 1);
  assert.equal(await page.evaluate(() => window.copied[0]), demoReply, "A9: copy");
  await user.getByRole("button", { name: "编辑", exact: true }).click();
  assert.equal(await user.getByRole("textbox", { name: "编辑消息" }).inputValue(), userDemo, "A9: editing shows the raw text");
  await user.getByRole("button", { name: "取消", exact: true }).click();

  // A3: switch away and back, then reload the window: the demo loads again and works.
  await openThread("其他");
  await page.getByText("别的回答", { exact: true }).waitFor();
  assert.equal(await page.getByTestId("inline-demo").count(), 0);
  const count = (await loads("main")).length;
  await openThread("演示");
  await page.waitForFunction(([id, n]) => window.demoMessages.filter(m => m.id === id).length > n, ["main", count]);
  await interact(await demoFrame("main"), "A3 after switching");
  await page.reload();
  await page.getByText("演示之前：", { exact: false }).waitFor();
  await closeInspector();
  await interact(await demoFrame("main"), "A3 after reload");
  // A3: a reply from older history, loaded by scrolling back through pages.
  await openThread("长历史");
  await page.getByText("回答 69", { exact: true }).waitFor();
  const viewport = page.locator(".conversation-viewport");
  for (let i = 0; i < 60 && !(await page.getByText("很早的回答", { exact: true }).count()); i++) {
    await viewport.hover();
    await page.mouse.wheel(0, -3000);
    await page.waitForTimeout(100);
  }
  await page.getByText("很早的回答", { exact: true }).scrollIntoViewIfNeeded();
  await interact(await demoFrame("history"), "A3 from history");

  // A4: previews cut at 32 KB: nothing mounts until the full text is read, then the whole demo does.
  await page.evaluate(() => { window.holdContent = new Promise(resolve => { window.releaseContent = resolve; }); });
  await openThread("截断");
  await page.getByText("截断之前", { exact: true }).waitFor();
  const big = page.locator(".message-entry.assistant").filter({ hasText: "截断之前" });
  assert.equal(await big.getByTestId("inline-demo-notice").getAttribute("data-state"), "pending", "A4: a truncated demo shows a placeholder");
  assert.equal(await page.getByTestId("inline-demo").count(), 0, "A4: nothing mounts from a preview");
  await page.waitForTimeout(500);
  assert.equal((await loads("big")).length + (await loads("after-cut")).length + (await loads("edge")).length, 0, "A4: a preview's demo must not run");
  await page.evaluate(() => window.releaseContent());
  await page.evaluate(() => { window.holdContent = null; });
  const bigFrame = await demoFrame("big");
  assert.equal((await loads("big"))[0].tail, true, "A4: the mounted demo is the full HTML (over 32 KB)");
  await interact(bigFrame, "A4 over 32 KB");
  const cut = page.locator(".message-entry.assistant").filter({ hasText: "结尾" });
  await cut.scrollIntoViewIfNeeded();
  await demoFrame("after-cut");
  assert.equal((await loads("after-cut"))[0].tail, true, "A4: a demo past the cut mounts");
  await page.locator(".message-entry.assistant").filter({ hasText: "边界之后" }).scrollIntoViewIfNeeded();
  await demoFrame("edge");
  assert.deepEqual((await loads("edge")).map(load => load.tail), [true], "A4: only the full demo ran, once");

  // A6: empty, oversized and never-ready demos each show a notice; the rest of the reply reads.
  await openThread("失败");
  await page.getByText("其余正文可读。", { exact: true }).waitFor();
  const failures = page.locator(".message-entry.assistant").filter({ hasText: "其余正文可读" });
  const states = () => failures.getByTestId("inline-demo-notice").evaluateAll(nodes => nodes.map(node => [node.dataset.state, node.textContent, node.getAttribute("role")]));
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="inline-demo-notice"][data-state="failed"]').length === 1, null, { timeout: 20000 });
  assert.deepEqual(await states(), [["empty", "演示内容为空", "alert"], ["too_large", "演示超过 256 KB，无法显示", "alert"], ["failed", "演示加载失败", "alert"]], "A6: failure notices");
  assert.equal(await failures.locator("iframe").count(), 0, "A6: a failed demo leaves no frame");
  assert(await failures.getByText("超大的：", { exact: true }).isVisible(), "A6: the reply stays readable");
  // The endless loop ran in its own process: the window kept answering while it spun.
  assert.equal(await page.evaluate(() => 1 + 1), 2);

  // A7: a hostile demo, probed from inside, and its frame from outside.
  const mainUrl = page.url();
  await openThread("探针");
  await page.waitForFunction(() => window.demoMessages.some(m => m.type === "test-probe"), null, { timeout: 15000 });
  const probe = await page.evaluate(() => window.demoMessages.find(m => m.type === "test-probe"));
  const { results, violations } = probe;
  assert.equal(results.ran, true, "A7: the probe ran");
  assert.equal(results.parentDocument, "SecurityError", "A7: window.parent.document");
  assert.equal(results.ownBridge, "undefined/undefined", "A7: no preload bridge in the demo");
  assert.equal(results.parentBridge, "SecurityError", "A7: no preload bridge through the parent");
  assert.notEqual(await page.evaluate(() => typeof window.cleoWindow), "undefined", "A7 control: the main window does have the bridge");
  assert.equal(results.open, "null", "A7: window.open");
  assert.equal(page.url(), mainUrl, "A7: the main window was not navigated");
  assert.deepEqual({ fetchWeb: results.fetchWeb, imageWeb: results.imageWeb, fetchCleoFile: results.fetchCleoFile, imageCleoFile: results.imageCleoFile, fetchFile: results.fetchFile, imageFile: results.imageFile },
    { fetchWeb: "rejected", imageWeb: "error", fetchCleoFile: "rejected", imageCleoFile: "error", fetchFile: "rejected", imageFile: "error" }, "A7: network and files");
  assert.equal(results.imageData, "loaded", "A7 control: data: images are allowed");
  // Each attempt is a CSP violation of the demo's own policy (Chromium reports only the scheme of
  // non-web URLs). Chromium refuses a file: image from this origin before CSP; its load fails above.
  const blocked = [...new Set(violations.map(v => `${v.directive} ${v.uri}`))].sort();
  assert.deepEqual(blocked, ["connect-src cleo-file", "connect-src file", "connect-src https://example.com/", "img-src cleo-file", "img-src https://example.com/x.png"],
    "A7: CSP violations");
  // A7: the demo cannot move its own frame onto workspace files, local files or the web.
  for (const target of ["cleo-file://root/x.html", "file:///etc/hosts", "https://example.com/"]) {
    await page.evaluate(() => { window.navigationErrors = []; });
    for (const frame of page.frames()) {
      if (!frame.url().startsWith("cleo-demo:")) continue;
      if (!(await frame.evaluate(() => document.getElementById("probe") !== null).catch(() => false))) continue;
      await frame.evaluate(target => { location.href = target; }, target).catch(() => {});
    }
    await page.waitForTimeout(800);
    const urls = page.frames().filter(frame => frame !== page.mainFrame()).map(frame => frame.url());
    // Kept on its demo, or (https:, refused by the window's frame-src) left on Chromium's error page.
    assert(urls.length && urls.every(url => url.startsWith("cleo-demo://") || url === "chrome-error://chromewebdata/"),
      `A7: a demo navigated to ${target}: ${urls.join(", ")}`);
  }
  // A7: the scheme's own policy, as served.
  const served = await application.evaluate(async ({ session }) => {
    const response = await session.defaultSession.fetch(`cleo-demo://0123456789abcdef/?d=${Buffer.from("<p>x</p>").toString("base64url")}`);
    return { status: response.status, csp: response.headers.get("content-security-policy") };
  });
  assert.deepEqual(served, { status: 200, csp: DEMO_CSP }, "A7: demo responses carry the demo CSP");
  // The reporter goes after the doctype even when comments come before it: the demo stays in
  // standards mode. A demo without one is in quirks mode, as it would be on its own.
  const modes = await application.evaluate(async ({ BrowserWindow }, pages) => {
    const result = [];
    for (const html of pages) {
      const view = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
      await view.loadURL(`cleo-demo://0123456789abcdef/?d=${Buffer.from(html).toString("base64url")}`);
      result.push(await view.webContents.executeJavaScript("document.compatMode"));
      view.destroy();
    }
    return result;
  }, ["<!-- demo --><!doctype html><p>Demo</p>", "\n<!-- a -->\n<!-- b --><!DOCTYPE html><p>Demo</p>", "<!doctype html><p>Demo</p>", "<p>Demo</p>"]);
  assert.deepEqual(modes, ["CSS1Compat", "CSS1Compat", "CSS1Compat", "BackCompat"], "A demo keeps the mode its own HTML asks for");

  // A5: a reply streaming in. Open fence: a placeholder and no script; closed: it mounts once; more
  // text afterwards neither reloads it nor resets its state.
  await openThread("流式");
  await page.getByTestId("composer-input").fill("流式演示");
  await page.getByTestId("send-button").click();
  await page.getByTestId("stop-button").waitFor();
  const html = sceneDemo("live");
  const cutAt = html.indexOf("<script>") + 40;
  const live = content => page.evaluate(content => window.emitTest({ type: "upsert-item", item: { id: "answer-live", turnId: "live-turn", type: "message", role: "assistant", content, time: "" } }), content);
  await live(`开始\n\n${fence}cleo-demo\n${html.slice(0, cutAt)}`);
  const liveReply = page.locator(".message-entry.assistant").filter({ hasText: "开始" });
  await liveReply.getByTestId("inline-demo-notice").waitFor();
  assert.equal(await liveReply.getByTestId("inline-demo-notice").getAttribute("data-state"), "pending", "A5: an open fence shows a placeholder");
  await live(`开始\n\n${fence}cleo-demo\n${html}`);
  await page.waitForTimeout(600);
  assert.equal(await liveReply.locator("iframe").count(), 0, "A5: an open fence mounts nothing");
  assert.equal((await loads("live")).length, 0, "A5: an open fence runs no script");
  await live(`开始\n\n${fence}cleo-demo\n${html}\n${fence}`);
  const liveFrame = await demoFrame("live");
  await switchToSceneB(liveFrame, "A5 before streaming");
  await liveFrame.evaluate(() => { window.state = "kept"; });
  let streamed = `开始\n\n${fence}cleo-demo\n${html}\n${fence}\n\n后续`;
  for (let i = 0; i < 20; i++) { streamed += ` 第${i}段 $x_${i}$`; await live(streamed); }
  await live(`${streamed}\n\n${fence}js\nconst more = true;\n${fence}\n\n收尾`);
  await liveReply.getByText("收尾", { exact: true }).waitFor();
  assert.equal((await loads("live")).length, 1, "A5: later text reloaded the demo");
  assert.deepEqual(await liveFrame.evaluate(() => [document.body.dataset.scene, window.state]), ["b", "kept"], "A5: the demo's state was lost");
  await page.evaluate(() => window.finishTurn());
  await page.getByTestId("send-button").waitFor();

  assert.deepEqual(errors, [], "page errors");
  console.log(JSON.stringify({ status: "passed", checks: ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A9 copy/edit"] }));
} catch (error) {
  // Kept for diagnosis outside the scratch directory, which is removed.
  const shot = join(tmpdir(), "cleo-inline-demo-failure.png");
  await application?.windows()[0]?.screenshot({ path: shot }).then(() => console.error(`Screenshot: ${shot}`), () => {});
  throw error;
} finally {
  if (application) await application.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
