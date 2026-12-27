// Exercise the real renderer, file scheme and Git IPC against an isolated working tree.
import assert from "node:assert/strict";
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright";
import { snapshot } from "../src/services/mockData.ts";
import { seedChanges } from "../demos/navigation/changes-fixture.ts";
import { runCommand } from "../electron/source-control.mjs";

const ui = resolve(import.meta.dirname, "..");
const output = join(ui, "output/changes");
const scratch = await mkdtemp(join(tmpdir(), "cleo-changes-"));
const appDir = join(scratch, "app");
const root = join(scratch, "project");
const git = (...args) => runCommand("git", args, { cwd: root });
const png = name => readFile(join(ui, "demos/attention", name + ".png"));
let app;
try {
  await mkdir(output, { recursive: true });
  await mkdir(join(root, "ui/demos/attention"), { recursive: true });
  await mkdir(join(root, "assets"));
  await git("init", "--initial-branch=main");
  const current = await png("checkout");
  const toolbar = join(root, "ui/demos/attention/toolbar.png");
  const old = await png("production-collapsed"), updated = await png("production-expanded");
  const save = async bytes => {
    await writeFile(toolbar, bytes);
    return (await git("hash-object", "-w", "--", toolbar)).slice(0, 9);
  };
  const before = await save(old), after = await save(updated);
  await writeFile(toolbar, current);
  await writeFile(join(root, "ui/demos/attention/checkout.png"), current);
  await writeFile(join(root, "assets/broken.png"), "not an image");
  await writeFile(join(root, "assets/large.png"), "");
  await truncate(join(root, "assets/large.png"), 9 * 1024 * 1024);
  await writeFile(join(root, "assets/font.woff2"), Buffer.from([0, 1, 2]));
  const initialStatus = await git("status", "--porcelain");
  const fixture = structuredClone(snapshot);
  const thread = fixture.threads[0];
  fixture.projects.find(p => p.id === thread.projectId).path = root;
  thread.cwd = join(root, "ui");
  thread.title = "审查文件变更";
  thread.items = [{ type: "message", id: "question", role: "user", content: "检查这次更新的图片和文件差异。", time: "12:20" }];
  thread.canUndo = true;
  seedChanges(thread, before, after);
  assert.equal(thread.changes.length, 84);
  fixture.activeThreadId = thread.id;
  for (const name of ["electron", "dist", "package.json"]) await cp(join(ui, name), join(appDir, name), { recursive: true });
  await appendFile(join(appDir, "electron/preload.cjs"), `
    contextBridge.exposeInMainWorld("testReview", {
      git: (op, params) => ipcRenderer.invoke("cleo:git", op, params),
      files: (op, params) => ipcRenderer.invoke("cleo:files", op, params)
    });`);
  app = await electron.launch({ args: [appDir, "--user-data-dir=" + join(scratch, "profile")],
    env: { ...process.env, CLEO_DESKTOP_MOCK: "1", CLEO_HOME: join(scratch, "home") } });
  const page = await app.firstWindow();
  page.setDefaultTimeout(7000);
  await page.addInitScript(data => {
    window.fileReads = [];
    window.mutations = [];
    window.cleoDesktop = {
      git: (op, params) => {
        if (/^revert/.test(op)) { window.mutations.push(op); throw Error("Unexpected mutation"); }
        return window.testReview.git(op, params);
      },
      files: async (op, params) => {
        window.fileReads.push(params.path);
        if (window.delayImage && params.path.endsWith("checkout.png")) await new Promise(done => { window.releaseImage = done; });
        return window.testReview.files(op, params);
      },
      request: async method => {
        if (method === "load_workspace") return structuredClone(data);
        if (method === "load_thread") return structuredClone(data.threads[0]);
        if (method === "get_runtime_catalog") return { defaultProductivityProvider: "codex", productivityProviders: [] };
        if (method === "get_productivity_models") return { provider: "codex", source: "sdk", models: [] };
        if (method === "get_ui_language") return "zh-CN";
        if (["get_pending_questions", "get_local_skills", "list_swarms"].includes(method)) return [];
        return null;
      },
      onStreamEvent: () => () => {}, confirmHealthy: async () => {}, setTheme: () => {},
      onUpdateState: () => () => {}, getUpdateState: async () => ({ phase: "unsupported" }),
    };
  }, fixture);
  const errors = [], dialogs = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  await page.reload();
  await page.emulateMedia({ reducedMotion: "reduce" });
  const panel = page.locator(".changes-panel");
  const list = panel.locator(".changed-files");
  const row = index => list.locator(".changed-file").nth(index);
  const preview = panel.locator(".diff-viewer");
  const image = preview.locator("img");
  const header = preview.locator("header span[title]");
  const wide = page.getByTestId("inspector-wide");
  const history = page.getByTestId("change-history-picker");
  const show = async index => {
    await row(index).locator(".changed-file-select").click();
    assert.equal(await header.getAttribute("title"), thread.changes[index].path);
  };
  const decoded = async count => page.waitForFunction(n => {
    const images = [...document.querySelectorAll(".change-image img")];
    return images.length === n && images.every(img => img.complete && img.naturalWidth);
  }, count);
  const shot = async name => panel.screenshot({ path: join(output, name + ".png"), animations: "disabled", scale: "css" });
  const fits = async () => assert.ok(await panel.evaluate(el => [el, ...el.querySelectorAll(".changed-files, .diff-viewer, .change-media, .diff-viewer header")]
    .every(item => item.scrollWidth <= item.clientWidth + 1)), "Only code may overflow horizontally");
  await row(83).waitFor({ state: "attached" });
  await decoded(1);
  assert.ok((await image.getAttribute("src")).startsWith("cleo-file:"));
  assert.equal(await row(0).locator(".change-counts").count(), 0);
  await fits();
  await shot("added");
  const width = (await panel.boundingBox()).width;
  for (const mode of ["narrow", "wide"]) {
    if (mode === "wide") {
      await wide.click();
      await page.waitForFunction(w => document.querySelector(".changes-panel").clientWidth > w + 100, width);
    }
    await show(1);
    await decoded(2);
    assert.equal(await image.first().getAttribute("src"), "data:image/png;base64," + old.toString("base64"));
    await fits();
    await shot("modified-" + mode);
    await show(2);
    await decoded(1);
    assert.equal(await image.getAttribute("src"), "data:image/png;base64," + old.toString("base64"));
    for (const index of [3, 78]) {
      const line = row(index);
      const icon = line.locator(".changed-file-revert");
      await line.scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      assert.equal(await icon.evaluate(el => getComputedStyle(el).pointerEvents), "none");
      const counts = line.locator(".change-counts");
      const beforeHover = await counts.boundingBox();
      const rect = await line.boundingBox();
      const previous = dialogs.length;
      await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
      assert.equal(await header.getAttribute("title"), thread.changes[index].path);
      assert.deepEqual(await counts.boundingBox(), beforeHover);
      for (const part of [".change-status", ".change-name b", ".change-name i", ".change-counts"]) {
        const box = await line.locator(part).boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      }
      assert.equal(dialogs.length, previous);
      const hit = await icon.boundingBox();
      assert.ok(hit.width <= 24 && hit.height <= 24 && hit.x > rect.x + rect.width - 34);
      await page.mouse.click(hit.x + hit.width / 2, hit.y + hit.height / 2);
      assert.equal(dialogs.length, previous + 1);
      assert.ok(dialogs.at(-1).includes(thread.changes[index].path));
      assert.deepEqual(await page.evaluate(() => window.mutations), []);
      await fits();
    }
  }
  await wide.click();
  await page.waitForFunction(w => Math.abs(document.querySelector(".changes-panel").clientWidth - w) <= 1, width);
  await show(49);
  const position = await list.evaluate(el => el.scrollTop);
  assert.ok(position > 0);
  await preview.locator("header button").last().click();
  await list.waitFor({ state: "hidden" });
  await preview.locator("header button").last().click();
  assert.equal(await list.evaluate(el => el.scrollTop), position);
  await row(49).locator(".changed-file-select").press("ArrowDown");
  assert.equal(await header.getAttribute("title"), thread.changes[50].path);
  const filter = panel.locator(".change-filter input");
  await filter.fill("section-52/");
  assert.equal(await list.locator(".changed-file").count(), 1);
  assert.equal(await header.getAttribute("title"), thread.changes[56].path);
  await filter.press("Escape");
  await show(3);
  await page.evaluate(() => { window.delayImage = true; });
  await show(0);
  await page.waitForFunction(() => !!window.releaseImage);
  await show(3);
  await page.evaluate(() => { window.delayImage = false; window.releaseImage(); });
  const diff = preview.locator("pre");
  await diff.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("c");
  await page.locator(".diff-comment-form textarea").fill("Review this line");
  await page.keyboard.press("Control+Enter");
  await preview.locator(".diff-comment").waitFor();
  assert.equal(await image.count(), 0);
  assert.ok(await diff.evaluate(el => el.scrollWidth > el.clientWidth));
  await fits();
  await shot("code");
  await show(79);
  await preview.locator(".change-unavailable button").click();
  await page.locator(".files-preview-header").waitFor();
  await page.locator("#inspector-tab-changes").click();
  for (const index of [80, 81, 82]) {
    await show(index);
    await preview.locator(".change-image [role=status]").filter({hasText:/8 MB|解码|读取工作区|decode|read the workspace/i}).waitFor();
    await fits();
  }
  await show(83);
  await preview.locator(".change-unavailable").waitFor();
  await show(1);
  await decoded(2);
  const reads = await page.evaluate(() => window.fileReads.length);
  await history.selectOption("turn-images");
  await decoded(2);
  assert.equal(await image.last().getAttribute("src"), "data:image/png;base64," + updated.toString("base64"));
  assert.equal(await list.locator(".changed-file-revert").count(), 0);
  await shot("snapshot");
  await row(3).locator(".changed-file-select").click();
  await preview.getByText(/Git 中找不到|unavailable in Git/).waitFor();
  assert.equal(await page.evaluate(() => window.fileReads.length), reads);
  await row(4).locator(".changed-file-select").click();
  await diff.waitFor();
  assert.equal(await preview.locator(".diff-comment-add:is(button),.diff-hunk-revert").count(), 0);
  await history.selectOption("workspace");
  await show(0);
  await decoded(1);
  assert.deepEqual(await page.evaluate(() => window.mutations), []);
  assert.equal(await git("status", "--porcelain"), initialStatus);
  assert.deepEqual(await readFile(toolbar), current);
  assert.deepEqual(errors, []);
  console.log("PASS: 84 files, real mouse hit targets, cancellation, keyboard, filters, list position, comments, Git snapshots and workspace images");
} finally {
  await app?.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
