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
    if (id === "neon") {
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
    if (id !== "base") await shot(id + "-detail");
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
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("toggle-split").click();
  await row("desktop-ui").click();
  await pick("neon");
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
  assert.deepEqual(errors, []);
  console.log("PASS: live design switch, details, narrow split, background progress and stop, sidebar and browser navigation");
} finally {
  await browser.close();
}
