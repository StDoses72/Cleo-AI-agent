/** The effort chip of a task shows that task's harness and model only, in every state on the way (#221).
 * Mock client in a real browser; the catalogs answer when the test says so, and every change of
 * the composer's runtime controls is recorded, so a state that lasts one frame is still seen. */
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = await createServer({ root, server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await server.listen();
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER
    || (existsSync(macChrome) ? macChrome : undefined), headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByTestId("runtime-selector").waitFor();
  await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    const { snapshot } = await import("/src/services/mockData.ts");
    // As the desktop reports them: Codex tasks can change speed, Claude tasks cannot.
    for (const thread of snapshot.threads) {
      if (thread.runtime?.provider === "codex") Object.assign(thread.runtime, { supportsFastMode: true, serviceTier: "default" });
      if (thread.runtime?.provider === "claude") Object.assign(thread.runtime, { supportsFastMode: false, serviceTier: null });
    }
    const catalogs = {
      claude: { provider: "claude", source: "sdk", models: [
        { id: "claude-opus-5-5", label: "Claude Opus 5.5", description: "", isDefault: true, defaultEffort: null, supportedEfforts: ["low", "medium", "high", "max"] },
        { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", description: "", isDefault: false, defaultEffort: null, supportedEfforts: ["low", "medium", "high"] },
      ] },
      codex: { provider: "codex", source: "sdk", models: [
        { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", description: "", isDefault: true, defaultEffort: "medium", supportedEfforts: ["low", "medium", "high", "xhigh"] },
      ] },
    };
    // Catalog answers wait until released; a provider not held answers at once.
    const fixture = window.capabilityFixture = { held: new Set(), waiting: [], log: [], updates: [] };
    const update = cleoClient.updateRuntime.bind(cleoClient);
    cleoClient.updateRuntime = async (threadId, change) => { fixture.updates.push([threadId, change]); return update(threadId, change); };
    cleoClient.getProductivityModels = async (provider) => {
      if (fixture.held.has(provider)) await new Promise(resolve => fixture.waiting.push({ provider, resolve }));
      return structuredClone(catalogs[provider] ?? { provider, source: "sdk", models: [] });
    };
    fixture.release = (provider) => {
      fixture.held.delete(provider);
      for (const entry of fixture.waiting.filter(item => item.provider === provider)) entry.resolve();
      fixture.waiting = fixture.waiting.filter(item => item.provider !== provider);
    };
    // Every state of the controls: harness · model on the pill, and the effort chip's text.
    const read = () => {
      const pill = document.querySelector('[data-testid="runtime-selector"] span')?.textContent ?? "";
      const chip = document.querySelector('[data-testid="effort-selector"]');
      const row = document.querySelector(".thread-row.active")?.textContent?.trim().slice(0, 24) ?? "(draft)";
      return `${row} | ${pill} | ${chip ? `${chip.textContent.trim()}${chip.disabled ? " (disabled)" : ""}` : "-"}`;
    };
    let last = "";
    const record = () => { const state = read(); if (state !== last) fixture.log.push(last = state); };
    new MutationObserver(record).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    record();
  });
  const log = () => page.evaluate(() => window.capabilityFixture.log.splice(0));
  const hold = (...providers) => page.evaluate((list) => list.forEach(item => window.capabilityFixture.held.add(item)), providers);
  const release = (provider) => page.evaluate((item) => window.capabilityFixture.release(item), provider);
  const settle = () => page.waitForTimeout(600);
  const thread = (title) => page.locator(".thread-row").filter({ hasText: title }).first();
  // Delegated subtasks are not listed in the sidebar; search opens them directly.
  const subtask = async (title) => {
    await page.getByTestId("open-search").click();
    await page.getByRole("combobox", { name: "搜索命令" }).fill(title);
    await page.getByRole("option", { name: new RegExp(title) }).click();
  };
  const fastOnClaude = (states) => states.filter(state => / claude · /.test(state) && /fast|快速/i.test(state.split(" | ")[2]));
  const report = (label, states) => console.log(`${label}\n  ${states.join("\n  ")}`);

  const updates = () => page.evaluate(() => window.capabilityFixture.updates.splice(0));
  const chip = page.getByTestId("effort-selector");
  const effortMenu = page.getByTestId("effort-menu");
  const trigger = page.getByTestId("runtime-selector");
  const menu = page.getByTestId("runtime-menu");
  const choose = async (provider, model) => {
    await trigger.click();
    await menu.getByTestId("runtime-harness-back").click();
    await menu.locator('[data-testid="runtime-harness"][data-connection="connected"]').filter({ hasText: provider }).click();
    await menu.getByTestId("runtime-model").filter({ hasText: model }).click();
    await menu.waitFor({ state: "detached" });
  };
  const newTask = () => page.keyboard.press(process.platform === "darwin" ? "Meta+n" : "Control+n");
  const chipOf = (state) => state.split(" | ")[2];
  const seen = [];

  // 1. A Codex draft on screen, then a Claude task opened for the first time while Claude's models load:
  // the chip waits, disabled, and then reads "Default" (Claude's catalog leaves the effort to the model).
  await newTask();
  await settle();
  await log();
  await hold("claude");
  await subtask("侧栏与导航重构");
  await settle();
  const opening = await log();
  await release("claude");
  await settle();
  const opened = await log();
  report("first open", [...opening, "-- models arrive --", ...opened]);
  assert.ok(opening.length && opening.filter(state => / claude · /.test(state)).every(state => chipOf(state) === "加载中… (disabled)"), "the chip waits while Claude's models load");
  assert.equal(chipOf(opened.at(-1)), "默认");
  seen.push(...opening, ...opened);

  // 2. From a Codex task to a Claude task whose models are known.
  await thread("修正 Codex 用量显示").click();
  await settle();
  await log();
  await thread("统一 managed 与 native sessions").click();
  await settle();
  const known = await log();
  report("codex task -> claude task", known);
  assert.equal(chipOf(known.at(-1)), "默认");
  seen.push(...known);

  // 3. Claude's models are read again (the harness menu checks every harness): the chip keeps what it knows.
  await hold("claude");
  await trigger.click();
  await settle();
  await page.keyboard.press("Escape");
  await release("claude");
  await settle();
  const refreshed = await log();
  report("catalog read again", refreshed);
  assert.ok(refreshed.every(state => chipOf(state) === "默认"), "the chip stays on Claude's options while they are read again");
  seen.push(...refreshed);

  // 4. A Claude effort is picked and sent as an effort alone.
  await updates();
  await chip.click();
  await effortMenu.getByRole("menuitemradio", { name: "高", exact: true }).click();
  await settle();
  assert.deepEqual(await updates(), [["session-hub", { effort: "high" }]]);
  assert.equal(await chip.locator("span").first().innerText(), "高");
  seen.push(...await log());

  // 5. A new task: the draft starts on Codex, and Claude is picked.
  await newTask();
  await settle();
  await log();
  await choose("claude", "Claude Sonnet 5.5");
  await settle();
  const drafted = await log();
  report("draft codex -> claude", drafted);
  seen.push(...drafted);

  // 6. A Codex task switched to Claude: the chip reads as the task will after the handoff.
  await thread("修正 Codex 用量显示").click();
  await settle();
  await log();
  await choose("claude", "Claude Opus 5.5");
  await settle();
  const picked = await log();
  report("codex task picks claude", picked);
  seen.push(...picked);

  // 7. A Codex task still has its speed control, and Fast is sent as a speed.
  await subtask("补充回归测试");
  await settle();
  await updates();
  assert.notEqual(await chip.locator("span").first().innerText(), "默认");
  await chip.click();
  await effortMenu.locator('[data-tier="fast"]').click();
  await settle();
  assert.deepEqual((await updates()).map(([, change]) => change), [{ serviceTier: "fast" }]);

  const wrong = seen.filter(state => / claude · /.test(state) && /fast|快速/i.test(chipOf(state)));
  assert.deepEqual(wrong, [], "a Claude task offered Fast mode");
  assert.deepEqual(errors, []);
  console.log("runtime capability checks passed");
} finally {
  await browser?.close();
  await server.close();
}
