import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-uiux-"));
const server = await createServer({ root: ui, cacheDir: join(scratch, "vite"),
  server: { host: "127.0.0.1", port: 0 } });
let browser;
const failures = [];

async function check(name, run) {
  if (process.argv[2] && !name.includes(process.argv[2])) return;
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(6000);
  try {
    await page.goto(server.resolvedUrls.local[0]);
    await page.getByTestId("composer-input").waitFor();
    await run(page);
    console.log(`PASS: ${name}`);
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
    console.error(`FAIL: ${name}: ${error.message}`);
  } finally { await page.close(); }
}

try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  await check("connections: existing login is detected without a manual check or a new login", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.checkModelConnection.bind(cleoClient);
      window.probeCalls = []; window.loginCalls = 0;
      cleoClient.checkModelConnection = async value => { window.probeCalls.push(value); return original(value); };
      cleoClient.startSubscriptionLogin = async () => { window.loginCalls++; throw new Error("login should be explicit"); };
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "新增连接", exact: true }).first().click();
    await page.getByRole("tab", { name: "账号登录", exact: true }).click();
    await page.getByRole("button", { name: /Claude Code$/ }).click();
    await page.locator(".ms-check-models input").first().waitFor();
    assert(await page.evaluate(() => window.probeCalls.some(value => value.backend === "claude_code")));
    assert.equal(await page.evaluate(() => window.loginCalls), 0);
    await page.getByRole("button", { name: "添加连接", exact: true }).click();
    await page.getByRole("heading", { name: "模型连接", exact: true }).waitFor();
    await page.locator(".ms-connections").getByText("Claude Code · 个人账号", { exact: true }).waitFor();
  });
  await check("connections: details check automatically and offer retry only on failure", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      window.failProbe = true; window.probeCount = 0;
      cleoClient.checkModelConnection = async () => {
        window.probeCount++;
        if (window.failProbe) throw new Error("connection unavailable");
        return { status: "connected", models: ["default"] };
      };
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "管理 Codex · 个人", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "连接详情", exact: true });
    await dialog.getByRole("alert").filter({ hasText: "connection unavailable" }).waitFor();
    const calls = await page.evaluate(() => window.probeCount);
    await dialog.getByLabel("连接名称", { exact: true }).fill("edited draft");
    assert.equal(await page.evaluate(() => window.probeCount), calls);
    await page.evaluate(() => { window.failProbe = false; });
    await dialog.getByRole("button", { name: "重试检查", exact: true }).click();
    await dialog.getByText("客户端检查通过", { exact: true }).waitFor();
    assert.equal(await dialog.getByLabel("连接名称", { exact: true }).inputValue(), "edited draft");
    assert.equal(await dialog.getByRole("button", { name: "重试检查", exact: true }).count(), 0);
  });
  await check("connections: choosing a default model takes one selection", async page => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "切换模型", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "选择对话默认模型", exact: true });
    await dialog.getByRole("radio", { name: /GPT-6 Astra/ }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.locator(".ms-summary").getByText("GPT-6 Astra", { exact: true }).waitFor();
  });
  await check("connections: changing provider rejects late catalog results and preserves model choices", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      window.probeCount = 0;
      cleoClient.checkModelConnection = value => {
        window.probeCount++;
        return value.backend === "claude_code" ? new Promise(resolve => { window.finishOldProbe = resolve; })
          : Promise.resolve({ status: "connected", models: ["gemini-a", "gemini-b"] });
      };
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "新增连接", exact: true }).first().click();
    await page.getByRole("tab", { name: "账号登录", exact: true }).click();
    await page.getByRole("button", { name: /Claude Code$/ }).click();
    await page.waitForFunction(() => window.finishOldProbe);
    await page.getByRole("button", { name: /Gemini CLI$/ }).click();
    await page.getByRole("checkbox", { name: "gemini-b", exact: true }).check();
    await page.evaluate(() => window.finishOldProbe({ status: "connected", models: ["obsolete-claude"] }));
    assert.equal(await page.getByRole("checkbox", { name: "obsolete-claude", exact: true }).count(), 0);
    const calls = await page.evaluate(() => window.probeCount);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    assert.equal(await page.evaluate(() => window.probeCount), calls);
    assert.equal(await page.getByRole("checkbox", { name: "gemini-b", exact: true }).isChecked(), true);
  });
  await check("connections: a missing client offers installation directly", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      cleoClient.checkModelConnection = async () => { throw new Error("未找到 claude。请安装客户端或指定路径。"); };
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "新增连接", exact: true }).first().click();
    await page.getByRole("tab", { name: "账号登录", exact: true }).click();
    await page.getByRole("button", { name: /Claude Code$/ }).click();
    await page.getByRole("alert").filter({ hasText: "未找到 claude" }).waitFor();
    assert.equal(await page.getByRole("link", { name: "安装官方客户端", exact: true }).isVisible(), true);
  });
  await check("connections: failed selection retains the actual default and can be retried", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.selectChatModel.bind(cleoClient);
      window.rejectModelChange = true;
      cleoClient.selectChatModel = async (...args) => {
        if (window.rejectModelChange) throw new Error("model change unavailable");
        return original(...args);
      };
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "切换模型", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "选择对话默认模型", exact: true });
    await dialog.getByRole("radio", { name: /GPT-6 Astra/ }).click();
    await dialog.getByRole("alert").filter({ hasText: "model change unavailable" }).waitFor();
    assert.equal(await dialog.getByRole("radio", { name: "deepseek-v4-flash", exact: true }).getAttribute("aria-checked"), "true");
    assert.equal(await dialog.getByRole("radio", { name: /GPT-6 Astra/ }).getAttribute("aria-checked"), "false");
    await page.evaluate(() => { window.rejectModelChange = false; });
    await dialog.getByRole("radio", { name: /GPT-6 Astra/ }).click();
    await dialog.waitFor({ state: "hidden" });
  });
  await check("memory controls: the Dream Agent model and automatic consolidation share one page", async page => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "记忆整理", exact: true }).click();
    await page.getByRole("heading", { name: "记忆整理", exact: true }).waitFor();
    await page.getByRole("radio", { name: /跟随对话/ }).waitFor();
    const automatic = page.getByRole("checkbox", { name: "后台记忆整理", exact: true });
    const optional = page.getByText("可选记忆来源", { exact: true });
    assert.ok((await page.getByRole("radio", { name: /跟随对话/ }).boundingBox()).y < (await automatic.boundingBox()).y,
      "the model choice comes before the schedule that uses it");
    assert.equal(await page.getByLabel("来源标识", { exact: true }).isVisible(), false);
    assert.ok((await automatic.boundingBox()).y < (await optional.boundingBox()).y);
    await optional.click();
    await page.getByLabel("来源标识", { exact: true }).fill("draft-source");
    await optional.click();
    assert.equal(await page.getByLabel("来源标识", { exact: true }).isVisible(), false);
    await optional.click();
    assert.equal(await page.getByLabel("来源标识", { exact: true }).inputValue(), "draft-source");
    await optional.click();
    if (process.env.CLEO_TEST_SCREENSHOT) await page.screenshot({ path: process.env.CLEO_TEST_SCREENSHOT });
    await automatic.check();
    await page.getByRole("spinbutton", { name: "整理间隔（分钟）" }).fill("12");
    await page.getByRole("spinbutton", { name: "待整理会话数" }).fill("3");
    await page.getByRole("button", { name: "保存后台设置", exact: true }).click();
    await page.getByText("后台整理设置已保存", { exact: true }).waitFor();
    await page.getByRole("button", { name: "外观", exact: true }).click();
    await page.getByRole("button", { name: "记忆整理", exact: true }).click();
    assert.equal(await automatic.isChecked(), true);
    assert.equal(await page.getByRole("spinbutton", { name: "整理间隔（分钟）" }).inputValue(), "12");
    await automatic.uncheck();
    await page.getByRole("button", { name: "保存后台设置", exact: true }).click();
    await page.getByText("后台整理设置已保存", { exact: true }).waitFor();
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    await page.getByTestId("memory-nav-pending").click();
    assert.equal(await page.getByTestId("memory-review-list").locator("article").count(), 2);
    assert.equal(await page.getByTestId("memory-review-confirm").count(), 0);
    assert.equal(await page.getByRole("button", { name: "本次忽略", exact: true }).count(), 0);
    await page.evaluate(async () => { (await import("/electron/i18n.mjs")).setLanguage("en"); });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Memory consolidation", exact: true }).click();
    await page.getByRole("heading", { name: "Memory consolidation", exact: true }).waitFor();
    await page.getByRole("checkbox", { name: "Background memory consolidation", exact: true }).waitFor();
    await page.getByText("Optional memory sources", { exact: true }).waitFor();
    assert.equal(await page.getByRole("region", { name: "Memory sources", exact: true }).isVisible(), false);
  });
  await check("projects: an existing general task can join a project and stays open", async page => {
    await page.getByRole("button", { name: /^把导出的 CSV 合并成一张表/ }).click();
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByTestId("move-thread").click();
    const dialog = page.getByTestId("move-thread-dialog");
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("radio").count(), 2);
    assert.match(await dialog.getByTestId("move-thread-directory").innerText(), /工作目录/);
    const crumbBefore = await page.locator(".breadcrumb-project").innerText();
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(await page.locator(".breadcrumb-project").innerText(), crumbBefore);
    assert.equal(await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      return (await cleoClient.loadWorkspace()).threads.find(thread => thread.id === "merge-exports").projectId;
    }), "productivity:general");
    await page.getByRole("button", { name: "更多", exact: true }).click();
    await page.getByTestId("move-thread").click();
    await page.getByTestId("move-thread-dialog").getByRole("radio", { name: /Cleo AI agent/ }).check();
    await page.getByTestId("move-thread-confirm").click();
    await page.getByTestId("move-thread-dialog").waitFor({ state: "detached" });
    await page.getByText("已加入项目：Cleo AI agent", { exact: true }).waitFor();
    assert.equal(await page.locator(".breadcrumb-project").innerText(), "Cleo AI agent");
    assert.equal(await page.locator(".breadcrumb strong").innerText(), "把导出的 CSV 合并成一张表");
    assert.equal(await page.getByTestId("thread-list").locator(".thread-row.active strong").innerText(), "把导出的 CSV 合并成一张表");
    assert.equal(await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const workspace = await cleoClient.loadWorkspace();
      return workspace.threads.find(thread => thread.id === "merge-exports").projectId;
    }), "cleo-agent");
  });
  await check("information: memory filtering does not claim the queue is empty", async page => {
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    await page.getByTestId("memory-nav-pending").click();
    await page.getByLabel("搜索待整理会话", { exact: true }).fill("no-matching-conversation");
    await page.getByText("没有匹配的对话", { exact: true }).waitFor();
    assert.equal(await page.getByText("没有待整理会话", { exact: true }).count(), 0);
    await page.getByLabel("搜索待整理会话", { exact: true }).fill("");
    assert.equal(await page.getByTestId("memory-review-list").locator("article").count(), 2);
  });
  await check("recovery: failed memory sources offer a consolidation retry that pending ones do not", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.reviewMemorySource.bind(cleoClient);
      window.reviewCalls = [];
      cleoClient.reviewMemorySource = async (source, action) => {
        window.reviewCalls.push([source.id, action]);
        if (window.reviewCalls.length === 1) throw new Error("provider still offline");
        return original(source, action);
      };
    });
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    await page.getByTestId("memory-nav-pending").click();
    const list = page.getByTestId("memory-review-list");
    assert.equal(await list.locator("article").count(), 2);
    assert.equal(await list.locator("article[data-status='pending'] [data-testid='memory-review-retry']").count(), 0);
    const retry = list.locator("article[data-status='failed'] [data-testid='memory-review-retry']");
    assert.equal(await retry.count(), 1);
    await retry.click();
    await list.getByRole("alert").getByText("provider still offline", { exact: true }).waitFor();
    assert.equal(await list.locator("article").count(), 2);
    await retry.click();
    await list.locator("[data-testid='memory-review-retry'][aria-busy='true']").waitFor();
    await retry.dispatchEvent("click");  // A repeated click while in flight must not start a second review.
    await list.locator("article[data-status='failed']").waitFor({ state: "detached" });
    assert.equal(await list.locator("article").count(), 1);
    assert.deepEqual(await page.evaluate(() => window.reviewCalls),
      [["non_productivity:general:product-tone", "consolidate"], ["non_productivity:general:product-tone", "consolidate"]]);
  });
  await check("memory: edit one preference and require a separate confirmation to remove it", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const edit = cleoClient.editPreference.bind(cleoClient);
      window.preferenceChanges = [];
      cleoClient.editPreference = async change => {
        window.preferenceChanges.push(change);
        if (window.preferenceChanges.length === 1) throw new Error("Memory changed");
        return edit(change);
      };
    });
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    const ledger = page.getByTestId("memory-ledger");
    await ledger.locator(".memory-entry-toggle").filter({ hasText: "修改后列出变更文件" }).click();
    await ledger.getByText("项目记忆变更记录").waitFor();
    await ledger.getByRole("button", { name: "编辑偏好" }).click();
    const draft = ledger.getByRole("textbox");
    const original = await draft.inputValue();
    const save = ledger.getByRole("button", { name: "保存", exact: true });
    await draft.fill("  ");
    assert.equal(await save.isDisabled(), true);
    await draft.fill("摘要\n- 新条目");
    assert.equal(await save.isDisabled(), true);
    await draft.fill("只列出测试结果。");
    await save.click();
    await ledger.getByRole("alert").filter({ hasText: "Memory changed" }).waitFor();
    assert.equal(await draft.inputValue(), "只列出测试结果。");
    await save.click();
    await ledger.getByText("只列出测试结果。", { exact: true }).waitFor();
    if (!await ledger.getByRole("button", { name: "移除偏好" }).count()) {
      await ledger.locator(".memory-entry-toggle").filter({ hasText: "只列出测试结果。" }).click();
    }
    await ledger.getByRole("button", { name: "移除偏好" }).click();
    await ledger.getByRole("button", { name: "取消" }).click();
    assert.equal(await page.evaluate(() => window.preferenceChanges.length), 2);
    await ledger.getByRole("button", { name: "移除偏好" }).click();
    await ledger.getByRole("button", { name: "确认移除" }).click();
    await ledger.getByText("只列出测试结果。").waitFor({ state: "detached" });
    const scope = { space: "productivity", project: "Cleo-AI-agent" };
    assert.deepEqual(await page.evaluate(() => window.preferenceChanges.slice(1)), [
      { ...scope, original, replacement: "只列出测试结果。" },
      { ...scope, original: "只列出测试结果。", replacement: null },
    ]);
  });
  await check("information: open memory details follow source revisions and reject stale reads", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const baseline = await cleoClient.loadWorkspace();
      const source = baseline.memoryOverview.review_sources[0];
      let first = true;
      cleoClient.getMemoryReviewDetails = async value => {
        const details = { id: value.id, source_version: value.source_version, event_count: 1,
          events: [{ id: "event", type: "human", content: "Latest memory preview", metadata: {}, created_at: null }], omitted_events: [] };
        if (first) { first = false; return new Promise(resolve => { window.finishOldDetails = () => resolve({ ...details, events: [{ ...details.events[0], content: "Obsolete memory preview" }] }); }); }
        return details;
      };
      window.upgradeMemorySource = () => {
        cleoClient.loadMemory = async () => ({ memories: baseline.memories, memoryOverview: { ...baseline.memoryOverview,
          review_sources: baseline.memoryOverview.review_sources.map(value => value.id === source.id ? { ...value, source_version: value.source_version + 1 } : value) } });
        window.dispatchEvent(new Event("focus"));
      };
    });
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    await page.getByTestId("memory-nav-pending").click();
    await page.locator(".memory-review-toggle").first().click();
    await page.waitForFunction(() => window.finishOldDetails);
    await page.evaluate(() => window.upgradeMemorySource());
    await page.getByText("Latest memory preview", { exact: true }).waitFor();
    await page.evaluate(() => window.finishOldDetails());
    assert.equal(await page.getByText("Obsolete memory preview", { exact: true }).count(), 0);
    assert.equal(await page.getByText("Latest memory preview", { exact: true }).isVisible(), true);
  });
  await check("information: unknown usage and memory previews are truthful", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.loadThread.bind(cleoClient);
      cleoClient.loadThread = async id => ({ ...await original(id), usage: { used: null, limit: 128000, input: null, output: null } });
    });
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await page.getByRole("tab", { name: "概况", exact: true }).click();
    // Without a reported footprint there is no ring to read a made-up 0% from.
    await page.getByTestId("context-ring").waitFor({ state: "detached" });
    assert.doesNotMatch(await page.getByTestId("composer").innerText(), /\d%/);
    await page.locator(".memory-context summary").first().click();
    // The summary shows the start of the recorded text; the opened body shows all of it.
    await page.locator(".memory-context details[open] p").getByText(/体验型 UI 应以独立应用交付/).first().waitFor();
  });
  await check("the context ring opens its own panel, and the details panel does not repeat it", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.loadThread.bind(cleoClient);
      cleoClient.loadThread = async id => ({ ...await original(id), usage: { used: 41818, limit: 258400, input: 41558, output: 260 } });
    });
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const ring = page.getByTestId("context-ring");
    const panel = page.getByTestId("context-panel");
    await ring.getByText("16%", { exact: true }).waitFor();
    assert.equal(await panel.count(), 0);
    await ring.click();
    await panel.getByText("41.8k / 258.4k", { exact: true }).waitFor();
    assert.equal(await ring.getAttribute("aria-expanded"), "true");
    // The harness account's usage is read when the panel opens: one row per window.
    const rows = panel.getByTestId("context-usage").locator("dl > div");
    await rows.first().waitFor();
    assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => [node.querySelector("dt").textContent, node.querySelector("dd span").textContent])),
      [["5 小时", "42%"], ["本周", "18%"]]);
    assert.match(await rows.first().locator("small").textContent(), /^(\d+\/\d+ )?\d\d:\d\d 重置$/);
    // The panel rises above the ring, inside the window, and leaves the ring uncovered.
    const ringBox = await ring.boundingBox();
    const panelBox = await panel.boundingBox();
    assert(panelBox.y >= 0 && panelBox.y + panelBox.height <= ringBox.y, JSON.stringify({ ringBox, panelBox }));
    assert(panelBox.x >= 0 && panelBox.x + panelBox.width <= 1280, JSON.stringify(panelBox));
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    assert.equal(await ring.evaluate(node => node === document.activeElement), true);
    await ring.click();
    await panel.waitFor();
    await page.getByTestId("composer-input").click();
    await panel.waitFor({ state: "detached" });
    await page.getByRole("tab", { name: "概况", exact: true }).click();
    await page.locator(".details-panel").waitFor();
    assert.equal(await page.locator(".details-panel").getByText("上下文", { exact: true }).count(), 0);
  });
  await check("information: memory model changes remain drafts until saved", async page => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "记忆整理", exact: true }).click();
    await page.getByRole("radio", { name: /停用 Dream Agent/ }).click();
    assert.equal(await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      return (await cleoClient.getModelSettings()).dreamEnabled;
    }), true);
    assert.equal(await page.getByText("自动记忆整理已暂停", { exact: true }).count(), 0);
    await page.getByRole("button", { name: "外观", exact: true }).click();
    await page.getByRole("button", { name: "记忆整理", exact: true }).click();
    assert.equal(await page.getByRole("radio", { name: /停用 Dream Agent/ }).getAttribute("aria-checked"), "true");
    await page.getByRole("button", { name: "保存设置", exact: true }).click();
    await page.getByText("记忆整理设置已保存", { exact: true }).waitFor();
    assert.equal(await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      return (await cleoClient.getModelSettings()).dreamEnabled;
    }), false);
  });
  await check("settings traps and restores keyboard focus", async page => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    for (let i = 0; i < 35; i++) {
      await page.keyboard.press(i < 20 ? "Tab" : "Shift+Tab");
      assert.equal(await dialog.evaluate(e => e.contains(document.activeElement)), true, `focus escaped on tab ${i}`);
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("button", { name: "设置", exact: true }).evaluate(e => e === document.activeElement), true, "focus was not restored");
  });
  await check("command palette can reopen after opening and closing settings", async page => {
    await page.keyboard.press("Control+k");
    const search = page.getByRole("combobox", { name: "搜索命令", exact: true });
    await search.fill("设置");
    await search.press("Enter");
    await page.getByRole("dialog", { name: "设置", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+k");
    await search.fill("新建");
    const selected = page.getByRole("option", { selected: true });
    await selected.filter({ hasText: "新建任务" }).waitFor();
    await search.press("ArrowDown");
    await selected.filter({ hasText: "新建对话" }).waitFor();
    await search.press("ArrowUp");
    await selected.filter({ hasText: "新建任务" }).waitFor();
    await search.press("ArrowDown");
    await search.press("Enter");
    await page.getByTestId("draft-row").filter({ hasText: "对话" }).waitFor();
    await page.keyboard.press("Control+k");
    await search.fill("CSV");
    await selected.filter({ hasText: "把导出的 CSV 合并成一张表" }).waitFor();
    await search.press("Enter");
    await page.locator(".breadcrumb strong").filter({ hasText: "把导出的 CSV 合并成一张表" }).waitFor();
  });
  await check("deletion failures remain visible inside the confirmation dialog", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.deleteThread.bind(cleoClient);
      let failed = false;
      cleoClient.deleteThread = async id => {
        if (!failed) { failed = true; throw new Error("delete temporarily unavailable"); }
        return original(id);
      };
    });
    await page.getByTestId("delete-thread").first().click();
    const dialog = page.getByRole("alertdialog");
    await dialog.getByRole("button", { name: "永久删除", exact: true }).click();
    await dialog.getByRole("alert").filter({ hasText: "delete temporarily unavailable" }).waitFor();
    await dialog.getByRole("button", { name: "永久删除", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  });
  await check("settings shortcuts cannot approve or cancel the underlying request", async page => {
    await page.getByTestId("composer-input").fill("approval demo");
    await page.getByTestId("send-button").click();
    await page.getByTestId("approval-prompt").waitFor();
    assert.equal(await page.locator(".streaming-indicator, .turn-activity").count(), 0,
      "waiting for approval must not look like an active model response");
    assert.equal(await page.locator(".timeline .spin").count(), 0,
      "expanded process rows must pause their activity when waiting for approval");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "外观", exact: true }).click();
    await page.keyboard.press("1");
    assert.equal(await page.getByTestId("approval-prompt").count(), 1);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "设置", exact: true }).waitFor({ state: "hidden" });
    assert.equal(await page.getByTestId("approval-prompt").count(), 1);
    await page.getByTestId("approval-cancel").click();
    await page.getByTestId("approval-prompt").waitFor({ state: "hidden" });
    assert.equal(await page.locator(".timeline .spin").count(), 0,
      "a completed or cancelled turn must not keep an old thought spinning");
  });
  await check("nested dialogs own focus, Escape and global shortcuts", async page => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "切换模型", exact: true }).click();
    const nested = page.getByRole("dialog", { name: "选择对话默认模型", exact: true });
    for (let i = 0; i < 20; i++) {
      await page.keyboard.press(i < 10 ? "Tab" : "Shift+Tab");
      assert.equal(await nested.evaluate(e => e.contains(document.activeElement)), true);
    }
    await page.keyboard.press("Control+n");
    // The demo task keeps its 8 timeline items: Ctrl+N inside a nested dialog must not start a new task.
    assert.equal(await page.getByTestId("conversation").getAttribute("data-cache-count"), "8");
    await page.keyboard.press("Escape");
    await nested.waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("dialog", { name: "设置", exact: true }).count(), 1);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "设置", exact: true }).waitFor({ state: "hidden" });
  });
  await check("working indicator aligns with the timeline and drafts remain editable", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      cleoClient.streamTurn = async function* () {
        await new Promise(resolve => { window.finishActivity = resolve; });
        yield { type: "done", summary: "finished" };
      };
    });
    await page.getByTestId("composer-input").fill("start delayed demo");
    await page.getByTestId("send-button").click();
    await page.locator(".turn-activity").waitFor();
    const gap = await page.evaluate(() => {
      const timeline = document.querySelector(".timeline");
      return document.querySelector(".turn-activity").getBoundingClientRect().left
        - timeline.getBoundingClientRect().left - parseFloat(getComputedStyle(timeline).paddingLeft);
    });
    assert(Math.abs(gap) < 2);
    await page.getByTestId("composer-input").fill("next instruction draft");
    await page.evaluate(() => window.finishActivity());
    await page.locator(".turn-activity").waitFor({ state: "hidden" });
    assert.equal(await page.getByTestId("composer-input").inputValue(), "next instruction draft");
  });
  await check("full content history renders Markdown without an expand action", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = await cleoClient.loadThread("desktop-ui");
      const content = "# Reader heading\n\n" + "A paragraph to read. ".repeat(3000) + "\n\nReader end marker";
      cleoClient.loadThread = async () => ({ ...original,
        items: [{ id: "large", type: "message", role: "assistant", time: "", content }],
        history: { before: "0", after: "0", total: 1, hasBefore: false, hasAfter: false, revision: "1" } });
    });
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const entry = page.locator('[data-row-id="large"]');
    await entry.getByRole("heading", { name: "Reader heading" }).waitFor();
    assert.match(await entry.textContent(), /Reader end marker/);
    assert.equal(await entry.getByRole("button", { name: "展开全文", exact: true }).count(), 0);
    assert.equal(await page.locator("dialog.history-reader[open]").count(), 0);
  });
  for (const type of ["message", "thought"]) {
    await check(`full content ${type} keeps streaming and final tails without expansion`, async page => {
      await page.evaluate(async type => {
        const { cleoClient } = await import("/src/services/cleoClient.ts");
        window.streamingText = "# Streaming content\n\n" + "initial text ".repeat(3000) + "\n\nINITIAL_TAIL";
        cleoClient.copyText = async text => { window.copiedText = text; };
        cleoClient.streamTurn = async function* () {
          const item = done => ({ id: "streaming-content", type, content: window.streamingText,
            ...(type === "message" ? { role: "assistant", time: done ? "updated" : "initial" }
              : { status: done ? "done" : "running" }) });
          yield { type: "upsert-item", item: item(false) };
          await new Promise(resolve => { window.advanceStream = resolve; });
          window.streamingText += "\n\nLATEST_TAIL";
          yield { type: "upsert-item", item: item(true) };
          await new Promise(resolve => { window.finishStream = resolve; });
        };
      }, type);
      await page.getByTestId("composer-input").fill("Read the long streaming content");
      await page.getByTestId("send-button").click();
      const row = page.locator('[data-row-id="streaming-content"]');
      await row.waitFor();
      assert.match(await row.textContent(), /INITIAL_TAIL/);
      assert.equal(await row.getByRole("button", { name: "展开全文", exact: true }).count(), 0);
      await page.evaluate(() => window.advanceStream());
      if (type === "message") await row.locator("time").filter({ hasText: "updated" }).waitFor();
      else await row.locator(".thought-entry.done").waitFor();
      assert.match(await row.textContent(), /LATEST_TAIL/);
      assert.equal(await row.getByRole("button", { name: "展开全文", exact: true }).count(), 0);
      if (type === "message") {
        await row.getByRole("button", { name: "复制", exact: true }).click();
        assert.equal(await page.evaluate(() => window.copiedText), await page.evaluate(() => window.streamingText));
      }
      await page.evaluate(() => window.finishStream());
    });
  }
  await check("tool output still loads more content in a reader and retries failed reads", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = await cleoClient.loadThread("desktop-ui");
      const text = "Tool output\n\n" + "A paragraph to read.\n\n".repeat(500) + "Reader end marker";
      const item = { id: "large-tool", type: "tool", name: "Read", status: "done", command: "cat report.txt",
        output: text.slice(0, 300), more: { output: text.length } };
      cleoClient.loadThread = async () => ({ ...original, items: [item], history: { before: "0", after: "0", total: 1, hasBefore: false, hasAfter: false, revision: "1" } });
      window.readerCalls = [];
      cleoClient.copyText = async text => { window.copiedMessage = text; };
      let failed = false;
      cleoClient.readTimelineContent = async (_thread, _item, field, offset) => {
        if (field !== "output") throw new Error(`Unexpected field: ${field}`);
        window.readerCalls.push(offset);
        if (offset && !failed) { failed = true; throw new Error("reader offline"); }
        if (offset === 8192 && !window.repeatedReaderEdge) {
          window.repeatedReaderEdge = true;
          queueMicrotask(() => queueMicrotask(() => {
            document.querySelector(".history-reader-content").dispatchEvent(new Event("scroll", { bubbles: true }));
          }));
        }
        const part = text.slice(offset, offset + 4096);
        return { text: part, offset, next: offset + part.length, total: text.length };
      };
    });
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await page.getByTestId("work-group").getByRole("button").first().click();
    await page.getByRole("button", { name: "展开输出", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "完整历史正文" });
    await dialog.getByText(/Tool output/).waitFor();
    await dialog.locator(".history-reader-content").evaluate(element => { element.scrollTop = element.scrollHeight; });
    await dialog.getByRole("alert").filter({ hasText: "reader offline" }).waitFor();
    await dialog.getByRole("button", { name: "重试", exact: true }).click();
    await page.waitForFunction(() => window.readerCalls.length === 3);
    await dialog.locator(".history-reader-content").evaluate(element => { element.scrollTop = element.scrollHeight; });
    await dialog.getByText(/Reader end marker/).waitFor({ state: "attached" });
    assert.deepEqual(await page.evaluate(() => window.readerCalls), [0, 4096, 4096, 8192]);
    assert.equal((await dialog.locator("pre").textContent()).split("Reader end marker").length, 2);
  });
  await check("full content renders inline automatically with Markdown, retry and complete copy", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = await cleoClient.loadThread("desktop-ui");
      const text = "# Reader heading\n\n" + "A paragraph to read.\n\n".repeat(500) + "Reader end marker";
      const item = { id: "large", type: "message", role: "assistant", time: "", content: text.slice(0, 300), more: { content: text.length } };
      cleoClient.loadThread = async () => ({ ...original, items: [item], history: { before: "0", after: "0", total: 1, hasBefore: false, hasAfter: false, revision: "1" } });
      window.readerCalls = [];
      cleoClient.copyText = async text => { window.copiedMessage = text; };
      let failed = false;
      cleoClient.readTimelineContent = async (_thread, _item, _field, offset) => {
        window.readerCalls.push(offset);
        if (offset && !failed) { failed = true; throw new Error("reader offline"); }
        const part = text.slice(offset, offset + 4096);
        return { text: part, offset, next: offset + part.length, total: text.length };
      };
    });
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const message = page.getByRole("article", { name: "Cleo 的回复" });
    await message.getByRole("alert").filter({ hasText: "reader offline" }).waitFor();
    assert.equal(await message.getByRole("heading", { name: "Reader heading" }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "展开全文", exact: true }).count(), 0);
    assert.equal(await page.getByRole("dialog", { name: "完整历史正文" }).count(), 0);
    await message.getByRole("button", { name: "重试", exact: true }).click();
    await message.getByText(/Reader end marker/).waitFor({ state: "attached" });
    assert.deepEqual(await page.evaluate(() => window.readerCalls), [0, 4096, 0, 4096, 8192]);
    await message.getByRole("button", { name: "复制", exact: true }).click({ force: true });
    assert.equal(await page.evaluate(() => window.copiedMessage.endsWith("Reader end marker")), true);
    assert.equal(await page.evaluate(() => window.readerCalls.length), 5, "Copy reuses the complete loaded message");
  });
  await check("full content ignores late reads after switching sessions", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.loadThread.bind(cleoClient);
      cleoClient.loadThread = async id => id !== "desktop-ui" ? original(id) : ({ ...await original(id), items: [{
        id: "shared-message-id", type: "message", role: "assistant", time: "",
        content: "Old preview", more: { content: 12000 },
      }], history: { before: "0", after: "0", total: 1, hasBefore: false, hasAfter: false, revision: "1" } });
      window.messageReads = [];
      cleoClient.readTimelineContent = async (thread, _item, _field, offset) => {
        window.messageReads.push(thread);
        await new Promise(resolve => { window.finishOldMessage = resolve; });
        const text = "Obsolete full reply";
        return { text, offset, next: text.length, total: text.length };
      };
    });
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await page.waitForFunction(() => Boolean(window.finishOldMessage));
    await page.getByRole("button", { name: /^统一 managed/ }).click();
    const current = page.getByRole("article", { name: "Cleo 的回复" }).filter({ hasText: "我确认了聚合层" });
    await current.waitFor();
    await page.evaluate(() => window.finishOldMessage());
    assert.equal(await page.getByText("Obsolete full reply", { exact: true }).count(), 0);
    assert.equal(await current.isVisible(), true);
    assert.deepEqual(await page.evaluate(() => window.messageReads), ["desktop-ui"]);
  });
  await check("right-clicking a message link asks the desktop for its menu (#216)", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.loadThread.bind(cleoClient);
      window.linkMenus = []; window.openedPaths = []; window.contextMenus = [];
      cleoClient.showLinkMenu = async (href, workspacePath) => { window.linkMenus.push([href, workspacePath]); };
      cleoClient.openLocalPath = async (href) => { window.openedPaths.push(href); };
      const timeline = cleoClient.loadTimeline.bind(cleoClient);
      const item = { id: "link-message", type: "message", role: "assistant", time: "", turnId: "link-turn", cursor: "0", order: 1,
        content: "See [the site](https://example.com/a), [the notes](docs/notes.md:3) and [the folder](/tmp/reports)." };
      const history = { before: "0", after: "0", total: 1, hasBefore: false, hasAfter: false, revision: "1" };
      cleoClient.loadThread = async id => id !== "session-hub" ? original(id) : ({ ...await original(id), items: [item], history });
      cleoClient.loadTimeline = async (id, ...rest) => id !== "session-hub" ? timeline(id, ...rest)
        : ({ ...await timeline(id, ...rest), ...history, items: [item] });
      document.addEventListener("contextmenu", event => window.contextMenus.push(event.defaultPrevented));
    });
    await page.getByRole("button", { name: /^统一 managed/ }).click();
    const reply = page.getByRole("article", { name: "Cleo 的回复" }).filter({ hasText: "See the site" });
    await reply.waitFor();
    for (const name of ["the site", "the notes", "the folder"]) {
      await reply.getByRole("link", { name }).click({ button: "right" });
    }
    assert.deepEqual(await page.evaluate(() => window.linkMenus), [
      ["https://example.com/a", "C:\\Projects\\Cleo-AI-agent"],
      ["docs/notes.md:3", "C:\\Projects\\Cleo-AI-agent"],
      ["/tmp/reports", "C:\\Projects\\Cleo-AI-agent"],
    ]);
    // The browser's own menu does not open over it, and a right-click opens nothing by itself.
    assert.deepEqual(await page.evaluate(() => window.contextMenus), [true, true, true]);
    assert.deepEqual(await page.evaluate(() => window.openedPaths), []);
  });
  await check("instruction and connection drafts survive settings navigation", async page => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "对话指令", exact: true }).click();
    const input = page.getByRole("textbox", { name: "对话指令内容" });
    await input.fill("unsaved audit draft");
    await page.getByRole("button", { name: "外观", exact: true }).click();
    await page.getByRole("button", { name: "对话指令", exact: true }).click();
    assert.equal(await input.inputValue(), "unsaved audit draft");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    assert.equal(await input.inputValue(), "unsaved audit draft");
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "新增连接", exact: true }).first().click();
    await page.getByRole("button", { name: /OpenAI/ }).click();
    await page.getByLabel("连接名称", { exact: true }).fill("unfinished connection");
    await page.getByRole("button", { name: "外观", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("button", { name: "新增连接", exact: true }).first().click();
    assert.equal(await page.getByLabel("连接名称", { exact: true }).inputValue(), "unfinished connection");
  });
  await check("model settings failures have a recoverable error", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.getModelSettings.bind(cleoClient);
      let failed = false;
      cleoClient.getModelSettings = async () => {
        if (!failed) { failed = true; throw new Error("model settings offline"); }
        return original();
      };
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "模型连接", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "model settings offline" }).waitFor();
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await page.getByText("新对话默认模型", { exact: true }).waitFor();
  });
  await check("thread loading errors stay visible and can be retried", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.loadThread.bind(cleoClient);
      let failed = false;
      cleoClient.loadThread = async id => {
        if (!failed) { failed = true; throw new Error("history offline"); }
        return original(id);
      };
    });
    await page.getByRole("button", { name: /^统一 managed 与 native sessions/ }).click();
    await page.getByRole("alert").filter({ hasText: "history offline" }).waitFor();
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await page.getByText(/我确认了聚合层按 native id 去重/).waitFor();
    assert.equal(await page.getByRole("alert").filter({ hasText: "history offline" }).count(), 0);
  });
  await check("memory refresh preserves navigation and drafts and rejects stale responses", async page => {
    await page.getByTestId("composer-input").fill("keep my draft");
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const baseline = await cleoClient.loadWorkspace();
      window.memoryReads = [];
      cleoClient.loadMemory = () => new Promise(resolve => {
        window.memoryReads.push(count => resolve({ memories: baseline.memories,
          memoryOverview: { ...baseline.memoryOverview, summary: { ...baseline.memoryOverview.summary, pending_sources: count } } }));
      });
    });
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    await page.waitForFunction(() => window.memoryReads.length === 1);
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    assert.equal(await page.getByTestId("composer-input").inputValue(), "keep my draft");
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    await page.evaluate(() => window.memoryReads[0](123));
    await page.waitForFunction(() => window.memoryReads.length === 2);
    assert.doesNotMatch(await page.getByTestId("memory-nav-pending").innerText(), /123/);
    await page.evaluate(() => window.memoryReads[1](17));
    await page.getByTestId("memory-nav-pending").getByText("17", { exact: true }).waitFor();
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    assert.equal(await page.getByTestId("composer-input").inputValue(), "keep my draft");
  });
  for (const [space, start] of [["开发", "new-thread"], ["对话", "new-chat"]]) await check(`${space} completion refreshes memory without leaving the conversation`, async page => {
    await page.getByTestId(start).click();
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const baseline = await cleoClient.loadWorkspace();
      window.memoryReadCount = 0;
      cleoClient.loadMemory = async () => { window.memoryReadCount++; return { memories: baseline.memories, memoryOverview: baseline.memoryOverview }; };
    });
    await page.getByTestId("composer-input").fill("complete this demo");
    await page.getByTestId("send-button").click();
    await page.getByTestId("stop-button").waitFor({ state: "hidden" });
    await page.waitForFunction(() => window.memoryReadCount > 0);
    assert.equal(await page.getByTestId("memory-view").count(), 0);
    assert.equal(await page.getByTestId("composer-input").isVisible(), true);
  });
  await check("failed memory refresh retains entries and retries in place", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const baseline = await cleoClient.loadWorkspace();
      window.memoryEntryCount = baseline.memoryOverview.entries.length;
      let failed = false;
      cleoClient.loadMemory = async () => {
        if (!failed) { failed = true; throw new Error("memory unavailable"); }
        return { memories: baseline.memories, memoryOverview: baseline.memoryOverview };
      };
    });
    const expected = await page.evaluate(() => window.memoryEntryCount);
    assert.ok(expected > 0);
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "memory unavailable" }).waitFor();
    assert.equal(await page.getByTestId("memory-ledger").locator("article").count(), expected);
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "memory unavailable" }).waitFor({ state: "hidden" });
    assert.equal(await page.getByTestId("memory-ledger").locator("article").count(), expected);
  });
  await check("Claude messages preserve steering chronology", async page => {
    const blocks = await page.evaluate(async () => {
      const { groupTimelineItems } = await import("/src/components/Conversation.tsx");
      return groupTimelineItems([
        { id: "u1", type: "message", role: "user", content: "开始", turnId: "turn" },
        { id: "a1", type: "message", role: "assistant", content: "正在检查", turnId: "turn" },
        { id: "t1", type: "tool", name: "Read", status: "done", turnId: "turn" },
        { id: "u2", type: "message", role: "user", content: "补充要求", turnId: "turn" },
        { id: "t2", type: "tool", name: "Edit", status: "done", turnId: "turn" },
        { id: "a2", type: "message", role: "assistant", content: "已完成", turnId: "turn" },
      ]);
    });
    assert.deepEqual(blocks.map(block => block.id), ["u1", "a1", "work-group-t1", "u2", "work-group-t2", "a2"]);
    assert.equal(new Set(blocks.map(block => block.id)).size, blocks.length);
  });
  await check("one work group keeps a turn's thoughts and tool calls in arrival order", async page => {
    const blocks = await page.evaluate(async () => {
      const { groupTimelineItems } = await import("/src/components/Conversation.tsx");
      return groupTimelineItems([
        { id: "u1", type: "message", role: "user", content: "开始", turnId: "turn" },
        { id: "t1", type: "tool", name: "Read", status: "done", turnId: "turn" },
        { id: "th1", type: "thought", content: "先看看", status: "done", turnId: "turn" },
        { id: "t2", type: "tool", name: "Edit", status: "running", turnId: "turn" },
      ]);
    });
    assert.deepEqual(blocks.map(block => block.id), ["u1", "work-group-t1"]);
    assert.deepEqual(blocks[1].items.map(item => item.id), ["t1", "th1", "t2"]);
    assert.equal(blocks[1].answered, false);
  });
  await check("an opened conversation keeps the details that arrive after its newest page, and reads its usage last", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const view = cleoClient.loadThread.bind(cleoClient);
      window.opened = [];
      // The whole view arrives well after the newest page, as it does for a long conversation.
      cleoClient.loadThread = async id => {
        const loaded = await view(id);
        await new Promise(resolve => setTimeout(resolve, 400));
        window.opened.push(`view ${id}`);
        return { ...loaded, title: `${loaded.title}（已载入）` };
      };
      cleoClient.loadTaskUsage = async id => {
        window.opened.push(`usage ${id}`);
        await new Promise(resolve => setTimeout(resolve, id === "session-hub" ? 600 : 50));
        window.opened.push(`usage ${id} read`);
        return { scope: "task", total: 100, input: 80, output: 20, reportedCalls: 2, missingCalls: 0, complete: true, breakdown: [
          { role: "main", model: "main-model", total: 60 }, { role: "worker", part: "代码实现", model: `worker-of-${id}`, total: 40 }] };
      };
    });
    const header = page.locator(".conversation-chrome");
    const line = page.getByTestId("collaboration-line");
    await page.getByRole("button", { name: /^统一 managed 与 native sessions/ }).click();
    await page.waitForFunction(() => Number(document.querySelector("[data-cache-count]").dataset.cacheCount) > 0
      && document.querySelector("[data-cache-first]").dataset.cacheFirst !== "user-desktop");
    assert.deepEqual(await page.evaluate(() => window.opened), [], "the newest page waited for the whole view");
    await header.getByText("统一 managed 与 native sessions（已载入）", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.opened), ["view session-hub", "usage session-hub"], "usage is read once the view is in");
    // Totals that arrive after the reader moved on belong to their own conversation only.
    await page.getByRole("button", { name: /^修正 Codex 用量显示/ }).click();
    await line.getByText("worker-of-limits").waitFor();
    await page.waitForFunction(() => window.opened.includes("usage session-hub read"));
    await page.waitForTimeout(100);
    assert.equal(await line.getByText("worker-of-session-hub").count(), 0);
    await header.getByText("修正 Codex 用量显示（已载入）", { exact: true }).waitFor();
    // Back again: the totals already read are there before the view and the new read arrive.
    await page.evaluate(() => { window.opened.length = 0; });
    await page.getByRole("button", { name: /^统一 managed 与 native sessions/ }).click();
    await line.getByText("worker-of-session-hub").waitFor();
    assert.deepEqual(await page.evaluate(() => window.opened), [], "known totals waited for a new read");
    // A view for a conversation the reader has left is not applied anywhere.
    await page.getByRole("button", { name: /^修正 Codex 用量显示/ }).click();
    await page.getByRole("button", { name: /^统一 managed 与 native sessions/ }).click();
    await page.waitForFunction(() => window.opened.filter(entry => entry.startsWith("view ")).length === 3);
    assert.deepEqual(await page.evaluate(() => window.opened.filter(entry => entry === "usage limits")), [], "a view left behind still read its usage");
  });
  await check("a conversation renamed while it was opening keeps its new name", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const view = cleoClient.loadThread.bind(cleoClient);
      const turn = cleoClient.streamTurn.bind(cleoClient);
      let name = null;
      let first = true;
      cleoClient.streamTurn = async function* (id, prompt, ...rest) {
        if (!prompt.startsWith("/rename ")) { yield* turn(id, prompt, ...rest); return; }
        name = prompt.slice("/rename ".length);
      };
      cleoClient.loadThread = async id => {
        const loaded = await view(id);
        if (id !== "limits") return loaded;
        // The view asked for by the click is held until the rename is over, and still has the old name.
        if (first) { first = false; await new Promise(resolve => { window.releaseView = resolve; }); return { ...loaded, canUndo: true }; }
        return name ? { ...loaded, title: name } : loaded;
      };
    });
    const header = page.locator(".conversation-chrome");
    await page.getByRole("button", { name: /^修正 Codex 用量显示/ }).click();
    await page.waitForFunction(() => window.releaseView && Number(document.querySelector("[data-cache-count]").dataset.cacheCount) > 0);
    await header.locator(".thread-actions-wrap > button").click();
    await header.getByRole("button", { name: "重命名", exact: true }).click();
    await page.locator("#rename-input").fill("用量显示（已改名）");
    await page.keyboard.press("Enter");
    await header.getByText("用量显示（已改名）", { exact: true }).waitFor();
    await page.locator(".rename-dialog").waitFor({ state: "detached" });
    await page.evaluate(() => window.releaseView());
    // The late view still brings what only it has (here: the last turn can be undone) ...
    await header.locator(".thread-actions-wrap > button").click();
    await header.getByRole("button", { name: "撤销上一轮", exact: true }).waitFor();
    // ... and leaves the name that was given meanwhile.
    assert.equal(await header.getByText("用量显示（已改名）", { exact: true }).count(), 1);
    assert.equal(await header.getByText("修正 Codex 用量显示", { exact: true }).count(), 0);
  });
  await check("a work group keeps its id while the loaded window moves over it", async page => {
    const ids = await page.evaluate(async () => {
      const { groupTimelineItems, keepWorkIds } = await import("/src/components/Conversation.tsx");
      const tool = id => ({ id, type: "tool", name: "Read", status: "done", turnId: "turn" });
      const items = [{ id: "u1", type: "message", role: "user", content: "开始", turnId: "turn" },
        tool("t1"), tool("t2"), tool("t3"), tool("t4"),
        { id: "a1", type: "message", role: "assistant", content: "完成", turnId: "turn" }, tool("t5")];
      let known = new Map();
      // The window as loaded, with its start paged away, split by a plan, and with its end paged away.
      return [items, items.slice(3), [...items.slice(3, 4), { id: "plan", type: "plan", steps: [], turnId: "turn" }, ...items.slice(4)], items.slice(0, 3)].map(loaded => {
        const keeper = keepWorkIds(known);
        const named = groupTimelineItems(loaded).filter(block => block.type === "work-group").map(block => keeper.id(block.id, block.items));
        known = keeper.known;
        return named;
      });
    });
    assert.deepEqual(ids, [["work-group-t1", "work-group-t5"], ["work-group-t1", "work-group-t5"],
      ["work-group-t1", "work-group-t4", "work-group-t5"], ["work-group-t1"]]);
  });
  await check("work is answered once a reply follows it, and tool calls in a row form one run", async page => {
    const result = await page.evaluate(async () => {
      const { groupTimelineItems, splitToolRuns } = await import("/src/components/Conversation.tsx");
      const tool = (id, extra = {}) => ({ id, type: "tool", name: "Read", status: "done", turnId: "turn", ...extra });
      const blocks = groupTimelineItems([
        { id: "u1", type: "message", role: "user", content: "开始", turnId: "turn" },
        { id: "th1", type: "thought", content: "先看看", status: "done", turnId: "turn" },
        tool("t1"), tool("t2"),
        { id: "a1", type: "message", role: "assistant", content: "找到了，继续", turnId: "turn" },
        { id: "th2", type: "thought", content: "再改", status: "done", turnId: "turn" },
        tool("t3"),
        { id: "u2", type: "message", role: "user", content: "下一件事", turnId: "next" },
        tool("t4", { turnId: "next" }),
        { id: "a2", type: "message", role: "assistant", content: "  ", turnId: "next" },
      ]);
      const groups = blocks.filter(block => block.type === "work-group");
      return { answered: groups.map(group => group.answered),
        parts: splitToolRuns(groups[0].items).map(part => Array.isArray(part) ? part.map(item => item.id) : part.id) };
    });
    // The reply follows the first stretch only; an empty reply answers nothing.
    assert.deepEqual(result.answered, [true, false, false]);
    assert.deepEqual(result.parts, ["th1", ["t1", "t2"]]);
  });
  await check("a live turn writes thoughts as prose and tool calls as one closed line, then folds on the answer", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      cleoClient.streamTurn = async function* (_thread, prompt) {
        const turnId = "fold-turn";
        yield { type: "turn-started", item: { id: turnId, turnId, type: "message", role: "user", content: prompt, time: "" } };
        yield { type: "upsert-item", item: { id: "fold-thought", turnId, type: "thought", content: "先确认范围，再动手。", status: "done" } };
        yield { type: "upsert-item", item: { id: "fold-tool-1", turnId, type: "tool", name: "tool", command: "rg --files", status: "done", exitCode: 0, durationMs: 320, output: "12 files" } };
        yield { type: "upsert-item", item: { id: "fold-tool-2", turnId, type: "tool", name: "tool", command: "npm run typecheck", status: "running" } };
        await new Promise(resolve => { window.answerFold = resolve; });
        yield { type: "upsert-item", item: { id: "fold-tool-2", turnId, type: "tool", name: "tool", command: "npm run typecheck", status: "done", exitCode: 0, durationMs: 900 } };
        yield { type: "upsert-item", item: { id: "fold-answer", turnId, type: "message", role: "assistant", content: "已完成。", time: "" } };
        yield { type: "done", summary: "done" };
      };
    });
    await page.getByTestId("composer-input").fill("fold demo");
    await page.getByTestId("send-button").click();
    const thought = page.locator('[data-row-id="fold-thought"]');
    await thought.getByText("先确认范围，再动手。", { exact: true }).waitFor();
    const run = page.locator('[data-row-id="tool-run-fold-tool-1"]').getByTestId("tool-run");
    await run.waitFor();
    // Live: the thought stands by itself, the two commands are one closed line naming what runs now.
    assert.equal(await page.locator('[data-row-id="work-group-fold-thought"]').count(), 0, "live work must not sit behind a summary");
    assert.equal(await run.getByRole("button").getAttribute("aria-expanded"), "false");
    assert.match(await run.innerText(), /运行 2 条命令/);
    assert.match(await run.innerText(), /npm run typecheck/);
    assert.equal(await page.locator('[data-row-id="fold-tool-1"]').count(), 0, "tool calls must start closed");
    assert.equal(await page.locator(".turn-activity").count(), 0, "a running tool already shows the turn is working");
    await run.getByRole("button").click();
    await page.locator('[data-row-id="fold-tool-1"]').getByTestId("tool-exit").waitFor();
    await run.getByRole("button").click();
    await page.evaluate(() => window.answerFold());
    // Answered: the whole stretch is one closed summary line above the reply.
    const fold = page.locator('[data-row-id="work-group-fold-thought"]').getByRole("button");
    await fold.waitFor();
    assert.equal(await fold.getAttribute("aria-expanded"), "false");
    assert.equal(await thought.count(), 0, "thoughts must fold away once the answer lands");
    assert.match(await fold.innerText(), /运行 2 条命令/);
    assert.match(await fold.innerText(), /1 段思考/);
    await fold.click();
    await thought.getByText("先确认范围，再动手。", { exact: true }).waitFor();
    assert.equal(await run.getByRole("button").getAttribute("aria-expanded"), "false", "an opened summary lists tool runs closed");
  });
  await check("plans and questions keep their place between work logs", async page => {
    const blocks = await page.evaluate(async () => {
      const { groupTimelineItems } = await import("/src/components/Conversation.tsx");
      return groupTimelineItems([
        { id: "u1", type: "message", role: "user", content: "开始", turnId: "turn" },
        { id: "read", type: "tool", name: "Read", status: "done", turnId: "turn" },
        { id: "plan", type: "plan", title: "计划", steps: [], turnId: "turn" },
        { id: "write", type: "tool", name: "Edit", status: "done", turnId: "turn" },
      ]);
    });
    assert.deepEqual(blocks.map(block => block.id), ["u1", "work-group-read", "plan", "work-group-write"]);
  });
  await check("diff line numbers skip the no-newline marker", async page => {
    const lines = await page.evaluate(async () => {
      const { numberDiff } = await import("/src/components/Inspector.tsx");
      return numberDiff(["@@ -1 +1 @@", "-old", "\\ No newline at end of file", "+new"].join("\n"));
    });
    assert.deepEqual(lines.map(line => [line.kind, line.oldLine, line.newLine]),
      [["hunk", null, null], ["deleted", 1, null], ["meta", null, null], ["added", null, 1]]);
  });
  await check("diff metadata before the first hunk carries no line numbers", async page => {
    const lines = await page.evaluate(async () => {
      const { numberDiff } = await import("/src/components/Inspector.tsx");
      return numberDiff(["diff --git a/x b/x", "new file mode 100644", "Binary files /dev/null and b/x differ",
        "diff --git a/y b/y", "rename from old", "@@ -0,0 +1 @@", "+hello"].join("\n"));
    });
    assert.deepEqual(lines.map(line => line.newLine), [null, null, null, null, null, null, 1]);
  });
  await check("one hunk becomes a patch with its file header; reverting it keeps the file's other hunks", async page => {
    const patch = await page.evaluate(async () => {
      const { hunkPatch } = await import("/src/components/Inspector.tsx");
      return hunkPatch({ path: "a.ts", status: "modified", additions: 2, deletions: 2,
        diff: ["diff --git a/a.ts b/a.ts", "index 1..2 100644", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "-a", "+b", "@@ -9 +9 @@", "-y", "+z"].join("\n") }, 1);
    });
    assert.equal(patch, ["diff --git a/a.ts b/a.ts", "index 1..2 100644", "--- a/a.ts", "+++ b/a.ts", "@@ -9 +9 @@", "-y", "+z", ""].join("\n"));
    page.on("dialog", dialog => void dialog.accept());
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const files = page.locator(".changed-files .changed-file");
    await files.first().waitFor();
    const before = await files.count();
    await page.getByTestId("revert-hunk").first().click();
    await page.waitForFunction(count => document.querySelectorAll(".changed-files .changed-file").length === count - 1, before);
  });
  await check("wide review gives the details panel the spare room and restores it", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const panel = page.getByTestId("inspector");
    await panel.waitFor();
    const width = () => panel.evaluate(element => Math.round(element.getBoundingClientRect().width));
    const before = await width();
    await page.getByTestId("inspector-wide").click();
    await page.waitForFunction(start => document.querySelector('[data-testid="inspector"]').getBoundingClientRect().width > start + 100, before);
    assert.ok((await page.getByTestId("conversation").boundingBox()).width >= 359, "the conversation keeps its minimum width");
    await page.getByTestId("inspector-wide").click();
    await page.waitForFunction(start => Math.abs(document.querySelector('[data-testid="inspector"]').getBoundingClientRect().width - start) < 2, before);
  });
  await check("keys typed in a review note stay in the note", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const diff = page.locator(".diff-viewer pre");
    await diff.focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("c");
    const note = page.locator(".diff-comment-form textarea");
    await note.waitFor();
    await page.keyboard.type("check case");
    await page.keyboard.press("Enter");
    assert.equal(await note.inputValue(), "check case\n", "c and Enter inside the note must be text, not review commands");
    await page.keyboard.press("Escape");
    await note.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), "PRE", "closing the note returns focus to the diff");
  });
  await check("@ lists project files and inserts the chosen path", async page => {
    await page.getByTestId("new-thread").click();
    const input = page.getByTestId("composer-input");
    await input.click();
    await page.keyboard.type("看看 @inspec");
    const menu = page.getByTestId("mention-menu");
    await menu.getByRole("option").first().waitFor();
    assert.match(await menu.getByRole("option").first().innerText(), /Inspector\.tsx/);
    await page.keyboard.press("Enter");
    assert.equal(await input.inputValue(), "看看 @src/components/Inspector.tsx ");
    await menu.waitFor({ state: "detached" });
    // An address is not a mention.
    await page.keyboard.type("mail a@b");
    assert.equal(await page.getByTestId("mention-menu").count(), 0);
  });
  await check("review notes survive a send that never reached the agent", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await page.locator(".diff-viewer pre").focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("c");
    await page.keyboard.type("keep me");
    await page.keyboard.press("Control+Enter");
    const bar = page.getByTestId("review-comments");
    await bar.waitFor();
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      cleoClient.streamTurn = async function* () { throw new Error("backend offline"); };
    });
    await bar.getByRole("button", { name: "发给 Agent" }).click();
    await page.getByText("审查意见未发出").waitFor();
    assert.match(await bar.innerText(), /1 条审查意见/);
    // A runtime update before the failure is not delivery either.
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const runtime = (await cleoClient.loadThread("desktop-ui")).runtime;
      cleoClient.streamTurn = async function* () { yield { type: "runtime", runtime }; throw new Error("setup failed"); };
    });
    await page.getByText("审查意见没有发出，已保留，可以重试。").waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
    await bar.getByRole("button", { name: "发给 Agent" }).click();
    await page.getByText("审查意见未发出").waitFor();
    assert.match(await bar.innerText(), /1 条审查意见/);
  });
  await check("a failed file list offers Retry instead of claiming there are no files", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.sourceControl.bind(cleoClient);
      let failures = 1;
      cleoClient.sourceControl = async (op, params) => {
        if (op === "listFiles" && failures-- > 0) throw new Error("git unavailable");
        return original(op, params);
      };
    });
    await page.getByTestId("new-thread").click();
    await page.getByTestId("composer-input").click();
    await page.keyboard.type("@insp");
    const menu = page.getByTestId("mention-menu");
    await menu.getByText("读取项目文件失败。").waitFor();
    await menu.getByRole("button", { name: "重试", exact: true }).click();
    await menu.getByRole("option").first().waitFor();
    assert.match(await menu.getByRole("option").first().innerText(), /Inspector\.tsx/);
  });
  await check("the runtime menu lists the harness's models and a named effort control", async page => {
    await page.getByTestId("new-thread").click();
    await page.getByTestId("runtime-selector").click();
    const models = page.getByTestId("runtime-model-list");
    await models.getByTestId("runtime-model").first().waitFor();
    assert.ok(await models.getByTestId("runtime-model").count() >= 2);
    // Picking a model closes the menu; the chip names it.
    await models.getByTestId("runtime-model").nth(1).click();
    await page.getByTestId("runtime-menu").waitFor({ state: "detached" });
    assert.match(await page.getByTestId("runtime-selector").innerText(), /terra/i);
    // Effort is a chip of its own: a menu of named levels, the current one checked.
    const effort = page.getByTestId("effort-selector");
    const before = await effort.getAttribute("data-value");
    await effort.click();
    const group = page.getByTestId("effort-menu").getByRole("group", { name: "思考深度" });
    const levels = group.getByRole("menuitemradio");
    assert.ok(await levels.count() >= 2);
    assert.equal(await group.getByRole("menuitemradio", { checked: true }).count(), 1);
    await levels.last().click();
    await page.getByTestId("effort-menu").waitFor({ state: "detached" });
    await page.waitForFunction(value => document.querySelector('[data-testid="effort-selector"]').dataset.value !== value, before);
  });
  await check("the model menu keeps a harness that fails its check, marked not connected, and grows with a long model list", async page => {
    await page.getByTestId("new-thread").click();
    await page.getByTestId("runtime-selector").click();
    const menu = page.getByTestId("runtime-menu");
    await menu.getByTestId("runtime-model").first().waitFor();
    const listed = await menu.getByTestId("runtime-model").count();
    const shortHeight = (await menu.boundingBox()).height;
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.getProductivityModels.bind(cleoClient);
      cleoClient.getProductivityModels = async (provider, ...rest) => {
        if (provider === "claude") throw new Error("Claude is not signed in");
        const catalog = await original(provider, ...rest);
        return { ...catalog, models: [...catalog.models, ...Array.from({ length: 10 }, (_, index) => ({
          id: `extra-${index}`, label: `Extra model ${index + 1}`, description: "", isDefault: false, defaultEffort: null, supportedEfforts: [] }))] };
      };
    });
    await page.getByTestId("runtime-selector").click();
    // More than eight models: a search field, and a menu as tall as its list, inside the window.
    await menu.getByTestId("runtime-model-search").waitFor();
    assert.equal(await menu.getByTestId("runtime-model").count(), listed + 10);
    const box = await menu.boundingBox();
    assert.ok(box.height > shortHeight + 100, `the menu grows with its list (${shortHeight} → ${box.height})`);
    assert.ok(box.y >= 0, "the menu stays inside the window");
    await menu.getByTestId("runtime-model-search").fill("extra model 7");
    assert.deepEqual(await menu.getByTestId("runtime-model").allInnerTexts(), ["Extra model 7"]);
    // The harness that failed stays in the list, where it cannot be picked.
    await menu.getByTestId("runtime-harness-back").click();
    const claude = menu.getByTestId("runtime-harness").filter({ hasText: "claude" });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="runtime-harness"]')]
      .some(row => row.dataset.connection === "unavailable"));
    assert.equal(await claude.getAttribute("data-connection"), "unavailable");
    assert.equal(await claude.isDisabled(), true);
    assert.match(await claude.innerText(), /未连接/);
    assert.equal(await menu.getByTestId("runtime-harness").filter({ hasText: "codex" }).isEnabled(), true);
  });
  await check("the model menu opens on the harness list when the current harness has nothing to offer", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.getProductivityModels.bind(cleoClient);
      cleoClient.getProductivityModels = async (provider, ...rest) => {
        if (provider === "codex") throw new Error("Codex is not signed in");
        return original(provider, ...rest);
      };
    });
    await page.getByTestId("new-thread").click();
    await page.getByTestId("runtime-selector").click();
    const menu = page.getByTestId("runtime-menu");
    await page.waitForFunction(() => document.querySelector('[data-testid="runtime-menu"]')?.dataset.page === "harnesses");
    assert.equal(await menu.getByTestId("runtime-harness").filter({ hasText: "codex" }).isDisabled(), true);
    // Picking a harness leads to its models; picking one of them is the switch, and closes the menu.
    await menu.getByTestId("runtime-harness").filter({ hasText: "claude" }).click();
    await menu.getByTestId("runtime-model").first().click();
    await menu.waitFor({ state: "detached" });
    assert.match(await page.getByTestId("runtime-selector").innerText(), /^claude · /);
    assert.equal(await page.getByTestId("harness-pending").count(), 0);
  });
  await check("handoff permissions can be chosen before sending and retried on rejection", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const pick = async (provider, model) => {
      await page.getByTestId("runtime-selector").click();
      await page.getByTestId("runtime-harness-back").click();
      await page.getByTestId("runtime-harness").filter({ hasText: provider }).click();
      const models = page.getByTestId("runtime-model");
      await (model ? models.filter({ hasText: model }) : models.first()).click();
    };
    const permissions = page.getByTestId("permission-selector");
    const chooseFull = async () => {
      await permissions.click();
      await page.locator('[data-testid="permission-option"][data-value="full"]').click();
    };
    const original = await permissions.getAttribute("data-value");
    await pick("claude");
    await chooseFull();
    await pick("codex", "gpt-5.6-sol");
    assert.equal(await permissions.getAttribute("data-value"), original);
    await pick("claude");
    await chooseFull();
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const handoff = cleoClient.switchHarness.bind(cleoClient);
      window.switchAttempts = 0;
      cleoClient.switchHarness = async (...args) => {
        if (++window.switchAttempts === 1) throw new Error("permission unavailable");
        window.handoffPermissions = args[4];
        return handoff(...args);
      };
    });
    const input = page.getByTestId("composer-input");
    await input.fill("Continue with this harness");
    await page.getByTestId("send-button").click();
    await page.getByText("permission unavailable", { exact: true }).first().waitFor();
    assert.equal(await input.inputValue(), "Continue with this harness");
    assert.equal(await permissions.getAttribute("data-value"), "full");
    await permissions.click();
    await page.locator('[data-testid="permission-option"][data-value="ask"]').click();
    await page.getByTestId("send-button").click();
    await page.waitForFunction(() => window.handoffPermissions?.approval === "default"
      && !document.querySelector('[data-testid="runtime-selector"]')?.hasAttribute("data-pending-switch"));
    assert.equal(await permissions.getAttribute("data-value"), "ask");
  });
  await check("delegated subtasks nest under their parent and link back", async page => {
    const sidebar = page.getByTestId("thread-list");
    assert.equal(await sidebar.getByTestId("subtask-row").count(), 2);
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const list = page.getByTestId("subtask-list");
    await list.waitFor();
    assert.equal(await list.locator(".subtask-row").count(), 2);
    await list.locator(".subtask-row").first().click();
    await page.getByTestId("subtask-parent").click();
    await page.locator(".breadcrumb strong").filter({ hasText: "完成独立桌面 UI" }).waitFor();
    // The task-boundary classifier is not presented as a reviewer of the work.
    const collaboration = await page.getByTestId("collaboration-line").innerText();
    // The subtasks are listed right above with their harness and model; the line names only who
    // else took part (the main session and the reviewer), not the same subtasks again.
    assert.doesNotMatch(collaboration, /侧栏与导航重构/);
    assert.match(collaboration, /主任务/);
    assert.match(collaboration, /评审/);
    assert.doesNotMatch(collaboration, /任务边界判断/);
  });
  await check("commands show their exit code and duration; failures count in the summary", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const summary = page.getByTestId("work-group").filter({ hasText: "查阅记忆" });
    await summary.waitFor();
    assert.match(await summary.innerText(), /1 个失败/);
    await summary.getByRole("button").click();
    // Tool calls in a row are one closed line inside the opened summary.
    const runs = page.getByTestId("tool-run").getByRole("button");
    await runs.first().waitFor();
    for (let index = 0; index < await runs.count(); index++) await runs.nth(index).click();
    const exits = page.getByTestId("tool-exit");
    await exits.first().waitFor();
    assert.deepEqual(await exits.allInnerTexts(), ["退出码 1", "退出码 0"]);
  });
  await check("a turn shows the preferences it was given, in the timeline and in the details panel", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const note = page.getByTestId("memory-context").first();
    await note.waitFor();
    assert.match(await note.innerText(), /提供了 2 条记忆偏好/);
    await note.getByRole("button").click();
    await note.getByText(/每次修改后简短列出变更文件/).waitFor();
    await page.getByRole("tab", { name: "概况", exact: true }).click();
    const supplied = page.getByTestId("memory-supplied");
    await supplied.waitFor();
    assert.match(await supplied.innerText(), /最近一轮提供的记忆\s*2/);
  });
  await check("Ctrl+Shift+M and Ctrl+Shift+A open the model and access menus from anywhere", async page => {
    await page.getByTestId("new-thread").click();
    await page.locator(".thread-sidebar").click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.keyboard.press("Control+Shift+M");
    await page.getByTestId("runtime-menu").waitFor();
    // The keyboard lands on the current choice, not on the menu's first button.
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="runtime-menu"]')
      && document.activeElement.getAttribute("aria-current") === "true");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "runtime-selector");
    await page.getByTestId("runtime-menu").waitFor({ state: "detached" });
    await page.keyboard.press("Control+Shift+A");
    await page.getByTestId("permission-menu").waitFor();
  });
  await check("Ctrl+L and the palette put the cursor in the composer", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    await page.locator(".thread-sidebar").click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.keyboard.press("Control+L");
    assert.equal(await focused(), "composer-input");
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press("Control+K");
    await page.keyboard.type("聚焦输入框");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "composer-input");
  });
  await check("saved review notes: kept for tasks the list does not show; round-7 fingerprints read as not checked", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await page.locator(".diff-viewer pre").focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("c");
    await page.keyboard.type("legacy note");
    await page.keyboard.press("Control+Enter");
    const note = page.locator(".diff-comment", { hasText: "legacy note" });
    await note.waitFor();
    assert.equal(await note.locator(".diff-comment-stale").count(), 0, "a new note is on the current change");
    // The task list is capped, so a task missing from it may still exist: its notes stay. A note saved
    // before hunk fingerprints (no "h1:" prefix) cannot be compared and says so.
    await page.evaluate(() => {
      const notes = JSON.parse(localStorage.getItem("cleo-review-notes") || "{}");
      for (const list of Object.values(notes)) for (const item of list) item.diffHash = String(item.diffHash).replace(/^h1:/, "");
      notes["task-not-in-the-list"] = [{ id: "kept", path: "a.ts", line: 1, side: "new", excerpt: "+a", text: "keep me" }];
      localStorage.setItem("cleo-review-notes", JSON.stringify(notes));
    });
    await page.reload();
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await note.waitFor();
    assert.match(await note.innerText(), /版本未核对/);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("cleo-review-notes") || "{}"));
    assert.ok(saved["task-not-in-the-list"]?.length, "notes of a task missing from the list are kept");
  });
  await check("review notes follow outside switches A → B → A of an unpushed branch, and say why while they wait", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    await page.locator(".diff-viewer pre").focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("c");
    await page.keyboard.type("written on main");
    await page.keyboard.press("Control+Enter");
    const bar = page.getByTestId("review-comments");
    await bar.waitFor();
    const hold = page.getByTestId("branch-hold");
    // The checkout is switched outside Cleo, on branches never pushed (no upstream: nothing on GitHub
    // to follow). The workspace's record of the branch changes only when the workspace is reloaded,
    // and then to `recordedBranch`.
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.sourceControl.bind(cleoClient);
      const load = cleoClient.loadWorkspace.bind(cleoClient);
      Object.assign(window, { liveBranch: "main", recordedBranch: "main", workspaceLoads: 0 });
      cleoClient.loadWorkspace = async (...args) => {
        window.workspaceLoads += 1;
        const snapshot = await load(...args);
        return { ...snapshot, projects: snapshot.projects.map((project) => project.branch === "main" ? { ...project, branch: window.recordedBranch } : project) };
      };
      cleoClient.sourceControl = async (op, params) => {
        const result = await original(op, params);
        return op === "status" ? { ...result, branch: window.liveBranch, upstream: null, canCreatePullRequest: false } : result;
      };
    });
    // A → B while the record lags: notes hidden, none can be added, and the Changes tab says why.
    await page.evaluate(() => { window.liveBranch = "feature-b"; window.dispatchEvent(new Event("focus")); });
    await page.getByTestId("source-control").getByText("feature-b", { exact: true }).waitFor();
    await hold.waitFor();
    assert.match(await hold.innerText(), /feature-b[\s\S]*main[\s\S]*1 条意见已隐藏/);
    await bar.waitFor({ state: "detached" });
    assert.equal(await page.locator("button.diff-comment-add").count(), 0, "no note can be added on an unconfirmed branch");
    await page.waitForFunction(() => window.workspaceLoads > 0);
    // "Check again" once the record can catch up: both say feature-b, where the main note does not belong.
    await page.evaluate(() => { window.recordedBranch = "feature-b"; });
    await hold.getByRole("button", { name: "重新检查" }).click();
    await hold.waitFor({ state: "detached" });
    assert.equal(await bar.count(), 0, "a note written on main does not show on feature-b");
    // B → A: the workspace is reloaded again on the way back and the note returns.
    await page.evaluate(() => { window.liveBranch = "main"; window.recordedBranch = "main"; window.dispatchEvent(new Event("focus")); });
    await bar.waitFor();
    assert.match(await bar.innerText(), /1 条审查意见/);
    assert.equal(await hold.count(), 0);
  });
  await check("a pull request stays with its branch when a refresh fails after a switch", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.sourceControl.bind(cleoClient);
      window.prBranch = "feature-a";
      cleoClient.sourceControl = async (op, params) => {
        if (op === "status") {
          const status = await original(op, params);
          return { ...status, branch: window.prBranch, upstream: `origin/${window.prBranch}`, ahead: 0 };
        }
        if (op === "pullRequest") {
          if (window.prBranch !== "feature-a") throw new Error("HTTP 503: Service Unavailable");
          return { pullRequest: { number: 7, title: "Feature A", state: "OPEN", url: "https://github.com/demo/cleo/pull/7",
            draft: false, checks: { passed: 1, failed: 0, pending: 0 } } };
        }
        return original(op, params);
      };
    });
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const row = page.getByTestId("source-control");
    await row.waitFor();
    // The row may have read git before the answers above were in place; coming back to the window
    // makes it read again (every repository refreshes on focus).
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await row.getByTestId("pull-request-status").waitFor();
    assert.match(await row.getByTestId("pull-request-status").innerText(), /#7/);
    await page.evaluate(() => { window.prBranch = "feature-b"; window.dispatchEvent(new Event("focus")); });
    await row.getByText("feature-b", { exact: true }).waitFor();
    await row.getByRole("button", { name: "重试", exact: true }).waitFor();
    assert.equal(await row.getByTestId("pull-request-status").count(), 0, "branch B must not show branch A's pull request");
  });
  await check("a file in the conversation's changes card opens its own diff", async page => {
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    // Beside the open Changes tab the card is one line; its file list shows when that tab is not in view.
    if (await page.locator('#inspector-tab-changes[aria-selected="true"]').count()) {
      await page.getByTestId("changes-card").waitFor();
      assert.equal(await page.getByTestId("changes-card-file").count(), 0, "the card must not repeat the Changes tab's file list");
      assert.equal(await page.getByTestId("changes-card").getByRole("button").count(), 0, "the card must not repeat the Changes tab's actions");
      await page.locator("#inspector-tab-details").click();
    }
    const files = page.getByTestId("changes-card-file");
    await files.first().waitFor();
    const target = await files.last().innerText();
    await files.last().click();
    await page.locator('#inspector-tab-changes[aria-selected="true"]').waitFor();
    const selected = page.locator('.inspector [role="option"][aria-selected="true"]');
    await page.waitForFunction(path => document.querySelector('.inspector [role="option"][aria-selected="true"]')?.textContent?.includes(path.split("/").pop()), target);
    assert.match(await selected.innerText(), new RegExp(target.split("/").pop().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });
  await check("a model list that arrives late does not take focus back from the composer", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.getProductivityModels.bind(cleoClient);
      window.modelCalls = 0;
      cleoClient.getProductivityModels = async (...args) => {
        window.modelCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 900));
        return original(...args);
      };
    });
    await page.getByTestId("new-thread").click();
    await page.getByTestId("runtime-selector").click();
    await page.getByTestId("runtime-menu").waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="runtime-menu"]'));
    const callsAtOpen = await page.evaluate(() => window.modelCalls);
    await page.keyboard.press("Control+L");
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    assert.equal(await focused(), "composer-input");
    // Let the delayed model answers land; the cursor stays where the user put it.
    await page.waitForFunction(() => window.modelCalls > 0);
    await page.waitForTimeout(1600);
    assert.ok((await page.evaluate(() => window.modelCalls)) >= callsAtOpen && callsAtOpen > 0, "the menu loaded models after opening");
    assert.equal(await focused(), "composer-input");
  });
  await check("a late model list leaves focus alone when the user's focus was in the menu first", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const original = cleoClient.getProductivityModels.bind(cleoClient);
      window.modelAnswers = 0;
      cleoClient.getProductivityModels = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 900));
        const models = await original(...args);
        window.modelAnswers += 1;
        return models;
      };
    });
    await page.getByTestId("new-thread").click();
    await page.getByTestId("runtime-selector").click();
    await page.getByTestId("runtime-menu").waitFor();
    // To the harness list and back, with the keyboard put on the heading before the menu places
    // it: the placement turn of the new page belongs to the user.
    await page.evaluate(async () => {
      const settle = async () => { for (let step = 0; step < 6; step += 1) await Promise.resolve(); };
      document.querySelector('[data-testid="runtime-harness-back"]').click();
      await settle();
      document.querySelector('[data-testid="runtime-harness"]').click();
      await settle();
      document.querySelector('[data-testid="runtime-harness-back"]').focus();
    });
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
    await page.waitForTimeout(120);
    assert.equal(await focused(), "runtime-harness-back", "the menu kept the user's focus on the heading");
    const answersBefore = await page.evaluate(() => window.modelAnswers);
    await page.keyboard.press("Control+L");
    assert.equal(await focused(), "composer-input");
    await page.waitForFunction((before) => window.modelAnswers > before, answersBefore, { timeout: 5000 });
    await page.waitForTimeout(300);
    assert.equal(await focused(), "composer-input");
  });
  await check("the 160-character memory caveat appears only when the library's text runs past the record", async page => {
    const results = await page.evaluate(async () => {
      const { compareRecordedMemory } = await import("/src/components/Inspector.tsx");
      const full = "偏".repeat(160);
      return [
        compareRecordedMemory(full, full),
        compareRecordedMemory(full, `${full}，以及之后补充的一句`),
        compareRecordedMemory(full, "改".repeat(160)),
        compareRecordedMemory("短的偏好", "短的偏好"),
        compareRecordedMemory("短的偏好", "短的偏好，补充一句"),
        compareRecordedMemory(full, undefined),
        compareRecordedMemory("😀".repeat(160), "😀".repeat(160)),
      ];
    });
    assert.deepEqual(results, ["same", "partial", "changed", "same", "changed", "missing", "same"]);
  });
  await check("Ctrl+/ opens the keyboard shortcut sheet", async page => {
    await page.keyboard.press("Control+/");
    await page.getByTestId("shortcuts-sheet").waitFor();
    const sheet = await page.getByTestId("shortcuts-sheet").innerText();
    assert.match(sheet, /引用项目文件/);
    assert.match(sheet, /插入运行或下轮发送/);
    // Every row is a label: none ends a clause or a sentence.
    assert.doesNotMatch(sheet, /[，。]/);
    await page.keyboard.press("Escape");
    await page.getByTestId("shortcuts-sheet").waitFor({ state: "hidden" });
  });
  await check("attachments: sent messages show chips, not a pasted file list, before and after sending", async page => {
    await page.evaluate(async () => {
      const { cleoClient } = await import("/src/services/cleoClient.ts");
      const { mockThumbnail } = await import("/src/services/mockData.ts");
      window.revealed = [];
      cleoClient.revealPath = async path => { window.revealed.push(path); };
      cleoClient.pickAttachments = async () => [
        { name: "pasted.png", path: "C:/tmp/pasted.png", mimeType: "image/png", size: 2048, thumbnail: mockThumbnail },
        { name: "notes.pdf", path: "C:/tmp/notes.pdf", mimeType: "application/pdf", size: 10240 },
      ];
    });
    await page.getByRole("button", { name: /^完成独立桌面 UI/ }).click();
    const history = page.getByTestId("message-attachments").first();
    await history.waitFor();
    assert.equal(await history.locator(".attachment-chip").count(), 2);
    assert.equal(await history.locator(".attachment-chip img").count(), 1);
    assert.equal(await history.locator(".attachment-chip").first().getAttribute("title"), "C:/Users/demo/Pictures/ui-reference.png");
    await history.locator(".attachment-chip").first().click();
    assert.deepEqual(await page.evaluate(() => window.revealed), ["C:/Users/demo/Pictures/ui-reference.png"]);
    assert.doesNotMatch(await page.getByTestId("conversation").innerText(), /Attached local files/);
    // The composer shows the same chips, with a thumbnail for the image, until the message is sent.
    await page.getByRole("button", { name: "添加附件", exact: true }).click();
    const composer = page.getByTestId("composer-attachments");
    assert.equal(await composer.locator(".attachment-chip").count(), 2);
    assert.equal(await composer.locator(".attachment-chip img").count(), 1);
    await page.getByTestId("composer-input").fill("看看这两个文件");
    await page.getByTestId("send-button").click();
    const sent = page.locator(".message-entry.user").filter({ hasText: "看看这两个文件" }).getByTestId("message-attachments");
    await sent.waitFor();
    assert.equal(await sent.locator(".attachment-chip").count(), 2);
    assert.equal(await sent.locator(".attachment-chip img").count(), 1);
    assert.equal(await sent.locator(".attachment-chip").last().getAttribute("title"), "C:/tmp/notes.pdf");
    await page.getByTestId("stop-button").waitFor({ state: "hidden" });
    assert.equal(await page.getByTestId("composer-attachments").count(), 0);
    assert.doesNotMatch(await page.getByTestId("conversation").innerText(), /Attached local files/);
  });
  if (process.env.CLEO_SMOKE_OUTPUT) await mkdir(process.env.CLEO_SMOKE_OUTPUT, { recursive: true });
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await server.close();
  assert.equal(dirname(scratch), resolve(tmpdir()));
  await rm(scratch, { recursive: true, force: true });
}
