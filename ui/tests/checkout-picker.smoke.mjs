import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

const scratch = await mkdtemp(join(tmpdir(), "cleo-checkout-"));
const server = await createServer({ root: fileURLToPath(new URL("../", import.meta.url)), cacheDir: join(scratch, "vite"),
  logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1320, height: 810 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", reason => errors.push(reason.message));
  await page.goto(server.resolvedUrls.local[0]);
  const button = page.locator(".branch-button");
  const menu = page.locator(".checkout-menu");
  await button.waitFor();
  const head = async (folder, branch) => {
    await page.waitForFunction(([folder, branch]) => {
      const parts = [...document.querySelectorAll(".branch-button span")].map(item => item.textContent);
      return parts[0] === folder && parts[1] === branch;
    }, [folder, branch]);
  };
  await head("Cleo-AI-agent", "main");
  await page.evaluate(async () => {
    const { snapshot } = await import("/src/services/mockData.ts");
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    await cleoClient.sourceControl("createWorktree", { root: snapshot.projects[0].path, name: "inspect" });
  });
  await button.click();
  await menu.getByText("develop", {exact:true}).click();
  await head("Cleo-AI-agent", "develop");
  await page.getByTestId("source-control").getByText("develop", {exact:true}).waitFor();
  // An external checkout must be reflected even when Changes is closed.
  await page.locator(".inspector-actions button").last().click();
  await page.getByTestId("inspector").waitFor({state: "detached"});
  await page.evaluate(async () => {
    const { snapshot } = await import("/src/services/mockData.ts");
    snapshot.projects[0].branch = "agent/new";
    window.dispatchEvent(new Event("focus"));
  });
  await head("Cleo-AI-agent", "agent/new");
  await page.setViewportSize({width: 960, height: 700});
  await button.click();
  await menu.getByText("cleo/inspect").waitFor();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  await button.click();
  page.once("dialog", dialog => dialog.accept());
  await menu.getByText("cleo/inspect").click();
  await head("inspect", "cleo/inspect");
  assert.equal(await page.locator(".breadcrumb strong").textContent(), "完成独立桌面 UI");
  await page.setViewportSize({width: 1320, height: 810});
  await page.getByTestId("new-thread").click();
  await page.getByTestId("composer-input").fill("draft");
  await button.click();
  await menu.getByText("agent/new").click();
  await head("Cleo-AI-agent", "agent/new");
  assert.equal(await page.getByTestId("composer-input").inputValue(), "draft");
  assert.deepEqual(errors, []);
  console.log("PASS: branch selection, external checkout, narrow header, task and draft worktree move");
} finally {
  await browser?.close();
  await server.close();
  await rm(scratch, { recursive: true, force: true });
}
