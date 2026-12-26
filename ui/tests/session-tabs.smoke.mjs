import { installConcurrentRuns } from "./concurrent-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-tabs-"));
const server = await createServer({ root: ui, cacheDir: join(scratch, "vite"), server: { host: "127.0.0.1", port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7000);
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByTestId("composer-input").waitFor();
  await installConcurrentRuns(page);
  const strip = page.locator(".session-strip");
  const left = page.getByTestId("pane-left");
  const right = page.getByTestId("pane-right");
  const row = id => page.locator(`[data-session-id="${id}"]`);
  const tab = id => page.locator(`[data-tab-id="${id}"]`);
  const input = pane => pane.getByTestId("composer-input");
  const capture = async name => {
    if (process.env.CLEO_SMOKE_OUTPUT) await page.screenshot({ path: join(process.env.CLEO_SMOKE_OUTPUT, name + ".png") });
  };
  const drag = async (source, target, x = 0.5) => {
    const box = await target.boundingBox();
    await source.dragTo(target, { targetPosition: { x: box.width * x, y: box.height / 2 } });
  };
  const a = "desktop-ui", b = "session-hub", c = "limits";
  assert.equal(await right.count(), 0);
  await input(left).fill("First draft");
  await row(b).click();
  assert.equal(await tab(a).count(), 0, "A sidebar click replaces the current tab");
  await input(left).fill("Other draft");
  await page.getByTestId("new-thread").click();
  assert.equal(await strip.locator(".session-tab").count(), 1);
  await row(a).click();
  assert.equal(await input(left).inputValue(), "First draft");
  await page.locator(".global-add").click();
  await page.getByRole("menuitem").first().click();
  assert.equal(await strip.locator(".session-tab").count(), 2);
  await row(b).click();
  assert.equal(await input(left).inputValue(), "Other draft");
  assert.equal(await strip.locator(".session-tab").count(), 2);
  await tab(b).getByTitle("关闭标签，保留会话").click();
  // The entire strip accepts a sidebar drop, even over the tab or the +.
  for (const target of [tab(a), strip.locator(".global-add")]) {
    await drag(row(b), target);
    assert.equal(await strip.locator(".session-tab").count(), 2);
    assert.equal(await input(left).inputValue(), "Other draft");
    await drag(row(b), tab(a));
    assert.equal(await tab(b).count(), 1);
    assert.equal(await strip.locator(".session-tab").count(), 2);
    await tab(b).getByTitle("关闭标签，保留会话").click();
  }
  await drag(row(b), strip);
  assert.equal(await strip.locator(".session-tab").count(), 2);
  assert.equal(await input(left).inputValue(), "Other draft");
  await tab(b).click({ button: "right" });
  await page.getByRole("menuitem", { name: "固定标签" }).click();
  assert.equal(await strip.locator(".session-tab").first().getAttribute("data-tab-id"), b);
  await tab(b).locator(".fixed").click();
  await drag(tab(a), tab(b), .1);
  assert.equal(await strip.locator(".session-tab").first().getAttribute("data-tab-id"), a);
  await strip.locator(".session-folder").click();
  assert.equal(await strip.locator(".session-tab").count(), 0);
  await strip.locator(".overview-button").click();
  await page.locator(".all-tabs").getByText("完成独立桌面 UI", {exact:true}).click();
  assert.equal(await strip.locator(".session-tab").count(), 2);
  await capture("tabs-single");
  await drag(row(b), left.getByTestId("conversation"), .92);
  await right.waitFor();
  await page.waitForTimeout(300);
  assert.equal(await input(left).inputValue(), "First draft");
  assert.equal(await input(right).inputValue(), "Other draft");
  await page.mouse.move(0, 0);
  await capture("tabs-split");
  // A desktop snapshot holds full history for only one task. The other
  // pane must survive a refresh while another project is archived.
  await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    const archive = cleoClient.archiveThread.bind(cleoClient);
    const load = cleoClient.loadThread.bind(cleoClient);
    const project = { id: "installer", space: "productivity", name: "Installer",
      path: "C:/Projects/Cleo-AI-agent/.cleo/worktrees/installer", branch: "cleo/installer", accent: "#629bc8" };
    cleoClient.archiveThread = async id => {
      const fresh = await archive(id);
      fresh.activeThreadId = "session-hub";
      fresh.projects.push(project);
      for (const thread of fresh.threads) {
        if (thread.id !== fresh.activeThreadId) { thread.items = []; thread.changes = []; }
        if (thread.id === "limits") thread.projectId = project.id;
      }
      return fresh;
    };
    cleoClient.loadThread = async (...args) => {
      const thread = await load(...args);
      if (thread.id === "limits") thread.projectId = project.id;
      return thread;
    };
  });
  await row("weekly-plan").click({ button: "right" });
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  await row("weekly-plan").waitFor({ state: "detached" });
  await left.getByTestId("changes-card").waitFor();
  assert.equal(await input(left).inputValue(), "First draft");
  const viewport = left.locator(".conversation-viewport");
  await viewport.evaluate(el => { el.scrollTop = 148; });
  await page.waitForTimeout(200);
  const position = () => viewport.evaluate(el => {
    const top = el.getBoundingClientRect().top;
    const visible = [...el.querySelectorAll("[data-row-id]")].find(row => row.getBoundingClientRect().bottom > top + 1);
    return { id: visible.dataset.rowId, top: visible.getBoundingClientRect().top - top };
  });
  const before = await position();
  await input(left).focus();
  await drag(row(c), left.getByTestId("conversation"));
  await strip.locator(".session-group.worktree").waitFor();
  assert.equal(await strip.locator(".session-group").count(), 2);
  await tab(a).click();
  await page.waitForTimeout(300);
  const after = await position();
  assert.equal(after.id, before.id);
  assert.ok(Math.abs(after.top - before.top) <= 2, JSON.stringify({ before, after }));
  await tab(c).getByTitle("关闭标签，保留会话").click();
  await input(right).focus();
  const handle = page.locator(".session-divider");
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + 4, box.y + 90);
  await page.mouse.down();
  await page.mouse.move(box.x + 85, box.y + 90, { steps: 5 });
  await page.mouse.up();
  assert.ok((await handle.boundingBox()).x > box.x + 60);
  await right.locator(".branch-button").waitFor();
  await handle.dblclick();
  await left.getByTestId("send-button").click();
  await right.getByTestId("send-button").click();
  await page.waitForFunction(() => window.runs.size === 2);
  await page.evaluate(() => {
    for (const id of ["desktop-ui", "session-hub"]) {
      window.runs.get(id).emit({ type: "upsert-item", item: { id: "same", type: "message", role: "assistant", content: id + " live", time: "" } });
      window.askApproval(id);
    }
  });
  await left.getByTestId("approval-once").waitFor();
  await right.getByTestId("approval-once").waitFor();
  await capture("tabs-approvals");
  await page.keyboard.press("1");
  await right.getByTestId("approval-prompt").waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.decisions.map(d => d.threadId)), [b]);
  await left.getByTestId("approval-once").click();
  await input(left).fill("Unsent A");
  await page.evaluate(() => window.askQuestion("session-hub"));
  await right.locator(".question-card").waitFor();
  assert.ok(await input(left).evaluate(node => document.activeElement === node), "The other pane stole focus");
  await page.evaluate(() => window.askQuestion("desktop-ui"));
  await left.getByLabel("你的回答").fill("Answer A");
  await right.getByLabel("你的回答").fill("Answer B");
  await right.getByRole("button", { name: "提交答案" }).click();
  await left.getByRole("button", { name: "提交答案" }).click();
  await page.waitForFunction(() => window.answerWaiters.size === 2);
  assert.deepEqual(await page.evaluate(() => window.answers.map(a => [a.threadId, a.answers.detail[0]])), [[b, "Answer B"], [a, "Answer A"]]);
  await page.evaluate(() => { for (const done of window.answerWaiters.values()) done(); });
  await page.locator(".question-card").first().waitFor({ state: "detached" });
  await left.getByText("desktop-ui live", { exact: true }).waitFor();
  await right.getByText("session-hub live", { exact: true }).waitFor();
  await page.keyboard.press("Control+l");
  assert.ok(await input(left).evaluate(node => document.activeElement === node));
  await drag(row(c), left.getByTestId("conversation"));
  await drag(tab(c), right.getByTestId("conversation"));
  assert.equal(await strip.locator(".session-tab").count(), 3);
  assert.equal(await strip.locator(".session-group.worktree").count(), 1, "Moving a tab changed its worktree");
  assert.equal(await right.getAttribute("data-showing"), c);
  assert.equal(await left.getAttribute("data-showing"), b);
  await drag(tab(a), left.getByTestId("conversation"));
  assert.equal(await left.getAttribute("data-showing"), a);
  await page.mouse.move(0, 0);
  await capture("tabs-worktree");
  await tab(c).getByTitle("关闭标签，保留会话").click();
  await right.getByText("session-hub live", { exact: true }).waitFor();
  await right.getByTestId("stop-button").click();
  await right.getByTestId("send-button").waitFor();
  assert.deepEqual(await page.evaluate(() => window.cancelledRuns.map(r => r.id)), [b]);
  await page.getByTestId("toggle-split").click();
  await tab(a).click();
  assert.equal(await input(left).inputValue(), "Unsent A");
  await tab(a).getByTitle("关闭标签，保留会话").click();
  assert.equal(await page.evaluate(() => window.runs.has("desktop-ui")), true);
  await drag(row(a), strip);
  assert.equal(await input(left).inputValue(), "Unsent A");
  assert.equal(await tab(a).count(), 1);
  await page.getByTestId("toggle-split").click();
  await right.waitFor();
  await page.setViewportSize({ width: 980, height: 680 });
  await page.waitForTimeout(350);
  await capture("tabs-compact");
  for (const pane of [left, right]) {
    const bounds = await pane.boundingBox();
    const send = await pane.locator(".send-button").last().boundingBox();
    assert.ok(send.x + send.width <= bounds.x + bounds.width, "Composer buttons overflow");
  }
  assert.deepEqual(errors, []);
  console.log("PASS: session tabs, drag, pin, fold, split, resize, live streams, approvals, questions, drafts, close and merge");
} finally {
  await browser?.close();
  await server.close();
  await rm(scratch, { recursive: true, force: true });
}
