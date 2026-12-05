import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

// The pull request page, the issue page and the usage dashboard against the offline mock client:
// the three icons beside settings in the sidebar's footer, each opening a window of its own. The
// demo's GitHub is read as the user "doses72" over two repositories; its figures and ages are fixed.
const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-github-usage-"));
const server = await createServer({ root: ui, cacheDir: join(scratch, "vite"), logLevel: "error", server: { host: "127.0.0.1", port: 0 } });
let browser;
const failures = [];

async function check(name, run, { language = "zh-CN", width = 1280, height = 800 } = {}) {
  if (process.argv[2] && !name.includes(process.argv[2])) return;
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  try {
    await page.addInitScript((value) => localStorage.setItem("cleo-mock-ui-language", value), language);
    await page.goto(server.resolvedUrls.local[0]);
    await page.getByTestId("conversation").waitFor({ timeout: 30_000 });
    await run(page);
    assert.deepEqual(errors, []);
    console.log(`PASS: ${name}`);
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
    console.error(`FAIL: ${name}: ${error.message}`);
  } finally { await page.close(); }
}

const box = async (locator) => { const r = await locator.boundingBox(); return r && { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
const groups = (page) => page.getByTestId("github-group").evaluateAll((nodes) => nodes.map((node) => `${node.dataset.group}:${node.querySelectorAll('[data-testid="github-row"]').length}`).join(" "));
const headings = (page) => page.getByTestId("github-group").locator("h4").allInnerTexts().then((texts) => texts.map((text) => text.replace(/\s*\d+$/, "")));
const numbers = (page) => page.getByTestId("github-row").evaluateAll((nodes) => nodes.map((node) => node.textContent.match(/#\d+/)[0]).join(" "));
const title = async (page) => (await page.getByTestId("github-toolbar").locator("h2").innerText()).replace(/\s+/g, " ");
const detailOf = (page, number) => page.waitForFunction((value) => document.querySelector('[data-testid="github-detail"]')?.getAttribute("aria-label")?.startsWith(`#${value}`), number);
const choose = async (page, menu, value) => {
  if (!(await page.getByTestId(`${menu}-menu`).count())) await page.getByTestId(menu).click();
  await page.locator(`[data-testid="${menu}-menu"] [data-value="${value}"]`).click();
};

try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });

  await check("footer: settings is an icon that keeps its name, beside the three new entries", async (page) => {
    const footer = page.locator(".sidebar-footer");
    assert.equal(await footer.locator("button").count(), 4);
    assert.equal((await footer.locator("button").first().innerText()).trim(), "");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("dialog", { name: "设置", exact: true }).waitFor();
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    // The same three are reachable from the palette, for when the sidebar is hidden.
    await page.keyboard.press("ControlOrMeta+k");
    const search = page.locator(".command-palette input").first();
    await search.fill("Pull");
    await page.locator(".command-palette").getByText("Pull requests", { exact: true }).first().waitFor();
    await search.fill("Issues");
    await page.locator(".command-palette").getByText("Issues", { exact: true }).first().waitFor();
    await search.fill("用量");
    await page.locator(".command-palette").getByText("用量", { exact: true }).first().click();
    await page.getByTestId("usage-modal").waitFor();
  });

  await check("pull requests: a page of its own, open ones under what happens next", async (page) => {
    await page.getByTestId("open-pull-requests").click();
    await page.getByTestId("github-row").first().waitFor();
    assert.equal(await page.getByRole("dialog", { name: "Pull requests" }).count(), 1);
    assert.equal(await page.getByTestId("github-modal").locator("aside, nav").count(), 0);
    assert.equal(await title(page), "Cleo AI agent / Pull requests");
    assert.equal(await groups(page), "review:2 action:1 ready:1 waiting:1 draft:1");
    assert.deepEqual(await headings(page), ["需要你评审", "需要你处理", "可以合并", "等待评审", "草稿"]);
    // Merged and closed ones are plain lists, in the order chosen in the bar.
    await page.getByTestId("github-filter-merged").click();
    assert.equal(await page.getByTestId("github-group").count(), 0);
    assert.equal(await numbers(page), "#256 #258 #252 #249 #245");
    await choose(page, "github-sort", "comments");
    assert.equal(await numbers(page), "#249 #256 #258 #245 #252");
    await choose(page, "github-sort", "created");
    assert.equal(await numbers(page), "#256 #252 #258 #245 #249");
    await page.getByTestId("github-filter-open").click();
    await page.getByRole("searchbox").fill("electron");
    assert.equal(await groups(page), "review:1");
    await page.getByRole("searchbox").fill("zzzz");
    assert.match(await page.getByTestId("github-notice").innerText(), /没有匹配的结果/);
    await page.getByRole("searchbox").fill("");
    // Another repository is chosen from the toolbar; a state with nothing in it says so.
    await choose(page, "github-repository", "demo/orbit-notes");
    await page.waitForFunction(() => document.querySelector('[data-testid="github-toolbar"] h2')?.textContent?.includes("Orbit Notes"));
    await page.getByTestId("github-row").first().waitFor();
    assert.equal(await groups(page), "action:1 other:1");
    await page.getByTestId("github-filter-closed").click();
    assert.match(await page.getByTestId("github-notice").innerText(), /没有已关闭的 Pull requests/);
    await page.keyboard.press("Escape");
    await page.getByTestId("github-modal").waitFor({ state: "detached" });
  });

  await check("toolbar: close leads, the details toggle and the search trail, and nothing moves when the details open", async (page) => {
    await page.getByTestId("open-pull-requests").click();
    await page.getByTestId("github-row").first().waitFor();
    const modal = await box(page.getByTestId("github-modal"));
    const toolbar = await box(page.getByTestId("github-toolbar"));
    const close = await box(page.getByTestId("github-close"));
    const heading = await box(page.getByTestId("github-toolbar").locator("h2"));
    const toggle = page.getByTestId("github-inspector-toggle");
    const search = await box(page.locator(".github-search"));
    assert.ok(toolbar.h <= 54 && Math.abs(toolbar.y - modal.y) < 3 && Math.abs(toolbar.w - modal.w) < 4, `toolbar ${JSON.stringify(toolbar)}`);
    assert.ok(close.x - modal.x < 24 && close.x + close.w < heading.x, "the close control does not lead the toolbar");
    assert.ok(heading.x < (await box(toggle)).x && (await box(toggle)).x < search.x, "the trailing controls are out of order");
    assert.ok(modal.x + modal.w - (search.x + search.w) < 24, "the search is not at the trailing end");
    assert.equal(await toggle.isDisabled(), true, "nothing is chosen, yet the details can be toggled");
    const filter = await box(page.getByTestId("github-bar"));
    assert.ok(filter.y >= toolbar.y + toolbar.h - 1, "the filter bar overlaps the toolbar");

    const places = async () => ({ close: await box(page.getByTestId("github-close")), toggle: await box(toggle), search: await box(page.locator(".github-search")) });
    const before = await places();
    await page.getByTestId("github-row").nth(2).click();
    await page.getByTestId("github-detail").waitFor();
    assert.deepEqual(await places(), before);
    assert.equal(await page.getByTestId("github-detail").locator("header button").count(), 0, "the details carry a control of their own");
    assert.ok((await box(page.getByTestId("github-detail"))).y >= toolbar.y + toolbar.h - 1, "the details overlap the toolbar");
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByRole("button", { name: "返回列表" }).isVisible(), false, "the way back shows in a window wide enough for both");
    // Put away from the toolbar, the row stays chosen; the same control brings the details back.
    await toggle.click();
    assert.equal(await page.getByTestId("github-detail").count(), 0);
    assert.equal(await page.locator('[data-testid="github-row"][aria-pressed="true"]').count(), 1);
    await toggle.click();
    await page.getByTestId("github-detail").waitFor();
  });

  await check("issues: one issue a row, open ones until closed is asked for, narrowed by labels", async (page) => {
    await page.getByTestId("open-issues").click();
    await page.getByRole("dialog", { name: "Issues" }).waitFor();
    await page.getByTestId("github-row").first().waitFor();
    assert.equal(await title(page), "Cleo AI agent / Issues");
    assert.equal(await page.getByTestId("github-group").count(), 0);
    assert.equal(await numbers(page), "#267 #265 #263 #262 #260 #257 #254 #251 #248");
    assert.equal(await page.getByTestId("github-filter-open").getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByTestId("github-filter-merged").count(), 0);
    // A row shows what was started for its issue: the task and the pull request that closes it.
    assert.match(await page.getByTestId("github-row").filter({ hasText: "#263" }).innerText(), /完成独立桌面 UI[\s\S]*#268/);
    // Every open issue was read. Of the closed ones only the latest were: the tab counts them all, and the rest is on GitHub.
    assert.equal(await page.getByTestId("github-more").count(), 0);
    assert.match(await page.getByTestId("github-filter-open").innerText(), /9$/);
    assert.match(await page.getByTestId("github-filter-closed").innerText(), /41$/);
    await page.getByTestId("github-filter-closed").click();
    assert.equal(await numbers(page), "#253 #228 #246");
    assert.equal((await page.getByTestId("github-more").innerText()).trim(), "在 GitHub 查看全部 41 条");
    assert.equal(await page.getByTestId("github-more").getAttribute("href"), "https://github.com/demo/cleo/issues?q=is%3Aissue%20is%3Aclosed");
    await page.getByTestId("github-filter-open").click();
    // The labels menu stays open for several; Escape closes the menu and leaves the window.
    await choose(page, "github-labels", "bug");
    assert.equal(await numbers(page), "#267 #265 #262 #254 #251");
    await choose(page, "github-labels", "enhancement");
    await page.keyboard.press("Escape");
    assert.equal(await page.getByTestId("github-labels-menu").count(), 0);
    assert.equal(await page.getByTestId("github-modal").count(), 1, "Escape closed the window, not just the menu");
    assert.equal(await numbers(page), "#267 #265 #263 #262 #260 #257 #254 #251");
    assert.equal(await page.getByTestId("github-label-chip").count(), 2);
    await page.getByRole("button", { name: "移除 bug" }).click();
    assert.equal(await numbers(page), "#263 #260 #257");
    // Another repository starts with no labels chosen.
    await choose(page, "github-repository", "demo/orbit-notes");
    await page.waitForFunction(() => document.querySelector('[data-testid="github-row"]')?.textContent?.includes("#40"));
    assert.equal(await page.getByTestId("github-label-chip").count(), 0);
    assert.equal(await numbers(page), "#40");
    assert.match(await page.getByTestId("github-row").innerText(), /运行中/);
  });

  await check("scrolling takes the filter bar away; the toolbar stays and draws its edge", async (page) => {
    await page.getByTestId("open-issues").click();
    await page.getByTestId("github-row").first().waitFor();
    const scroll = page.getByTestId("github-scroll");
    const room = await scroll.evaluate((element) => element.scrollHeight - element.clientHeight);
    assert.ok(room > 80, `only ${room}px to scroll`);
    const toolbar = await box(page.getByTestId("github-toolbar"));
    const edged = () => page.getByTestId("github-toolbar").evaluate((element) => element.classList.contains("edged"));
    assert.equal(await edged(), false);
    await scroll.evaluate((element) => { element.scrollTop = 120; });
    await page.waitForFunction(() => document.querySelector('[data-testid="github-toolbar"]')?.classList.contains("edged"));
    const bar = await box(page.getByTestId("github-bar"));
    const area = await box(scroll);
    assert.ok(bar.y + bar.h <= area.y + 1, "the filter bar is still in view after scrolling");
    assert.deepEqual(await box(page.getByTestId("github-toolbar")), toolbar);
  }, { height: 560 });

  await check("an issue is handed to a new task, and leads to its pull request, its task and back", async (page) => {
    await page.getByTestId("open-issues").click();
    await page.getByTestId("github-row").filter({ hasText: "#263" }).click();
    await detailOf(page, 263);
    await page.getByTestId("github-linked-pull").click();
    await page.getByRole("dialog", { name: "Pull requests" }).waitFor();
    await detailOf(page, 268);
    assert.equal(await page.getByTestId("github-row").filter({ hasText: "#268" }).getAttribute("aria-pressed"), "true");
    await page.getByTestId("github-linked-issue").click();
    await page.getByRole("dialog", { name: "Issues" }).waitFor();
    await detailOf(page, 263);
    // A closed issue and the merged pull request that closed it: each page turns to the state the item is in.
    await page.getByTestId("github-filter-closed").click();
    await page.getByTestId("github-row").filter({ hasText: "#253" }).click();
    await page.getByTestId("github-linked-pull").click();
    await detailOf(page, 256);
    assert.equal(await page.getByTestId("github-filter-merged").getAttribute("aria-pressed"), "true");
    await page.getByTestId("github-linked-issue").click();
    await detailOf(page, 253);
    assert.equal(await page.getByTestId("github-filter-closed").getAttribute("aria-pressed"), "true");
    await page.getByTestId("github-filter-open").click();
    // The task behind an issue is one click from its details.
    await page.getByTestId("github-row").filter({ hasText: "#265" }).click();
    await page.getByTestId("github-detail").waitFor();
    assert.match(await page.getByTestId("github-open-task").innerText(), /统一 managed 与 native sessions[\s\S]*需要查看/);
    await page.getByTestId("github-open-task").click();
    await page.getByTestId("github-modal").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector(".thread-row.active")?.textContent?.includes("统一 managed"));
    // A new task starts in the issue's project with its first message written.
    await page.getByTestId("open-issues").click();
    await page.getByTestId("github-row").filter({ hasText: "#267" }).click();
    await page.getByTestId("github-start-task").click();
    await page.getByTestId("github-modal").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector('.composer [data-testid="composer-input"]')?.value.includes("#267"));
    assert.match(await page.locator('.composer [data-testid="composer-input"]').inputValue(),
      /处理 Issue #267：窄窗口下设置弹窗的导航被截断\nhttps:\/\/github\.com\/demo\/cleo\/issues\/267/);
    // Sending it makes the conversation it starts the issue's task; an issue nothing was sent for has none.
    await page.getByTestId("send-button").click();
    const sent = page.locator(".timeline").getByText("处理 Issue #267：窄窗口下设置弹窗的导航被截断");
    await sent.first().waitFor();
    // From another conversation, the issue leads back to the one that was started for it.
    await page.locator(".thread-row-select", { hasText: "完成独立桌面 UI" }).click();
    await sent.first().waitFor({ state: "detached" });
    await page.getByTestId("open-issues").click();
    await page.getByTestId("github-row").filter({ hasText: "#267" }).click();
    await page.getByTestId("github-open-task").click();
    await page.getByTestId("github-modal").waitFor({ state: "detached" });
    await sent.first().waitFor();
    await page.getByTestId("open-issues").click();
    await page.getByTestId("github-row").filter({ hasText: "#262" }).click();
    await page.getByTestId("github-detail").waitFor();
    assert.equal(await page.getByTestId("github-open-task").count(), 0);
  });

  await check("usage: plan limits, then one period against the one before it", async (page) => {
    await page.getByTestId("open-usage").click();
    await page.getByTestId("usage-chart").waitFor();
    assert.equal(await page.getByTestId("usage-quota").locator(".usage-card").count(), 2);
    assert.equal(await page.getByTestId("usage-quota").getByRole("meter").count(), 4);
    assert.equal(await page.getByTestId("usage-share-row").count(), 5);
    assert.equal(await page.getByTestId("usage-models").locator(".usage-slice").count(), 5);
    assert.equal(await page.locator(".usage-plot .usage-line").count(), 2);
    assert.equal(await page.getByTestId("usage-tasks").locator("li").count(), 6);
    const tokens = () => page.getByTestId("usage-tile-tokens").locator("strong").innerText();
    const month = await tokens();
    // Pointing at a day reads out both periods and the day's sources; the arrow keys step through days.
    const plot = await page.locator(".usage-plot").boundingBox();
    await page.mouse.move(plot.x + plot.width * 0.62, plot.y + 80);
    await page.getByTestId("usage-tooltip").waitFor();
    assert.match(await page.getByTestId("usage-tooltip").innerText(), /本期/);
    assert.equal(await page.getByTestId("usage-tooltip").locator(".usage-tooltip-sources > div").count(), 3);
    const day = await page.getByTestId("usage-tooltip").locator("span").first().innerText();
    await page.locator(".usage-plot").focus();
    await page.keyboard.press("ArrowLeft");
    assert.notEqual(await page.getByTestId("usage-tooltip").locator("span").first().innerText(), day);
    // Pointing at a model's row puts its share in the middle of the ring.
    const label = page.getByTestId("usage-ring-label");
    assert.match(await label.innerText(), /M\s*Token/);
    const row = page.getByTestId("usage-share-row").nth(1);
    await row.scrollIntoViewIfNeeded();
    await row.hover();
    assert.match(await label.locator("strong").innerText(), /^\d+(\.\d)?%$/);
    assert.equal(await label.locator("span").innerText(), await row.locator("b").first().innerText());
    assert.equal(await page.locator('.usage-slice[data-dim="true"]').count(), 4);
    await page.mouse.move(5, 5);
    // The table gives the chart's figures as text.
    await page.getByTestId("usage-table-toggle").click();
    assert.equal(await page.getByTestId("usage-day-table").locator("tbody tr").count(), 30);
    await page.getByTestId("usage-table-toggle").click();
    await page.locator(".usage-plot svg").waitFor();
    // The period scopes the figures under it, and the demo's figures are the same on every reading.
    await page.getByTestId("usage-range-7").click();
    await page.waitForFunction(() => document.querySelector(".usage-plot")?.getAttribute("data-points") === "7");
    assert.notEqual(await tokens(), month);
    await page.getByTestId("usage-range-30").click();
    await page.waitForFunction(() => document.querySelector(".usage-plot")?.getAttribute("data-points") === "30");
    assert.equal(await tokens(), month);
    // A task whose conversation still exists opens it.
    const task = page.getByTestId("usage-task").first();
    const name = await task.locator("b").innerText();
    await task.click();
    await page.getByTestId("usage-modal").waitFor({ state: "detached" });
    await page.waitForFunction((value) => document.querySelector(".thread-row.active")?.textContent?.includes(value), name);
  });

  await check("English: section names, states, labels and orders follow the interface language", async (page) => {
    await page.getByTestId("open-pull-requests").click();
    await page.getByTestId("github-row").first().waitFor();
    assert.deepEqual(await headings(page), ["Needs your review", "Needs your action", "Ready to merge", "Waiting for review", "Draft"]);
    await page.keyboard.press("Escape");
    await page.getByTestId("open-issues").click();
    await page.getByTestId("github-row").first().waitFor();
    assert.match(await page.getByTestId("github-bar").innerText(), /Open\s*9[\s\S]*Closed\s*41[\s\S]*Labels[\s\S]*Recently updated/);
    await page.keyboard.press("Escape");
    await page.getByTestId("open-usage").click();
    await page.getByTestId("usage-chart").waitFor();
    assert.match(await page.getByTestId("usage-modal").innerText(), /Plan limits[\s\S]*vs previous 30 days[\s\S]*Tokens per day/);
  }, { language: "en" });

  // The sidebar is hidden this narrow, so the windows are opened from the palette.
  await check("375px wide: the windows stay inside, and the details take the list's place with a way back", async (page) => {
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const open = async (name) => {
      await page.keyboard.press("ControlOrMeta+k");
      await page.locator(".command-palette input").first().fill(name);
      await page.locator(".command-palette").getByText(name, { exact: true }).first().click();
    };
    await open("Issues");
    await page.getByTestId("github-row").first().waitFor();
    const modal = await box(page.getByTestId("github-modal"));
    assert.ok(modal.x >= 0 && modal.x + modal.w <= 375, `the window is ${modal.w}px wide at x=${modal.x}`);
    assert.equal(await overflow(), 0);
    assert.equal(await page.getByTestId("github-scroll").evaluate((element) => element.scrollWidth - element.clientWidth), 0, "the page scrolls sideways");
    await page.getByTestId("github-row").first().click();
    await page.getByTestId("github-detail").waitFor();
    assert.equal(await page.getByTestId("github-inspector-toggle").isVisible(), false, "the details toggle shows where the details take the list's place");
    await page.getByRole("button", { name: "返回列表" }).click();
    await page.getByTestId("github-row").first().waitFor();
    assert.equal(await page.getByTestId("github-detail").count(), 0);
    await page.keyboard.press("Escape");
    await page.getByTestId("github-modal").waitFor({ state: "detached" });
    await open("用量");
    await page.getByTestId("usage-chart").waitFor();
    const usage = await box(page.getByTestId("usage-modal"));
    assert.ok(usage.x >= 0 && usage.x + usage.w <= 375, `the dashboard is ${usage.w}px wide at x=${usage.x}`);
    assert.equal(await overflow(), 0);
    assert.equal(await page.locator(".usage-scroll").evaluate((element) => element.scrollWidth - element.clientWidth), 0, "the dashboard scrolls sideways");
  }, { width: 375, height: 720 });

  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await server.close();
  assert.equal(dirname(scratch), resolve(tmpdir()));
  await rm(scratch, { recursive: true, force: true });
}
