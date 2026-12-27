import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

// Offline end-to-end coverage of a swarm where it lives: a word in the composer, one card for each
// swarm where the conversation started it, and one switch among the run settings. It has no panel
// of its own.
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
  // One card a swarm. A card is found by the swarm it stands for; what it shows is read by role.
  const cards = page.getByRole("region", { name: "子任务" });
  const card = (id) => page.locator(`[data-swarm="${id}"]`);
  const current = async () => card(await page.evaluate(() => window.currentSwarm().id));
  const toggle = (shown) => shown.getByRole("button", { name: /^子任务/ });
  const open = async (shown) => { if (await toggle(shown).getAttribute("aria-expanded") === "false") await toggle(shown).click(); };
  const progress = page.getByTestId("swarm-progress");
  const top = async (locator) => (await locator.boundingBox()).y;
  const slash = page.getByTestId("slash-menu").getByRole("option", { name: /\/swarm/ });
  const send = async (text) => {
    await input.fill(text);
    await page.getByTestId("send-button").click();
  };
  // The card of the swarm the mock holds says every task of it has finished, and nothing runs on.
  const settled = async (sent, count) => {
    await page.waitForFunction(([n, size]) => {
      if (window.swarmCommands.length !== n) return false;
      const run = window.currentSwarm();
      const shown = run && document.querySelector(`[data-swarm="${run.id}"]`);
      return run?.status === "completed" && shown?.dataset.status === "completed"
        && shown.querySelector("button[aria-expanded]").innerText.includes(`${size}/${size}`)
        && !document.querySelector('[data-testid="swarm-progress"]');
    }, [sent, count]);
    return current();
  };
  const reopen = async () => {
    await page.getByTestId("thread-list").getByRole("button", { name: /^修正 Codex 用量显示/ }).click();
    await page.locator(".breadcrumb strong").filter({ hasText: "修正 Codex 用量显示" }).waitFor();
    await page.getByTestId("thread-list").getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await page.locator(".breadcrumb strong").filter({ hasText: "完成独立桌面 UI" }).waitFor();
  };

  // The conversation already holds two swarms, each where it was started: the agent's, finished
  // and closed, under the work that called for it; the user's, failed and open with the reason,
  // between the request and the answer.
  await page.locator(".inspector-actions button").last().click();
  await page.getByTestId("inspector").waitFor({ state: "detached" });
  await cards.nth(1).waitFor();
  assert.deepEqual(await cards.evaluateAll(items => items.map(item => item.dataset.status)), ["completed", "failed"]);
  assert.match(await toggle(cards.first()).innerText(), /2\/2/);
  assert.equal(await toggle(cards.first()).getAttribute("aria-expanded"), "false");
  assert.equal(await cards.first().getByTestId("swarm-task").count(), 0);
  assert.equal(await cards.first().getByRole("button", { name: "保存为工作流" }).count(), 1);
  assert.match(await toggle(cards.last()).innerText(), /1\/3[\s\S]*失败/);
  assert.equal(await toggle(cards.last()).getAttribute("aria-expanded"), "true");
  const failed = cards.last().getByTestId("swarm-task").filter({ has: page.getByRole("img", { name: "失败" }) });
  // The icon is the state; the row does not say it again.
  assert.equal((await failed.innerText()).replace(/\s+/g, " "), "检查 Windows 安装路径 执行者 · Codex · GPT-5.6 Sol Codex 登录已过期，任务没有启动。");
  assert.equal(await cards.last().getByRole("button", { name: "重试" }).count(), 1);
  assert.ok(await top(page.getByText("/swarm 检查安装包在 Windows 和 macOS 上的兼容性")) < await top(cards.last()));
  assert.ok(await top(cards.last()) < await top(page.getByText(/^打包配置已核对/)));
  assert.equal(await progress.count(), 0, "Nothing runs: no progress line");
  await page.screenshot({ path: join(output, "cards.png") });
  await open(cards.first());
  assert.ok(await top(cards.first()) < await top(page.getByText("独立桌面体验版已就绪")), "The agent's swarm sits in its own turn");
  await toggle(cards.first()).click();

  // One word starts another. While it runs, a line above the input says how far it is and leads
  // to its card; the card sits under the request, and nothing opens beside the conversation.
  await input.fill("/swa");
  await slash.click();
  assert.equal(await input.inputValue(), "/swarm ");
  await send("/swarm 检查兼容性，交叉验证");
  await progress.waitFor();
  assert.match(await progress.innerText(), /正在处理「(调查需求|检查边界|交叉验证)」[\s\S]*\d\/3/);
  const live = await current();
  assert.equal(await toggle(live).getAttribute("aria-expanded"), "true", "A running swarm is open");
  await page.locator(".conversation-viewport").evaluate(view => { view.scrollTop = 0; });
  await progress.click();
  await page.waitForFunction((id) => {
    const view = document.querySelector(".conversation-viewport").getBoundingClientRect();
    const shown = document.querySelector(`[data-swarm="${id}"]`)?.getBoundingClientRect();
    return shown && shown.top >= view.top && shown.top < view.bottom;
  }, await live.getAttribute("data-swarm"));
  const done = await settled(1, 3);
  assert.equal(await page.getByTestId("inspector").count(), 0, "A swarm opens no panel");
  // The swarm before it keeps its own card and its own state, right above the new request.
  const earlier = cards.filter({ hasText: "检查 Windows 安装路径" });
  assert.equal(await earlier.getAttribute("data-status"), "failed");
  assert.equal(await earlier.getByRole("button", { name: "重试" }).count(), 1);
  assert.ok(await top(earlier) < await top(done));
  assert.equal(await toggle(done).getAttribute("aria-expanded"), "false", "A finished swarm closes");
  await open(done);
  const tasks = done.getByTestId("swarm-task");
  assert.equal(await tasks.count(), 3);
  assert.match(await tasks.last().innerText(), /交叉验证[\s\S]*验证者/);
  assert.equal(await tasks.last().getByRole("img", { name: "已完成" }).count(), 1);
  assert.ok(await top(page.getByText("/swarm 检查兼容性，交叉验证", { exact: true })) < await top(done));
  assert.ok(await done.evaluate(item => item.scrollWidth <= item.clientWidth + 1), "The card fits the conversation");
  await page.screenshot({ path: join(output, "tasks.png") });

  // A model for the whole swarm, and an explicit plan, are written as the command's own JSON.
  await send(`/swarm ${JSON.stringify({ goal: "审查权限", provider: "codex", model: "gpt-6.2-sol" })}`);
  const chosen = await settled(2, 3);
  await page.getByText("/swarm 审查权限", { exact: true }).waitFor();
  await open(chosen);
  // The harness and the model go by the names the rest of the app shows.
  assert.match(await chosen.getByTestId("swarm-task").last().innerText(), /验证者 · Codex · GPT-6.2 Sol/);
  const plan = {
    tasks: [{ id: "T1", part: "准备", role: "planner", prompt: "梳理入口", provider: "claude", model: "claude-sonnet-demo" },
      { id: "T3", role: "verifier", prompt: "验证入口", after: ["T1"] }],
    concurrency: 33,
  };
  await send(`/swarm ${JSON.stringify(plan)}`);
  const planned = await settled(3, 2);
  assert.deepEqual(JSON.parse((await commands())[2].prompt.slice(7)), plan);
  await open(planned);
  const steps = planned.getByTestId("swarm-task");
  assert.match(await steps.first().innerText(), /准备[\s\S]*规划者 · Claude · claude-sonnet-demo/);
  assert.match(await steps.last().innerText(), /验证者/);
  const latest = await page.evaluate(() => window.currentSwarm().id);

  // A finished swarm can be kept; one that failed says why and can be taken up again, with the
  // unsent draft left alone.
  assert.equal(await planned.getByRole("button", { name: "保存为工作流" }).count(), 1);
  assert.equal(await planned.getByRole("button", { name: "重试" }).count(), 0);
  await page.evaluate(() => {
    const run = window.currentSwarm();
    run.status = "failed";
    run.tasks[0].threadId = "new-live-child";
    Object.assign(run.tasks[1], { status: "failed", error: "需要重新验证" });
  });
  await reopen();
  const retry = planned.getByRole("button", { name: "重试" });
  await retry.waitFor();
  assert.equal(await planned.getByRole("button", { name: "保存为工作流" }).count(), 0);
  assert.equal(await toggle(planned).getAttribute("aria-expanded"), "true", "A failed swarm is open");
  assert.match(await steps.last().innerText(), /需要重新验证/);
  assert.equal(await steps.last().getByRole("img", { name: "失败" }).count(), 1);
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
  // The retried swarm is the same swarm: its card stays where it was started, above the retry.
  assert.equal(await page.evaluate(async () => (await (await import("/src/services/cleoClient.ts")).cleoClient.listSwarms("desktop-ui")).length), 5);
  assert.ok(await top(planned) < await top(page.getByText("/swarm · 重试未完成的任务", { exact: true })));

  // A worker may already exist on disk but not in the sidebar's workspace snapshot: its row opens
  // it all the same. Inside it nothing can be started.
  await page.evaluate(async () => {
    const { snapshot } = await import("/src/services/mockData.ts");
    const worker = snapshot.threads.find(thread => thread.id === "agent-sidebar-refactor");
    snapshot.threads.push({ ...worker, id: "new-live-child", routingTaskId: "planner", swarmRole: "planner", title: "新子任务" },
      { ...worker, id: "grandchild", parentId: "new-live-child", routingTaskId: "worker", swarmRole: "worker", title: "新下级任务" });
  });
  assert.equal(await page.getByTestId("thread-list").getByText("新子任务").count(), 0);
  await open(planned);
  await steps.first().click();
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
  await planned.getByRole("button", { name: "保存为工作流" }).click();
  await page.getByTestId("workflow-editor").waitFor();
  assert.equal(await page.getByTestId("workflow-state").innerText(), "未保存");

  // A slash command can be the very first turn. The new conversation lists its own swarm, not the
  // previous conversation's. A deep tree of subtasks adds no rows to the sidebar: the conversation
  // that started it counts what still runs at any depth.
  await page.evaluate(async () => {
    const { snapshot } = await import("/src/services/mockData.ts");
    const worker = snapshot.threads.find(thread => thread.id === "agent-sidebar-refactor");
    let parentId = "desktop-ui";
    for (let i = 1; i <= 16; i++) {
      const id = "nested-" + i;
      snapshot.threads.push({ ...worker, id, parentId, routingTaskId: id, title: "第 " + i + " 层", status: i === 16 ? "running" : worker.status });
      parentId = id;
    }
  });
  await page.getByTestId("new-thread").click();
  await send("/swarm 评估导航方案和测试覆盖");
  const first = await settled(5, 3);
  assert.notEqual((await commands()).at(-1).id, "desktop-ui");
  assert.equal(await cards.count(), 1);
  await open(first);
  assert.equal(await first.getByTestId("swarm-task").count(), 3);
  const sidebar = page.getByTestId("thread-list");
  await sidebar.getByRole("button", { name: /^完成独立桌面 UI（.*1 个子任务运行中/ }).waitFor();
  assert.equal(await sidebar.getByText(/^第 \d+ 层$/).count(), 0, "Subtasks are listed in their conversation, not the sidebar");

  // A worker's approval comes through its conversation's turn, as the backend forwards it: the
  // conversation's row waits on the user and opens the worker; the answer goes to the conversation.
  await sidebar.getByRole("button", { name: /^完成独立桌面 UI（/ }).click();
  await page.locator(".breadcrumb strong").filter({ hasText: "完成独立桌面 UI" }).waitFor();
  await send(`/swarm ${JSON.stringify({ tasks: [{ id: "gate", part: "提交前确认", prompt: "提交前需要审批" }] })}`);
  const waiting = page.getByRole("region", { name: "开发", exact: true })
    .getByRole("button", { name: /^完成独立桌面 UI（等待审批/ });
  // Asked before the subtask poll lists the worker, the turn's own refresh brings it in: two run now.
  await waiting.and(page.getByRole("button", { name: /2 个子任务运行中/ })).waitFor();
  await waiting.click();
  await page.locator(".breadcrumb strong").filter({ hasText: "提交前确认" }).waitFor();
  await page.getByTestId("approval-prompt").waitFor();
  await page.getByTestId("approval-once").click();
  await page.getByTestId("approval-prompt").waitFor({ state: "detached" });
  await waiting.waitFor({ state: "detached" });
  await page.waitForFunction(() => window.currentSwarm().status === "completed");
  await reopen();
  // A background stream keeps its own stop control when the main thread is used again.
  await page.getByTestId("stop-swarm").waitFor({ state: "detached" });
  await send("/swarm " + JSON.stringify({ tasks: Array.from({ length: 20 }, (_, i) => ({
    id: "slow" + i, prompt: "Slow check",
  })) }));
  await page.getByTestId("stop-swarm").waitFor();
  await send("Tell me about the project");
  await page.getByTestId("stop-button").waitFor();
  await page.getByTestId("stop-swarm").click();
  await page.getByTestId("stop-swarm").waitFor({ state: "detached" });
  await page.getByTestId("send-button").waitFor();
  assert.equal(await page.evaluate(() => window.currentSwarm().status), "cancelled");
  assert.equal((await commands()).at(-1).prompt, "Tell me about the project");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ status: "passed", background: true, swarm: true, goal: true, plan: true, nested: true, modelOverride: true, retry: true, savedDraft: true, workerApproval: true, paidModelTurns: 0 }));
} finally {
  await browser?.close();
  await server.close();
  await rm(scratch, { recursive: true, force: true });
}
