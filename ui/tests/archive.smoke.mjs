import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

// Archiving (#282) on the mock client: a conversation from its row's context menu and a project
// from its folder header both leave the sidebar at once, with an "Undo" notice; what was archived
// is listed in settings to restore or delete, and ⌘K no longer finds it. Subtasks follow their
// conversation; work that runs or waits on the user cannot be archived.
const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-archive-"));
const server = await createServer({ root: ui, cacheDir: join(scratch, "vite"), logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(server.resolvedUrls.local[0]);
  const sidebar = page.getByRole("complementary", { name: "导航" });
  const list = sidebar.getByTestId("thread-list");
  await list.waitFor();
  const row = title => list.getByRole("button", { name: new RegExp(`^${title}`) });
  const menu = page.getByRole("menu", { name: /./ }).filter({ has: page.getByRole("menuitem") });
  const toast = page.getByRole("status").filter({ hasText: "已归档" });
  // Whether ⌘K finds a conversation by name.
  const found = async query => {
    await sidebar.getByTestId("open-search").click();
    await page.getByRole("combobox", { name: /搜索/ }).fill(query);
    const results = page.getByRole("listbox");
    await results.getByRole("option").or(results.getByText("没有匹配的命令")).first().waitFor();
    const hit = await results.getByRole("group", { name: "任务", exact: true }).getByRole("option", { name: new RegExp(query) }).count();
    await page.keyboard.press("Escape");
    return hit > 0;
  };
  // Restored subtasks arrive with the next snapshot, a moment after their conversation.
  const eventually = async query => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (await found(query)) return true;
      await page.waitForTimeout(150);
    }
    return false;
  };

  // The row's context menu: archive, then the way back from the notice.
  await row("修正 Codex 用量显示").click({ button: "right" });
  await menu.waitFor();
  assert.equal(await menu.getByRole("menuitem", { name: "归档" }).evaluate(node => node === document.activeElement), true,
    "The menu takes focus on its first item");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  await row("修正 Codex 用量显示").click({ button: "right" });
  await menu.getByRole("menuitem", { name: "归档" }).click();
  await row("修正 Codex 用量显示").waitFor({ state: "detached" });
  await toast.getByRole("button", { name: "撤销" }).click();
  await row("修正 Codex 用量显示").waitFor();
  assert.equal(await toast.count(), 0, "Undo dismisses the notice");

  // Archived again, ⌘K no longer finds it.
  await row("修正 Codex 用量显示").click({ button: "right" });
  await menu.getByRole("menuitem", { name: "归档" }).click();
  await row("修正 Codex 用量显示").waitFor({ state: "detached" });
  assert.equal(await found("用量显示"), false, "Search leaves archived conversations out");

  // `/archive` puts the conversation away like the menu does, though its own turn was running
  // while the workspace was read again; a new task opens in its place.
  await row("把导出的 CSV 合并成一张表").click();
  await page.locator(".breadcrumb strong").filter({ hasText: "把导出的 CSV 合并成一张表" }).waitFor();
  await page.getByTestId("composer-input").fill("/archive");
  await page.getByTestId("send-button").click();
  await page.locator(".breadcrumb strong").filter({ hasText: "新任务" }).waitFor();
  // Once the turn is over and its lock released.
  await page.waitForFunction(async () => !(await import("/src/services/cleoClient.ts")).cleoClient.activeRuns.has("merge-exports"));
  await page.waitForTimeout(300);
  assert.equal(await row("把导出的 CSV 合并成一张表").count(), 0, "The archived conversation stays out of the sidebar");
  assert.equal(await found("CSV 合并"), false, "And out of search");

  // Work under way cannot be archived, nor can its project: the next refresh shows it running.
  const setRunning = running => page.evaluate(async running => {
    const { snapshot } = await import("/src/services/mockData.ts");
    snapshot.threads.find(thread => thread.id === "session-hub").status = running ? "running" : "attention";
  }, running);
  await setRunning(true);

  // The open conversation goes with its subtasks; the selection moves on, and undo brings it back open.
  await row("完成独立桌面 UI").click();
  await page.waitForFunction(() => document.querySelector('.thread-row-select[aria-current="true"]')?.textContent?.includes("完成独立桌面 UI"));
  assert.ok(await found("侧栏与导航重构"), "A subtask is found while its conversation is listed");
  await row("完成独立桌面 UI").click({ button: "right" });
  await menu.getByRole("menuitem", { name: "归档" }).click();
  await row("完成独立桌面 UI").waitFor({ state: "detached" });
  assert.equal(await page.locator('.thread-row-select[aria-current="true"]').count(), 1, "Another conversation opens");
  assert.equal(await found("侧栏与导航重构"), false, "A subtask is archived with its conversation");
  await toast.getByRole("button", { name: "撤销" }).click();
  await page.waitForFunction(() => document.querySelector('.thread-row-select[aria-current="true"]')?.textContent?.includes("完成独立桌面 UI"));
  assert.ok(await eventually("侧栏与导航重构"), "Undo brings the subtasks back");

  await row("统一 managed 与 native sessions").click({ button: "right" });
  assert.equal(await menu.getByRole("menuitem", { name: "归档" }).isDisabled(), true, "Running work cannot be archived");
  await page.keyboard.press("Escape");
  const archiveProject = async name => {
    const folder = list.getByRole("region", { name });
    const adjust = folder.getByTestId("adjust-project").first();
    await folder.locator(".folder-group-header").first().hover();
    await adjust.click();
    return folder.getByRole("menuitem", { name: "归档" });
  };
  assert.equal(await (await archiveProject("Cleo AI agent")).isDisabled(), true, "A project with work under way cannot be archived");
  assert.equal(await (await archiveProject("Orbit Notes")).isDisabled(), true, "Nor can one with a running workflow");

  await page.keyboard.press("Escape");

  // Settings list what was archived, to restore or delete.
  const settings = page.getByRole("dialog", { name: "设置" });
  const openArchived = async () => {
    await sidebar.getByRole("button", { name: "设置" }).click();
    await settings.getByRole("navigation").getByRole("button", { name: "已归档" }).click();
  };
  const projects = settings.getByRole("region", { name: "项目" });
  const conversations = settings.getByRole("region", { name: "任务", exact: true });
  await setRunning(false);
  await openArchived();
  assert.deepEqual(await conversations.locator(".settings-row strong").allTextContents(), ["把导出的 CSV 合并成一张表", "修正 Codex 用量显示"],
    "Only what is still archived is listed; restored subtasks are not");
  for (const title of ["把导出的 CSV 合并成一张表", "修正 Codex 用量显示"]) {
    page.once("dialog", dialog => dialog.accept());
    await conversations.getByRole("button", { name: `删除 ${title}` }).click();
    await conversations.getByRole("button", { name: `删除 ${title}` }).waitFor({ state: "detached" });
  }
  await settings.getByText("没有已归档的项目或任务。").waitFor();
  await settings.getByRole("button", { name: "关闭设置" }).click();
  assert.equal(await row("修正 Codex 用量显示").count(), 0, "A deleted conversation stays gone");

  // A subtask that once failed is history, not work under way: it does not hold its conversation.
  // Restoring the project below reads the workspace again, so the sidebar knows it by then.
  await page.evaluate(async () => {
    const { snapshot } = await import("/src/services/mockData.ts");
    snapshot.threads.find(thread => thread.id === "agent-packaging-check").status = "attention";
  });

  // A project goes with its conversations, and comes back with them.
  const cleo = list.getByRole("region", { name: "Cleo AI agent" });
  await cleo.hover();
  await (await archiveProject("Cleo AI agent")).click();
  await cleo.waitFor({ state: "detached" });
  await toast.waitFor();
  assert.equal(await row("统一 managed 与 native sessions").count(), 0, "Its conversations leave with it");
  await openArchived();
  await projects.getByText("Cleo AI agent").waitFor();
  assert.equal(await conversations.count(), 0, "Its conversations are not listed apart from it");
  await projects.getByRole("button", { name: "恢复 Cleo AI agent" }).click();
  await settings.getByText("没有已归档的项目或任务。").waitFor();
  await settings.getByRole("button", { name: "关闭设置" }).click();
  await cleo.waitFor();
  await row("完成独立桌面 UI").waitFor();
  assert.equal(await row("完成独立桌面 UI（需要查看）").count(), 0, "Old child failures stay in the conversation");
  await row("完成独立桌面 UI").click({ button: "right" });
  assert.equal(await menu.getByRole("menuitem", { name: "归档" }).isDisabled(), false, "A failed subtask does not block archiving");
  await page.keyboard.press("Escape");
  assert.deepEqual(errors, []);
  console.log("archive smoke passed");
} finally {
  await browser?.close();
  await server.close();
  await rm(scratch, { recursive: true, force: true });
}
