import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

// Offline end-to-end coverage of a swarm where it lives: a word in the composer, its tasks under
// the answer, and one switch among the run settings. It has no panel of its own.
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
    // The latest swarm of the conversation the last command went to.
    window.currentSwarm = () => cleoClient.swarms.get(window.swarmCommands.at(-1).id)[0];
  });
  const commands = () => page.evaluate(() => window.swarmCommands);
  const list = page.getByTestId("subtask-list");
  const tasks = list.getByTestId("swarm-task");
  const slash = page.getByTestId("slash-menu").getByRole("option", { name: /\/swarm/ });
  const send = async (text) => {
    await input.fill(text);
    await page.getByTestId("send-button").click();
  };
  // The list shows the swarm the mock holds, and every task of it has finished.
  const settled = async (sent, count) => {
    await page.waitForFunction(([n, size]) => {
      if (window.swarmCommands.length !== n) return false;
      const run = window.currentSwarm();
      const shown = document.querySelector('[data-testid="subtask-list"]');
      const rows = [...shown?.querySelectorAll('[data-testid="swarm-task"]') ?? []];
      return run?.status === "completed" && shown?.dataset.swarm === run.id
        && rows.length === size && rows.every(row => row.dataset.status === "completed");
    }, [sent, count]);
  };
  const reopen = async () => {
    await page.getByTestId("thread-list").getByRole("button", { name: /^修正 Codex 用量显示/ }).click();
    await page.locator(".breadcrumb strong").filter({ hasText: "修正 Codex 用量显示" }).waitFor();
    await page.getByTestId("thread-list").getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await page.locator(".breadcrumb strong").filter({ hasText: "完成独立桌面 UI" }).waitFor();
  };

  // One word starts it. Its tasks appear under the answer, beside the subtasks the conversation
  // already had, and nothing opens beside the conversation.
  await page.locator(".inspector-actions button").last().click();
  await page.getByTestId("inspector").waitFor({ state: "detached" });
  await input.fill("/swa");
  await slash.click();
  assert.equal(await input.inputValue(), "/swarm ");
  await send("/swarm 检查兼容性，交叉验证");
  await settled(1, 3);
  assert.equal(await page.getByTestId("inspector").count(), 0, "A swarm opens no panel");
  assert.equal(await list.locator(".subtask-row").count(), 5, "Earlier subtasks stay listed with the swarm's");
  assert.match(await tasks.last().innerText(), /交叉验证[\s\S]*验证者[\s\S]*已完成/);
  assert.ok(await list.evaluate(item => item.scrollWidth <= item.clientWidth + 1), "The list fits the conversation");
  await page.screenshot({ path: join(output, "tasks.png") });

  // A model for the whole swarm, and an explicit plan, are written as the command's own JSON.
  await send(`/swarm ${JSON.stringify({ goal: "审查权限", provider: "codex", model: "gpt-6.2-sol" })}`);
  await settled(2, 3);
  await page.getByText("/swarm 审查权限", { exact: true }).waitFor();
  assert.match(await tasks.last().innerText(), /验证者 · codex · gpt-6.2-sol/);
  const plan = {
    tasks: [{ id: "T1", part: "准备", role: "planner", prompt: "梳理入口", provider: "claude", model: "claude-sonnet-demo" },
      { id: "T3", role: "verifier", prompt: "验证入口", after: ["T1"] }],
    concurrency: 33,
  };
  await send(`/swarm ${JSON.stringify(plan)}`);
  await settled(3, 2);
  assert.deepEqual(JSON.parse((await commands())[2].prompt.slice(7)), plan);
  assert.match(await tasks.first().innerText(), /准备[\s\S]*规划者 · claude · claude-sonnet-demo/);
  assert.match(await tasks.last().innerText(), /验证者/);
  const latest = await page.evaluate(() => window.currentSwarm().id);

  // A finished swarm can be kept; one that failed says why and can be taken up again, with the
  // unsent draft left alone.
  assert.equal(await list.getByTestId("swarm-save").count(), 1);
  assert.equal(await list.getByTestId("swarm-retry").count(), 0);
  await page.evaluate(() => {
    const run = window.currentSwarm();
    run.status = "failed";
    run.tasks[0].threadId = "new-live-child";
    Object.assign(run.tasks[1], { status: "failed", error: "需要重新验证" });
  });
  await reopen();
  const retry = list.getByTestId("swarm-retry");
  await retry.waitFor();
  assert.equal(await list.getByTestId("swarm-save").count(), 0);
  assert.match(await tasks.last().innerText(), /失败[\s\S]*需要重新验证/);
  await input.fill("保留这个草稿");
  await page.screenshot({ path: join(output, "recovery.png") });
  // Hold a stale workspace refresh until the worker's conversation is open.
  await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    const original = cleoClient.loadWorkspace.bind(cleoClient);
    const stale = await original();
    cleoClient.loadWorkspace = async () => {
      cleoClient.loadWorkspace = original;
      await new Promise(resolve => { window.releaseWorkspace = resolve; });
      return stale;
    };
  });
  await retry.click();
  await settled(4, 2);
  assert.equal((await commands())[3].prompt, "/swarm retry " + latest);
  assert.deepEqual(await page.evaluate(() => window.currentSwarm().tasks.map(task => task.attempts)), [1, 2]);
  assert.equal(await input.inputValue(), "保留这个草稿");
  await input.fill("");

  // A worker may already exist on disk but not in the sidebar's workspace snapshot: its row opens
  // it all the same. Inside it nothing can be started.
  await page.evaluate(async () => {
    const { snapshot } = await import("/src/services/mockData.ts");
    const worker = snapshot.threads.find(thread => thread.id === "agent-sidebar-refactor");
    snapshot.threads.push({ ...worker, id: "new-live-child", routingTaskId: "planner", swarmRole: "planner", title: "新子任务" },
      { ...worker, id: "grandchild", parentId: "new-live-child", routingTaskId: "worker", swarmRole: "worker", title: "新下级任务" });
  });
  assert.equal(await page.getByTestId("thread-list").getByText("新子任务").count(), 0);
  await tasks.first().click();
  await page.locator(".breadcrumb strong").filter({ hasText: "新子任务" }).waitFor();
  await page.evaluate(() => window.releaseWorkspace());
  assert.equal(await page.getByTestId("swarm-save").count() + await page.getByTestId("swarm-retry").count(), 0);
  await input.fill("/swa");
  assert.equal(await slash.count(), 0, "A subtask cannot start a swarm");
  await input.fill("");
  await page.getByTestId("subtask-parent").click();
  await page.locator(".breadcrumb strong").filter({ hasText: "完成独立桌面 UI" }).waitFor();

  // Whether agents may start swarms on their own is one of this conversation's run settings.
  await page.getByRole("button", { name: "打开检查器", exact: true }).click();
  await page.locator("#inspector-tab-details").click();
  assert.equal(await page.locator("#inspector-tab-swarm").count(), 0);
  const mode = page.getByTestId("swarm-mode");
  assert.equal(await mode.isChecked(), true);
  await mode.uncheck();
  await mode.and(page.locator(":enabled")).waitFor();
  assert.equal(await mode.isChecked(), false);
  await page.screenshot({ path: join(output, "run-settings.png") });

  // The kept swarm opens on the canvas as an unsaved workflow.
  await list.getByTestId("swarm-save").click();
  await page.getByTestId("workflow-editor").waitFor();
  assert.equal(await page.getByTestId("workflow-state").innerText(), "未保存");

  // A slash command can be the very first turn. The new conversation lists its own swarm, not the
  // previous conversation's, and a deep tree of subtasks stays readable in the sidebar.
  await page.evaluate(async () => {
    const { snapshot } = await import("/src/services/mockData.ts");
    const worker = snapshot.threads.find(thread => thread.id === "agent-sidebar-refactor");
    let parentId = "desktop-ui";
    for (let i = 1; i <= 16; i++) {
      const id = "nested-" + i;
      snapshot.threads.push({ ...worker, id, parentId, routingTaskId: id, title: "第 " + i + " 层" });
      parentId = id;
    }
  });
  await page.getByTestId("new-thread").click();
  await send("/swarm 评估导航方案和测试覆盖");
  await settled(5, 3);
  assert.notEqual((await commands()).at(-1).id, "desktop-ui");
  assert.equal(await list.locator(".subtask-row").count(), 3);
  const deepRow = page.getByTestId("subtask-row").filter({ hasText: "第 16 层" });
  await deepRow.waitFor();
  assert.ok((await deepRow.boundingBox()).width >= 145, "Deeply nested tasks remain readable");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ status: "passed", swarm: true, goal: true, plan: true, nested: true, modelOverride: true, retry: true, savedDraft: true, paidModelTurns: 0 }));
} finally {
  await browser?.close();
  await server.close();
  await rm(scratch, { recursive: true, force: true });
}
