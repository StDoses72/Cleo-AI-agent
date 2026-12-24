// Real production renderer, IPC and native child views. Keep the session fixture,
// browser storage, local pages and user profile separate from any live workspace.
import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright";
import { build } from "vite";

const ui = resolve(import.meta.dirname, "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-deck-"));
const appDir = join(scratch, "app");
const site = createServer((request, response) => {
  const name = request.url === "/a" ? "Alpha" : "Beta";
  response.writeHead(200, { "Content-Type": "text/html" });
  response.end(`<title>${name}</title><h1>${name}</h1><button>Bookmark</button><p>Public description</p>`);
});
let app;
try {
  await new Promise((done) => site.listen(0, "127.0.0.1", done));
  await cp(join(ui, "electron"), join(appDir, "electron"), { recursive: true });
  await cp(join(ui, "package.json"), join(appDir, "package.json"));
  // Expose only the real computer channel in the isolated test app, after the
  // session service chose its fixture. The production preload stays untouched.
  await appendFile(
    join(appDir, "electron/preload.cjs"),
    `
    contextBridge.exposeInMainWorld("testComputer", {
      computer: (action, params) => ipcRenderer.invoke("cleo:computer", action, params),
      onComputerState: listener => {
        const handle = (_, state) => listener(state);
        ipcRenderer.on("cleo:computer:state",handle);
        return () => ipcRenderer.removeListener("cleo:computer:state",handle);
      }
    });`,
  );
  await build({
    root: ui,
    logLevel: "error",
    build: { outDir: join(appDir, "dist") },
    plugins: [
      {
        name: "workspace-browser-test",
        transform(code, id) {
          if (id.endsWith("/src/main.tsx"))
            return (
              `window.cleoDesktop={...window.testComputer,confirmHealthy:async()=>{},getUpdateState:async()=>({phase:'idle'}),onUpdateState:()=>()=>{}};\n` +
              code
            );
        },
      },
    ],
  });
  app = await electron.launch({
    args: [appDir, `--user-data-dir=${join(scratch, "profile")}`],
    env: { ...process.env, CLEO_DESKTOP_MOCK: "1", CLEO_HOME: join(scratch, "home") },
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  page.setDefaultTimeout(7000);
  await page.getByTestId("composer-input").waitFor();
  const tab = (title) => page.locator(".web-tab").filter({ hasText: title });
  const left = page.locator('[data-pane-slot="left"]');
  const right = page.locator('[data-pane-slot="right"]');
  const countViews = () =>
    app.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().endsWith("/dist/index.html"))
          .contentView.children.filter(
            (view) => view.getVisible() && view.webContents?.getURL().startsWith("http://127.0.0.1:"),
          ).length,
    );
  const waitViews = async (n) => {
    for (let i = 0; i < 40; ++i) {
      if ((await countViews()) === n) return;
      await page.waitForTimeout(80);
    }
    assert.equal(await countViews(), n);
  };
  const open = async (path, title) => {
    await page.locator(".global-add").click();
    await page.getByRole("menuitem").last().click();
    const input = right.locator(".browser-toolbar input");
    await input.fill(`http://127.0.0.1:${site.address().port}/${path}`);
    await input.press("Enter");
    await tab(title).waitFor();
    await waitViews(1);
  };
  await open("a", "Alpha");
  await open("b", "Beta");
  assert.equal(await page.locator(".session-scroll > .loose").count(), 2);
  const drag = async (source, target) => {
    await source.dragTo(target, { targetPosition: { x: 90, y: 22 } });
    await page.mouse.move(1, 1);
  };
  await drag(tab("Alpha"), left);
  await waitViews(2);
  assert.match(await left.locator(".browser-toolbar input").inputValue(), /\/a$/);
  assert.match(await right.locator(".browser-toolbar input").inputValue(), /\/b$/);
  await page.locator(".overview-button").click();
  await waitViews(0);
  await page.keyboard.press("Escape");
  await waitViews(2);
  await drag(page.locator(".talk-tab").first(), right);
  await waitViews(1);
  await right.getByTestId("composer-input").fill("Saved draft");
  await drag(tab("Beta"), left);
  await waitViews(1);
  assert.match(await left.locator(".browser-toolbar input").inputValue(), /\/b$/);
  assert.equal(await right.getByTestId("composer-input").inputValue(), "Saved draft");
  if (process.env.CLEO_SMOKE_OUTPUT) await page.screenshot({ path: join(process.env.CLEO_SMOKE_OUTPUT, "workspace.png") });
  const owner = await left.getAttribute("data-owner");
  await tab("Beta").dragTo(page.locator(".session-folder").first());
  await page.locator(".session-group .web-tab").waitFor();
  assert.equal(await left.getAttribute("data-owner"), owner);
  await left.getByTestId("element-picker").click();
  await page.waitForFunction(async () => !!(await window.cleoDesktop.computer("state")).elements.active);
  await app.evaluate(async ({ webContents }) => {
    let overlay;
    for (let i = 0; i < 60 && !overlay; i++) {
      await new Promise((done) => setTimeout(done, 50));
      overlay = webContents.getAllWebContents().find((w) => w.getURL().endsWith("/element-layer.html") && !w.isLoading());
    }
    if (!overlay) throw Error("picker missing");
    await new Promise((done) => setTimeout(done, 300));
    for (const [type, x, y] of [
      ["mouseMove", 1, 1],
      ["mouseDown", 1, 1],
      ["mouseMove", 400, 230],
      ["mouseUp", 400, 230],
    ]) {
      overlay.sendInputEvent({
        type,
        x,
        y,
        button: "left",
        clickCount: 1,
        modifiers: type === "mouseMove" && x > 1 ? ["leftButtonDown"] : [],
      });
      await new Promise((done) => setTimeout(done, 80));
    }
  });
  const groups = await page
    .waitForFunction(async () => {
      const state = await window.cleoDesktop.computer("state");
      return state.elements.drafts.length && state.elements.drafts;
    })
    .then((handle) => handle.jsonValue());
  assert.equal(groups.length, 1);
  assert.equal(groups[0].group, true);
  assert.ok(groups[0].items.length >= 2);
  await right.getByTestId("send-button").click();
  await right.locator(".element-sent").waitFor();
  await page.waitForFunction(async () => (await window.cleoDesktop.computer("state")).elements.drafts.length === 0);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: real desktop browser navigation, two views, overlay, replacement, grouping, element references and submit",
  );
} finally {
  await app?.close();
  site.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
