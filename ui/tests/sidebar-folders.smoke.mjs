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
// The development section's "+" asks where a new task goes once folders are added (#281), and
// delegated subtasks are reached from their conversation, whose row stands for them (#283).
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
    // Threads that need the user are listed at the top, not in their folder; delegated subtasks
    // are not listed at all.
    const settled = projectId => fixture.threads.filter(thread => thread.projectId === projectId && !thread.parentId
      && thread.status !== "attention" && thread.status !== "running" && !thread.waitingFor).length;
    pad("cleo-agent", limit + 3 - settled("cleo-agent"));
    pad("orbit-notes", limit + 2);
    const variant = new URLSearchParams(location.search).get("case");
    // One folder, or none: the other folders are simply not added.
    const keep = { one: ["cleo-agent"], none: [] }[variant];
    if (keep) fixture.projects = fixture.projects.filter(project => project.managed || project.space !== "productivity" || keep.includes(project.id));
    if (variant === "subtasks") {
      const child = id => fixture.threads.find(thread => thread.id === id);
      // The approval the subtask waits on, as the backend reports it with the thread.
      Object.assign(child("agent-sidebar-refactor"), { status: "running", pendingApprovals: [{
        id: "approval-sub", kind: "command", method: "item/commandExecution/requestApproval", threadId: "agent-sidebar-refactor",
        turnId: "turn-sub", itemId: "item-sub", command: "npm test", cwd: "", reason: "", availableDecisions: ["accept", "decline"],
        commandActions: [], permissions: null, grantRoot: null, startedAtMs: null,
      }] });
      Object.assign(child("agent-regression-tests"), { status: "running" });
      fixture.threads.push({ ...structuredClone(template), id: "orphan-subtask", parentId: "gone", routingTaskId: "task_gone",
        title: "孤立的子任务", lastQueryAt: 9e12, items: [], changes: [], changeHistory: [] });
    }
    window.cleoDesktop = {
      request: async (method, params = {}) => {
        if (method === "load_workspace") return structuredClone(fixture);
        if (method === "load_memory") return { memories: fixture.memories, memoryOverview: fixture.memoryOverview };
        if (method === "load_thread") return structuredClone(fixture.threads.find(thread => thread.id === params.thread_id));
        if (method === "get_pending_questions" || method === "get_local_skills") return [];
        if (method === "get_runtime_catalog") return { nonProductivityProfiles: [], defaultNonProductivityProfile: "", defaultProductivityProvider: "codex", productivityProviders: [] };
        if (method === "get_productivity_models") return { provider: "codex", source: "sdk", models: [] };
        if (method === "get_model_settings") return { profiles: [], connections: [], activeAgent: "", activeDreamAgent: "" };
        if (method === "get_agent_instructions") return { content: "", path: "AGENTS.md", exists: false };
        if (method === "stream_turn") return null;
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

  // The development section's "+" with folders: a pop-up menu, the project in use first and checked,
  // reachable from the keyboard. The draft lands where it was asked for, in view.
  const sidebar = page.getByTestId("thread-list");
  const add = page.getByTestId("new-task-in-section");
  const where = page.getByRole("menu", { name: "新任务" });
  const choices = where.getByRole("menuitemradio");
  const draft = page.getByTestId("draft-row");
  const inView = () => draft.evaluate(node => {
    const box = node.getBoundingClientRect(), list = node.closest('[data-testid="thread-list"]').getBoundingClientRect();
    return box.top >= list.top && box.bottom <= list.bottom;
  });
  assert.equal(await add.getAttribute("aria-haspopup"), "menu");
  await add.focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await choices.allInnerTexts(), ["Orbit Notes", "Cleo AI agent", "独立任务"]);
  assert.equal(await choices.first().getAttribute("aria-checked"), "true");
  assert.equal(await where.locator('[aria-checked="true"]').count(), 1);
  assert.equal(await choices.first().evaluate(node => node === document.activeElement), true);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await where.waitFor({ state: "detached" });
  await folder(cleo).getByTestId("draft-row").waitFor();
  assert.ok(await inView(), "The draft scrolls into view");
  await add.click();
  assert.deepEqual(await choices.allInnerTexts(), ["Cleo AI agent", "Orbit Notes", "独立任务"]);
  await page.keyboard.press("Escape");
  await where.waitFor({ state: "detached" });
  assert.equal(await add.evaluate(node => node === document.activeElement), true, "Escape hands focus back to the \"+\"");
  await add.click();
  await choices.filter({ hasText: "独立任务" }).click();
  await draft.waitFor();
  assert.equal(await page.locator("section[data-project-id]").getByTestId("draft-row").count(), 0, "A standalone draft sits outside every folder");
  assert.ok(await inView());
  // A folder's own "+" still starts the task there, without asking.
  await folder(orbit).getByTestId("new-thread-in-project").click();
  await folder(orbit).getByTestId("draft-row").waitFor();
  assert.equal(await where.count(), 0);

  // One folder: the menu still asks, with standalone beside it. No folder: the "+" starts a standalone task.
  for (const [variant, expected] of [["one", ["Cleo AI agent", "独立任务"]], ["none", null]]) {
    await page.goto(`${server.resolvedUrls.local[0]}?case=${variant}`);
    await sidebar.waitFor();
    if (expected) {
      await add.click();
      assert.deepEqual([...await choices.allInnerTexts()].sort(), [...expected].sort());
      await choices.filter({ hasText: "Cleo AI agent" }).click();
      await folder(cleo).getByTestId("draft-row").waitFor();
    } else {
      assert.equal(await add.getAttribute("aria-haspopup"), null);
      await add.click();
      await draft.waitFor();
      assert.equal(await where.count(), 0);
      assert.equal(await page.locator("section[data-project-id]").count(), 0);
    }
  }

  // Delegated subtasks: only their conversation is listed. One waiting on the user brings it to
  // "Needs you" with the subtask's state and a count of what runs; the row opens that subtask.
  await page.goto(`${server.resolvedUrls.local[0]}?case=subtasks`);
  await sidebar.waitFor();
  const needsYou = page.getByRole("region", { name: "需要你处理", exact: true });
  const parent = needsYou.getByRole("button", { name: "完成独立桌面 UI（等待审批 · 2 个子任务运行中）", exact: true });
  await parent.waitFor();
  assert.equal(await folder(cleo).getByText("完成独立桌面 UI", { exact: true }).count(), 0, "Listed once");
  for (const name of ["侧栏与导航重构", "补充回归测试"]) assert.equal(await sidebar.getByText(name).count(), 0);
  await sidebar.getByRole("button", { name: /^孤立的子任务/ }).waitFor();
  await parent.click();
  await page.locator(".breadcrumb strong").filter({ hasText: "侧栏与导航重构" }).waitFor();
  assert.equal(await parent.getAttribute("aria-current"), "true", "The parent stands for its open subtask");
  // Search still finds subtasks by name.
  await page.getByTestId("open-search").click();
  await page.getByRole("combobox", { name: "搜索命令" }).fill("补充回归");
  await page.getByRole("option", { name: /补充回归测试/ }).click();
  await page.locator(".breadcrumb strong").filter({ hasText: "补充回归测试" }).waitFor();
  assert.equal(await parent.getAttribute("aria-current"), "true");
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
  console.log("PASS: closing a sidebar folder forgets its 显示更多 per folder; opening a thread leaves the order alone; the section \"+\" asks where; subtasks fold into their conversation");
} finally {
  await browser?.close(); await server.close();
  assert.equal(dirname(scratch), resolve(tmpdir()));
  await rm(scratch, { recursive: true, force: true });
}
