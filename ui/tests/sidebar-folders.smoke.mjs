import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";
import { snapshot } from "../src/services/mockData.ts";

// A sidebar folder's "显示更多" is forgotten when the folder is closed: reopening it shows the short
// list again, per folder, while the selected thread stays visible without unfolding everything.
// The development section's "+" is New task (#281), and delegated subtasks are reached from their conversation, whose row stands for them (#283).
const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-sidebar-"));
const server = await createServer({ root: ui, cacheDir: join(scratch, "vite"), server: { host: "127.0.0.1", port: 0 } });
const FOLDER_LIMIT = 5;
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const fixtureScript = ({ fixture, limit }) => {
    // Pad two projects past the folder limit so both show "显示更多".
    const template = fixture.threads.find(thread => thread.projectId === "cleo-agent");
    const pad = (projectId, count) => {
      for (let index = 1; index <= count; index++) fixture.threads.push({
        ...structuredClone(template), id: `${projectId}-extra-${index}`, projectId, title: `${projectId} 任务 ${index}`, items: [], changes: [], changeHistory: [],
      });
    };
    const listed = fixture.threads.filter(thread => thread.projectId === "cleo-agent" && !thread.parentId).length;
    pad("cleo-agent", limit + 3 - listed);
    pad("orbit-notes", limit + 2);
    const variant = new URLSearchParams(location.search).get("case");
    // One folder, or none: the other folders are simply not added.
    const keep = { one: ["cleo-agent"], none: [] }[variant];
    if (keep) fixture.projects = fixture.projects.filter(project => project.managed || project.space !== "productivity" || keep.includes(project.id));
    if (variant === "subtasks") {
      const child = id => fixture.threads.find(thread => thread.id === id);
      // The approval the subtask waits on, as the backend reports it: held by the conversation
      // that answers it, naming the worker that asked.
      Object.assign(child("desktop-ui"), { status: "running", pendingApprovals: [{
        id: "approval-sub", kind: "command", method: "item/commandExecution/requestApproval", threadId: "desktop-ui",
        originThreadId: "agent-sidebar-refactor",
        turnId: "turn-sub", itemId: "item-sub", command: "npm test", cwd: "", reason: "", availableDecisions: ["accept", "decline"],
        commandActions: [], permissions: null, grantRoot: null, startedAtMs: null,
      }] });
      Object.assign(child("agent-sidebar-refactor"), { status: "running" });
      Object.assign(child("agent-regression-tests"), { status: "running" });
      // A sibling that failed earlier, listed first and written to last, must not hide the live
      // approval: the row shows and opens the subtask awaiting it.
      fixture.threads.unshift({ ...structuredClone(child("agent-sidebar-refactor")), id: "agent-failed-earlier",
        routingTaskId: "task_failed_earlier", title: "早先失败的子任务", status: "attention", pendingApprovals: [],
        lastQueryAt: 9e12, items: [], changes: [], changeHistory: [] });
      fixture.threads.push({ ...structuredClone(template), id: "orphan-subtask", parentId: "gone", routingTaskId: "task_gone",
        title: "孤立的子任务", lastQueryAt: 9e12, items: [], changes: [], changeHistory: [] });
    }
    window.cleoDesktop = {
      request: async (method, params = {}) => {
        if (method === "load_workspace") return structuredClone(fixture);
        if (method === "load_memory") return { memories: fixture.memories, memoryOverview: fixture.memoryOverview };
        if (method === "load_thread") return structuredClone(fixture.threads.find(thread => thread.id === params.thread_id));
        if (method === "get_pending_questions" || method === "get_local_skills") return [];
        if (method === "get_runtime_catalog") return { defaultProductivityProvider: "codex", productivityProviders: [] };
        if (method === "get_productivity_models") return { provider: "codex", source: "sdk", models: [] };
        if (method === "get_model_settings") return { profiles: [], connections: [], activeAgent: "", activeDreamAgent: "" };
        if (method === "stream_turn") return null;
        if (method === "resolve_approval") { (window.approvalDecisions ??= []).push(params); return null; }
        throw new Error(`Unhandled fixture method: ${method}`);
      },
      confirmHealthy: async () => {}, onStreamEvent: () => () => {},
      getUpdateState: async () => ({ phase: "unsupported", currentVersion: "0.10.2" }),
      onUpdateState: () => () => {},
    };
  };
  const fixtureArgs = { fixture: snapshot, limit: FOLDER_LIMIT };
  await page.addInitScript(fixtureScript, fixtureArgs);
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByTestId("thread-list").waitFor();
  const folder = id => page.locator(`section[data-project-id="${id}"]`);
  const rows = id => folder(id).locator(".thread-row:not(.child-row)");
  const more = id => folder(id).locator(".thread-more");
  const toggle = id => folder(id).locator(".folder-group-toggle");
  const cleo = "cleo-agent", orbit = "orbit-notes";
  const cleoTotal = FOLDER_LIMIT + 3, orbitTotal = FOLDER_LIMIT + 2;

  assert.equal(await rows(cleo).count(), FOLDER_LIMIT);
  assert.equal(await more(cleo).innerText(), `显示更多（${cleoTotal - FOLDER_LIMIT}）`);
  await more(cleo).click();
  assert.equal(await rows(cleo).count(), cleoTotal);
  assert.equal(await more(cleo).count(), 0);
  await more(orbit).click();
  assert.equal(await rows(orbit).count(), orbitTotal);

  // Closing and reopening the folder returns it to the short list; the other folder keeps its own state.
  for (let round = 0; round < 2; round++) {
    await toggle(cleo).click();
    assert.equal(await toggle(cleo).getAttribute("aria-expanded"), "false");
    assert.equal(await rows(cleo).count(), 0);
    await toggle(cleo).click();
    assert.equal(await toggle(cleo).getAttribute("aria-expanded"), "true");
    assert.equal(await rows(cleo).count(), FOLDER_LIMIT, `Reopened folder kept 显示更多 (round ${round + 1})`);
    assert.equal(await more(cleo).innerText(), `显示更多（${cleoTotal - FOLDER_LIMIT}）`);
    assert.equal(await rows(orbit).count(), orbitTotal, "Closing one folder reset another folder's 显示更多");
    await more(cleo).click();
    assert.equal(await rows(cleo).count(), cleoTotal);
  }

  // Opening a thread leaves it where it is (#248); past the short list it is shown after it.
  const title = async row => (await row.locator("strong").first().innerText()).trim();
  const firstTitle = await title(rows(cleo).first());
  const lastTitle = await title(rows(cleo).last());
  await rows(cleo).last().locator(".thread-row-select").click();
  await folder(cleo).locator(".thread-row.active").waitFor();
  assert.equal(await title(rows(cleo).first()), firstTitle, "Opening a thread must not reorder its folder");
  assert.equal(await title(rows(cleo).last()), lastTitle);
  await toggle(cleo).click();
  await toggle(cleo).click();
  assert.equal(await rows(cleo).count(), FOLDER_LIMIT + 1);
  assert.equal(await title(rows(cleo).first()), firstTitle);
  assert.equal(await title(rows(cleo).last()), lastTitle);
  assert.ok((await rows(cleo).last().getAttribute("class")).includes("active"));
  assert.equal(await more(cleo).innerText(), `显示更多（${cleoTotal - FOLDER_LIMIT - 1}）`);
  // Nor does opening one in another folder.
  const orbitFirst = await title(rows(orbit).first());
  await rows(orbit).nth(2).locator(".thread-row-select").click();
  assert.equal(await title(rows(orbit).first()), orbitFirst);

  // The development section's "+" is New task (#281): no menu, an empty task where the user is,
  // like the top entry and ⌘N. A folder's own "+" starts the task in that folder.
  const sidebar = page.getByTestId("thread-list");
  const development = page.getByRole("region", { name: "开发", exact: true });
  const add = development.getByRole("button", { name: "新任务", exact: true });
  const draft = page.getByTestId("draft-row");
  const inView = () => draft.evaluate(node => {
    const box = node.getBoundingClientRect(), list = node.closest('[data-testid="thread-list"]').getBoundingClientRect();
    return box.top >= list.top && box.bottom <= list.bottom;
  });
  assert.equal(await add.getAttribute("aria-haspopup"), null);
  // Shown on hover or focus only.
  const shown = value => page.waitForFunction(value => getComputedStyle(
    document.querySelector('[data-section="section:productivity"] .sidebar-section-actions')).opacity === value, value);
  await page.mouse.move(0, 0);
  await shown("0");
  await development.locator(".sidebar-section-header").hover();
  await shown("1");
  await page.mouse.move(0, 0);
  await shown("0");
  await add.focus();
  await shown("1");
  await add.click();
  assert.equal(await page.getByRole("menu").count(), 0);
  await folder(orbit).getByTestId("draft-row").waitFor();
  assert.ok(await inView(), "The draft scrolls into view");
  for (const start of [() => page.getByTestId("new-thread").click(), () => page.keyboard.press("Control+n")]) {
    await rows(cleo).first().locator(".thread-row-select").click();
    await folder(cleo).locator(".thread-row.active").waitFor();
    await start();
    await folder(cleo).getByTestId("draft-row").waitFor();
    assert.equal(await draft.count(), 1);
  }
  await folder(orbit).locator(".folder-group-header").first().hover();
  const plus = folder(orbit).getByTestId("new-thread-in-project");
  const adjust = folder(orbit).getByTestId("adjust-project");
  const header = folder(orbit).locator(".folder-group-header").first();
  const [rowBox, adjustBox, plusBox] = await Promise.all([header, adjust, plus].map(item => item.boundingBox()));
  const gap = plusBox.x - adjustBox.x - adjustBox.width;
  assert.ok(gap >= 0 && gap <= 4, "Adjust sits immediately left of the new task button");
  assert.ok(Math.abs(rowBox.x + rowBox.width - plusBox.x - plusBox.width) <= 4, "New task stays at the far right");
  assert.equal(await header.locator(".folder-group-toggle > svg").evaluate(el => getComputedStyle(el).opacity), "1");
  await adjust.click();
  await page.getByRole("menuitem", { name: "移除项目" }).waitFor();
  await page.keyboard.press("Escape");
  await plus.click();
  await folder(orbit).getByTestId("draft-row").waitFor();

  // No folder added: the "+" starts a standalone task.
  await page.goto(`${server.resolvedUrls.local[0]}?case=none`);
  await sidebar.waitFor();
  await add.click();
  await draft.waitFor();
  assert.equal(await page.locator("section[data-project-id]").count(), 0);

  // Waiting never moves a parent out of its folder. Its row opens the child that asked.
  await page.goto(`${server.resolvedUrls.local[0]}?case=subtasks`);
  await sidebar.waitFor();
  assert.equal(await page.getByRole("region", { name: "需要你处理", exact: true }).count(), 0);
  const parent = folder(cleo).getByRole("button", { name: "完成独立桌面 UI（等待审批 · 2 个子任务运行中）", exact: true });
  await parent.waitFor();
  assert.equal(await sidebar.getByText("完成独立桌面 UI", { exact: true }).count(), 1, "Listed once");
  for (const name of ["侧栏与导航重构", "补充回归测试", "早先失败的子任务"]) assert.equal(await sidebar.getByText(name).count(), 0);
  await sidebar.getByRole("button", { name: /^孤立的子任务/ }).waitFor();
  await parent.click();
  await page.locator(".breadcrumb strong").filter({ hasText: "侧栏与导航重构" }).waitFor();
  assert.equal(await parent.getAttribute("aria-current"), "true", "The parent stands for its open subtask");
  // The approval is asked in the subtask, so it shows there.
  await page.getByTestId("approval-prompt").waitFor();
  assert.match(await page.getByTestId("approval-prompt").innerText(), /npm test/);
  // Search still finds subtasks by name.
  await page.getByTestId("open-search").click();
  await page.getByRole("combobox", { name: "搜索命令" }).fill("补充回归");
  await page.getByRole("option", { name: /补充回归测试/ }).click();
  await page.locator(".breadcrumb strong").filter({ hasText: "补充回归测试" }).waitFor();
  assert.equal(await parent.getAttribute("aria-current"), "true");
  // The worker asked, but the decision is answered through the conversation that holds it.
  await parent.click();
  await page.getByTestId("approval-prompt").waitFor();
  await page.getByTestId("approval-deny").click();
  await page.waitForFunction(() => window.approvalDecisions?.length === 1);
  assert.deepEqual(await page.evaluate(() => window.approvalDecisions),
    [{ thread_id: "desktop-ui", approval_id: "approval-sub", decision: "decline" }]);
  await page.getByTestId("approval-prompt").waitFor({ state: "detached" });
  // A stale failure in a sibling must not hijack navigation after the approval is answered.
  const original = folder(cleo).getByRole("button", { name: /^完成独立桌面 UI（运行中 · 2 个子任务运行中）/ });
  await original.click();
  await page.locator(".breadcrumb strong").filter({ hasText: "完成独立桌面 UI" }).waitFor();
  await page.close();

  // A touch screen has no hover to reveal it: the "+" is always shown there.
  const touch = await browser.newPage({ viewport: { width: 1280, height: 900 }, hasTouch: true });
  touch.on("pageerror", error => errors.push(error.message));
  await touch.addInitScript(fixtureScript, fixtureArgs);
  await touch.goto(`${server.resolvedUrls.local[0]}?case=one`);
  await touch.getByTestId("thread-list").waitFor();
  assert.equal(await touch.evaluate(() => matchMedia("(pointer: coarse)").matches), true);
  assert.equal(await touch.getByTestId("new-task-in-section").evaluate(node => getComputedStyle(node.closest(".sidebar-section-actions")).opacity), "1");
  assert.deepEqual(errors, []);
  console.log("PASS: closing a sidebar folder forgets its 显示更多 per folder; opening a thread leaves the order alone; the section \"+\" is New task; subtasks fold into their conversation");
} finally {
  await browser?.close(); await server.close();
  assert.equal(dirname(scratch), resolve(tmpdir()));
  await rm(scratch, { recursive: true, force: true });
}
