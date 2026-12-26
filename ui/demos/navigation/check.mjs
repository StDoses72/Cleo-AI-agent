import { chromium } from "playwright";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve, join } from "node:path";

const out = resolve(import.meta.dirname, "../../output/navigation");
const browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(pathToFileURL(join(out, "index.html")).href);
  const input = page.getByTestId("composer-input");
  const progress = page.getByTestId("swarm-progress");
  const tabs = page.locator(".session-strip .session-tab");
  const row = id => page.locator(`[data-session-id="${id}"]`);
  const pick = id => page.locator(`[data-choice="${id}"]`).click();
  const shot = name => page.screenshot({path: join(out, name + ".png"), animations: "disabled"});
  await progress.waitFor();
  assert.equal(await page.locator("html").getAttribute("data-design"), "base");
  assert.match(await progress.innerText(), /正在处理「草稿恢复」等 2 项/);
  await input.fill("先看一下分屏时的效果。");
  for (const id of ["neon", "opus", "astra", "base"]) {
    await pick(id);
    await page.waitForTimeout(300);
    assert.equal(await input.inputValue(), "先看一下分屏时的效果。");
    assert.equal(await page.locator(".header-actions [data-testid=swarm-progress]").count(), 0);
    const bar = await page.locator(".swarm-bar-slot").boundingBox();
    assert.ok(bar.height <= 40 && bar.y + bar.height <= (await input.boundingBox()).y);
    await shot(id);
    await page.locator(".swarm-bar-slot").screenshot({path: join(out, id + "-bar.png"), animations: "disabled"});
    if (id === "base") {
      const meter = page.locator(".swarm-meter i");
      assert.deepEqual(await meter.evaluateAll(els => els.map(el => el.dataset.status)),
        ["completed", "running", "running", "queued"]);
      await page.locator(".swarm-toggle").click();
      await page.locator(".swarm-progress .subtask-rows").waitFor();
    } else if (id === "neon") {
      await page.locator(".neon-track-seg").first().click();
      await page.locator(".neon-swarm-popover").waitFor();
    } else if (id === "opus") {
      await page.locator(".opus-swarm-toggle").click();
      await page.locator(".opus-swarm-list").waitFor();
    } else if (id === "astra") {
      await page.locator(".astra-tasks button").nth(2).click();
      assert.match(await page.locator('.astra-tasks [aria-pressed=true]').innerText(), /分屏拖放/);
    }
    await page.waitForTimeout(210);
    await shot(id + "-detail");
    if (id === "base") {
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await page.mouse.move(0, 0);
      await shot("base-dark");
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    }
    await progress.click();
  }
  // Capture the real drag feedback over the top strip for every candidate.
  for (const id of ["neon", "opus", "astra", "base"]) {
    await pick(id);
    const from = await row("limits").boundingBox();
    const to = await page.locator(".session-strip").boundingBox();
    await page.mouse.move(from.x + 45, from.y + 12);
    await page.mouse.down();
    await page.mouse.move(to.x + 455, to.y + 19, {steps: 16});
    await page.mouse.move(to.x + 456, to.y + 19);
    await page.locator('[data-sidebar-drag="true"]').waitFor();
    await page.waitForTimeout(300);
    await shot(id + "-drop");
    await page.mouse.up();
    assert.equal(await tabs.count(), 2);
    if (id !== "base") {
      await page.locator('[data-tab-id="limits"]').getByTitle("关闭标签，保留会话").click();
      await progress.waitFor();
    }
  }
  assert.equal(await tabs.count(), 2);
  await row("session-hub").click();
  assert.equal(await tabs.count(), 2);
  await page.locator('[data-tab-id="desktop-ui"]').click();
  await page.getByTestId("toggle-split").click();
  await page.setViewportSize({ width: 980, height: 690 });
  await page.waitForTimeout(400);
  for (const id of ["neon", "opus", "astra", "base"]) {
    await pick(id);
    await progress.waitFor();
    await page.waitForTimeout(160);
    assert.ok(await page.locator(".swarm-bar-slot").evaluate(el => el.scrollWidth <= el.clientWidth + 1), id + " overflows");
    await shot(id + "-split");
    if (id === "base") {
      assert.equal(await page.getByTestId("stop-swarm").innerText(), "停止全部");
      await page.locator(".swarm-toggle").click();
      const list = page.locator(".swarm-progress .subtask-rows");
      assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await shot("base-split-expanded");
      await page.locator(".swarm-toggle").press("Escape");
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("toggle-split").click();
  await row("desktop-ui").click();
  await pick("base");
  await page.locator(".swarm-toggle").click();
  await page.locator(".swarm-progress .subtask-row").filter({hasText: "草稿恢复"}).click();
  await page.locator(".breadcrumb strong").filter({hasText:"草稿恢复"}).waitFor();
  await page.getByTestId("subtask-parent").click();
  await progress.waitFor();
  assert.equal(await input.inputValue(), "先看一下分屏时的效果。");
  assert.equal(await page.locator(".swarm-toggle").getAttribute("aria-expanded"), "false");
  await page.getByText("推进进度").click();
  await progress.getByText("3/4").waitFor();
  await page.getByTestId("stop-swarm").click();
  await progress.waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "先看一下分屏时的效果。");
  await page.getByText("重置").click();
  await progress.waitFor();
  await page.locator(".session-group").hover();
  await page.locator(".group-add").click();
  await page.getByRole("menuitem").last().click();
  await page.locator(".web-tab").waitFor();
  assert.equal(await tabs.count(), 1);
  await row("limits").click();
  await page.locator('[data-tab-id="limits"]').waitFor();
  assert.equal(await tabs.count(), 1);
  await page.locator(".global-add").click();
  await page.getByRole("menuitem").last().click();
  await page.locator(".web-tab").waitFor();
  assert.equal(await tabs.count(), 2);
  await row("session-hub").click();
  await page.locator('[data-tab-id="session-hub"]').waitFor();
  assert.equal(await tabs.count(), 2);
  assert.equal(await page.locator(".web-tab").count(), 0);
  await page.getByText("重置").click();
  await progress.waitFor();
  await page.getByTestId("new-thread").click();
  await input.fill("未发送的草稿");
  await page.locator(".session-group").hover();
  await page.locator(".group-add").click();
  await page.getByRole("menuitem").last().click();
  await page.locator(".web-tab").waitFor();
  await page.getByTestId("new-thread").click();
  await input.waitFor();
  assert.equal(await input.inputValue(), "未发送的草稿");
  assert.equal(await tabs.count(), 1);
  await page.goto(pathToFileURL(join(out, "changes.html")).href);
  const change = page.locator(".changed-file");
  await change.nth(83).waitFor({ state: "attached" });
  assert.equal(await change.count(), 84);
  await page.locator(".change-image img").waitFor();
  assert.ok(await change.first().locator(".changed-file-revert").isEnabled());
  await change.nth(1).locator(".changed-file-select").click();
  await page.locator(".change-image img").nth(1).waitFor();
  await page.locator(".change-filter input").fill("section-52");
  assert.equal(await change.count(), 1);
  await page.locator(".diff-viewer pre").waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS: live design switch, details, narrow split, background progress and stop, sidebar and browser navigation");
} finally {
  await browser.close();
}
