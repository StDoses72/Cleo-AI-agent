import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

// Offline end-to-end coverage of the actual conversation, slash menu and inspector.
const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(ui, "output/swarm");
const scratch = await mkdtemp(join(tmpdir(), "cleo-swarm-ui-"));
const server = await createServer({ root: ui, cacheDir: join(scratch, "vite"), logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  await mkdir(output, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  page.setDefaultTimeout(10_000);
  await page.goto(server.resolvedUrls.local[0]);
  const input = page.getByTestId("composer-input");
  await input.waitFor();
  await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    window.swarmCommands = [];
    const send = cleoClient.streamTurn.bind(cleoClient);
    cleoClient.streamTurn = (id, prompt, ...args) => {
      window.swarmCommands.push({ id, prompt });
      return send(id, prompt, ...args);
    };
    window.currentSwarm = () => cleoClient.swarms.get("desktop-ui")[0];
  });
  const commands = () => page.evaluate(() => window.swarmCommands);
  const tab = page.locator("#inspector-tab-swarm");
  const panel = page.getByTestId("swarm-panel");
  const launch = panel.getByTestId("swarm-launch");
  const goal = panel.getByTestId("swarm-goal");
  const drafts = panel.getByTestId("swarm-task-draft");
  const tasks = panel.getByTestId("swarm-task");
  const history = panel.getByTestId("swarm-selector");
  const completed = panel.locator('[data-testid="swarm-board"][data-status="completed"]');
  const finished = async (count) => {
    await page.waitForFunction(n => document.querySelector('[data-testid="swarm-selector"]')?.length === n, count);
    await completed.waitFor();
  };
  const fits = async () => {
    for (const element of [page.locator(".inspector-tabs"), panel]) {
      assert.ok(await element.evaluate(item => item.scrollWidth <= item.clientWidth + 1), "Controls fit inside the inspector");
    }
  };

  // Slash commands work directly in the composer. The board can also launch a goal
  // without touching a draft, even when the text starts with reserved command syntax.
  await page.locator(".inspector-actions button").last().click();
  await tab.waitFor({ state: "hidden" });
  await input.fill("/swa");
  await page.getByTestId("slash-menu").getByRole("option", { name: /\/swarm/ }).click();
  assert.equal(await input.inputValue(), "/swarm ");
  await input.fill("/swarm 检查兼容性，交叉验证");
  await page.getByTestId("send-button").click();
  await finished(1);
  assert.equal(await tab.getAttribute("aria-selected"), "true", "A typed command reveals the live board");
  assert.equal(await tasks.count(), 3);
  assert.match(await tasks.last().innerText(), /research, risks/);
  const stages = page.getByTestId("swarm-stages").getByRole("button");
  assert.equal(await stages.count(), 2);
  await stages.last().click();
  assert.equal(await tasks.count(), 1);
  assert.match(await tasks.first().innerText(), /交叉验证/);
  await stages.last().click();
  assert.equal(await tasks.count(), 3);
  await tasks.first().locator("summary").click();
  assert.match(await tasks.first().locator("pre").innerText(), /调查需求/);
  await goal.fill("并行检查侧栏导航和键盘操作，补齐窄屏下的回归用例，再一起复核改动。");
  await panel.locator("header strong").first().click();
  await page.screenshot({ path: join(output, "board.png") });
  await goal.fill("");
  await input.fill("保留这个草稿");
  assert.equal(await launch.isDisabled(), true);
  await goal.fill("retry the deployment plan");
  await launch.click();
  await finished(2);
  assert.deepEqual(await commands(), [
    { id: "desktop-ui", prompt: "/swarm 检查兼容性，交叉验证" },
    { id: "desktop-ui", prompt: "/swarm @goal retry the deployment plan" },
  ]);
  assert.equal(await input.inputValue(), "保留这个草稿");

  // Task ids stay stable when tasks are removed, and dependencies on deleted
  // tasks are dropped. Only explicit controls appear in the submitted plan.
  await panel.getByTestId("swarm-manual").click();
  await panel.getByTestId("swarm-add-task").click();
  await drafts.first().locator("input").fill("准备");
  await drafts.first().locator("textarea").fill("梳理入口");
  await drafts.first().locator("select").selectOption("claude");
  await drafts.last().locator("textarea").fill("验证入口");
  for (const button of await drafts.last().locator(".swarm-dependencies button").all()) await button.click();
  await drafts.nth(1).getByTestId("swarm-remove-task").click();
  assert.equal(await drafts.last().locator('.swarm-dependencies [aria-pressed="true"]').innerText(), "T1");
  const concurrency = panel.getByTestId("swarm-concurrency");
  assert.equal(await concurrency.inputValue(), "4");
  await concurrency.fill("0");
  assert.equal(await launch.isDisabled(), true);
  await concurrency.fill("33");
  await fits();
  await page.screenshot({ path: join(output, "manual.png") });
  await launch.click();
  await finished(3);
  assert.deepEqual(JSON.parse((await commands())[2].prompt.slice(7)), {
    tasks: [{ id: "T1", part: "准备", prompt: "梳理入口", provider: "claude" }, { id: "T3", prompt: "验证入口", after: ["T1"] }],
    concurrency: 33,
  });
  const latest = await history.inputValue();
  await history.selectOption({ index: 1 });
  assert.equal(await tasks.count(), 3);
  await history.selectOption(latest);
  assert.equal(await tasks.count(), 2);

  // Simulate a delayed failure and let the live board discover the update.
  await page.evaluate(() => {
    const run = window.currentSwarm();
    run.status = "running";
    run.tasks[0].threadId = "new-live-child";
    Object.assign(run.tasks[1], { status: "running", output: undefined });
  });
  await panel.getByTestId("swarm-refresh").click();
  await tasks.last().locator(".spin").waitFor();
  await goal.fill("下个任务");
  assert.equal(await launch.isDisabled(), true);
  await page.evaluate(() => {
    const run = window.currentSwarm();
    run.status = "failed";
    Object.assign(run.tasks[1], { status: "failed", error: "需要重新验证" });
  });
  const retry = panel.getByTestId("swarm-retry");
  await retry.waitFor();
  assert.match(await tasks.last().innerText(), /需要重新验证/);
  await fits();
  await page.screenshot({ path: join(output, "recovery.png") });
  await retry.click();
  await finished(3);
  assert.equal((await commands())[3].prompt, "/swarm retry " + latest);
  assert.deepEqual(await page.evaluate(() => window.currentSwarm().tasks.map(task => task.attempts)), [1, 2]);

  // A worker may already exist on disk but not in the sidebar's workspace snapshot.
  await page.evaluate(async () => {
    const { snapshot } = await import("/src/services/mockData.ts");
    const worker = snapshot.threads.find(thread => thread.id === "agent-sidebar-refactor");
    snapshot.threads.push({ ...worker, id: "new-live-child", routingTaskId: "worker", title: "新子任务" });
  });
  assert.equal(await page.getByTestId("thread-list").getByText("新子任务").count(), 0);
  await panel.getByTestId("swarm-open").first().click();
  await page.locator(".breadcrumb strong").filter({ hasText: "新子任务" }).waitFor();
  await tab.click();
  await completed.waitFor();
  assert.equal(await launch.count(), 0, "Children can view the parent board without starting work");
  await page.getByTestId("subtask-parent").click();
  await page.locator(".breadcrumb strong").filter({ hasText: "完成独立桌面 UI" }).waitFor();
  await tab.click();
  await panel.getByTestId("swarm-save").click();
  await page.getByTestId("workflow-editor").waitFor();
  assert.equal(await page.getByTestId("workflow-state").innerText(), "未保存");
  // A slash command can be the very first turn. Wait for the new parent to exist
  // and ensure that the previous conversation's board does not follow it.
  await page.getByTestId("new-thread").click();
  await input.fill("/swarm 评估导航方案和测试覆盖");
  await page.getByTestId("send-button").click();
  await finished(1);
  assert.notEqual((await commands()).at(-1).id, "desktop-ui");
  assert.notEqual(await history.inputValue(), latest);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ status: "passed", swarm: true, goal: true, manual: true, retry: true, savedDraft: true, paidModelTurns: 0 }));
} finally {
  await browser?.close();
  await server.close();
  await rm(scratch, { recursive: true, force: true });
}
