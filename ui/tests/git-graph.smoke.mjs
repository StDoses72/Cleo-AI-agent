import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "vite";
import { chromium } from "playwright";
import { installConcurrentRuns } from "./concurrent-fixture.mjs";

const ui = resolve(import.meta.dirname, "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-graph-"));
const server = await createServer({ root: ui, cacheDir: scratch, logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER });
  const page = await browser.newPage({ viewport: { width: 1360, height: 830 } });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByTestId("composer-input").waitFor();
  await installConcurrentRuns(page);
  await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    const fallback = cleoClient.sourceControl.bind(cleoClient);
    const commit = (id, subject, name) => ({
      sha: id.repeat(40), subject, parents: [], time: Date.now(), author: "Cleo",
      refs: name ? [{ type: name === "main" ? "branch" : "remote", name }] : [],
    });
    const main = commit("a", "Update the desktop window", "main");
    const extra = commit("b", "Show subtask progress above the input", "origin/feature/subtasks");
    extra.parents = [main.sha];
    const draft = commit("c", "Keep the selected task visible", "origin/task-focus");
    draft.parents = [main.sha];
    const merged = commit("d", "Merge workspace tabs");
    main.parents = [merged.sha];
    const closed = commit("e", "Alternative sidebar layout", "origin/sidebar");
    const pull = (number, state, head, title, draft = false, merge = null) =>
      ({ number, state, head, title, draft, merge, url: "https://github.com/acme/demo/pull/" + number });
    window.fetches = [];
    window.pullReads = 0;
    window.cleoDesktop = { git: () => {} };
    cleoClient.sourceControl = async (op, params) => {
      if (op === "gitHistory") return { repository: true, branch: "main", head: main.sha, cursor: null,
        commits: [...(window.fetches.length ? [extra] : []), draft, main, merged, closed] };
      if (op === "gitCommit") return { sha: params.sha, author: "Cleo", time: Date.now(), parents: [],
        message: extra.subject, files: [], totalFiles: 0 };
      if (op === "gitGraphPulls") {
        window.pullReads++;
        if (window.offline) throw new Error("offline");
        return { missingPullUrl: window.fetches.length ? undefined : "https://github.com/acme/demo/pull/42", pulls: [
          pull(42, "open", extra.sha, "Composer tasks"), pull(40, "open", draft.sha, "Task focus", true),
          pull(32, "merged", "f".repeat(40), "Workspace tabs", false, merged.sha),
          pull(29, "closed", closed.sha, "Sidebar layout"),
        ] };
      }
      if (op === "gitSync") {
        window.fetches.push(params);
        if (window.hold) await new Promise(resolve => { window.resume = resolve; });
        return { status: window.offline ? "failed" : "synced" };
      }
      return fallback(op, params);
    };
  });
  await page.locator("#inspector-tab-graph").click();
  const graph = page.getByTestId("git-graph");
  const refresh = graph.getByRole("button", { name: /同步 origin/ });
  await graph.locator('.gg-pull[data-state=open]').waitFor();
  assert.deepEqual(await graph.locator(".gg-meta .gg-pull").allTextContents(), ["#42 已打开", "#40 草稿", "#32 已合并", "#29 已关闭"]);
  assert.equal(await page.evaluate(() => window.pullReads), 1);
  assert.equal(await page.evaluate(() => window.fetches.length), 1);
  await mkdir(join(ui, "output/git-graph"), { recursive: true });
  await graph.screenshot({path: join(ui, "output/git-graph/pulls.png"), animations: "disabled"});
  await graph.getByRole("button", { name: "筛选已加载的提交" }).click();
  await graph.locator(".gg-search").fill("#42");
  assert.equal(await graph.locator(".gg-row").count(), 1);
  await graph.locator(".gg-row").first().click();
  await graph.locator(".gg-pull-link").waitFor();
  assert.equal(await graph.locator(".gg-pull-link").getAttribute("href"), "https://github.com/acme/demo/pull/42");
  await graph.locator(".gg-back").click();
  await graph.locator(".gg-search").fill("composer tasks");
  assert.equal(await graph.locator(".gg-row").count(), 1);
  await graph.locator(".gg-search").press("Escape");
  // A live tool completes while this inspector is open. Replayed updates must not refetch.
  await page.getByTestId("composer-input").fill("create PR");
  await page.getByTestId("send-button").click();
  await page.waitForFunction(() => window.runs.has("desktop-ui"));
  await page.evaluate(() => {
    const run = window.runs.get("desktop-ui");
    const item = { id: "tool", type: "tool", name: "github_create_pull_request", command: "", status: "done",
      output: "https://github.com/acme/demo/pull/43" };
    for (let i = 0; i < 2; i++) run.emit({ type: "upsert-item", item });
  });
  await page.waitForFunction(() => window.pullReads === 2);
  assert.equal(await page.evaluate(() => window.fetches.length), 2);
  assert.equal(await page.evaluate(() => window.fetches[1].pullUrl), "https://github.com/acme/demo/pull/43");
  await page.evaluate(() => { window.hold = true; window.offline = true; });
  await refresh.click();
  await page.waitForFunction(() => !!window.resume);
  assert.ok(await refresh.isDisabled());
  assert.equal(await graph.locator(".gg-row").count(), 5);
  await page.evaluate(() => window.resume());
  await graph.getByText("远端同步失败，显示本地历史。").waitFor();
  await graph.locator(".gg-row").first().waitFor();
  await graph.locator(".gg-pull").first().waitFor({ state: "detached" });
  await page.evaluate(() => { window.hold = false; window.offline = false; });
  await refresh.click();
  await graph.locator('.gg-pull[data-state=open]').waitFor();
  assert.equal(await graph.locator(".gg-warning").count(), 0);
  assert.deepEqual(errors, []);
  console.log("PASS: missing branch, PR badges, search, details, live creation, offline refresh and recovery");
} finally {
  await browser?.close();
  await server.close();
  await rm(scratch, { recursive: true, force: true });
}
