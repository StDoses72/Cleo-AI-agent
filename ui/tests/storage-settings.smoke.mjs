import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";
import { snapshot } from "../src/services/mockData.ts";

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-storage-settings-"));
const server = await createServer({ root: ui, cacheDir: join(scratch, "vite"), server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const init = fixture => {
    const GiB = 1024 ** 3;
    const control = window.storageTest = { reclaimed: [] };
    const runtime = (key, patch) => ({ id: `online-runtime:${key}`, kind: "online-runtime", path: `/rt/online/${key}`, bytes: 1.4 * GiB,
      policy: "automatic", owners: [], evidence: [], ...patch });
    let entries = [
      runtime("a".repeat(64), { version: "0.15.1", action: "keep", ownership: "in-use", reason: "当前运行的 Cleo 使用的运行环境",
        owners: [{ label: "当前运行的 Cleo", evidence: "current-program" }, { label: "从 /Applications/Cleo.app 启动过的 Cleo 0.15.1", evidence: "launch-registry" }] }),
      runtime("b".repeat(64), { version: "0.15.0", action: "keep", ownership: "unknown", confirmable: true, instance: "7:1700000000000",
        reason: "已登记的使用者已退役（/old/Cleo.app/Contents/Resources 已不存在）；未登记的旧安装可能仍在使用",
        evidence: [{ kind: "installation-removed", detail: "/old/Cleo.app/Contents/Resources 已不存在" }] }),
      runtime("c".repeat(64), { version: "9.9.9", action: "keep", ownership: "unknown", confirmable: true, instance: "42:1700000000000",
        reason: "已完成的运行环境；旧安装器支持自定义程序位置，无法确认无人使用" }),
      runtime("d".repeat(64), { version: null, action: "keep", ownership: "unknown", reason: "已完成的运行环境；旧安装器支持自定义程序位置，无法确认无人使用" }),
      // Copies in another runtime root: not confirmable here, with and without evidence about registered users.
      runtime("e".repeat(64), { id: `online-runtime:f00d/${"e".repeat(64)}`, path: `/sys/online/${"e".repeat(64)}`, version: "0.14.0",
        action: "keep", ownership: "unknown", elsewhere: true, reason: "x" }),
      runtime("f".repeat(64), { id: `online-runtime:f00d/${"f".repeat(64)}`, path: `/sys/online/${"f".repeat(64)}`, version: "0.14.1",
        action: "keep", ownership: "unknown", elsewhere: true, reason: "x",
        evidence: [{ kind: "installation-removed", detail: "/gone/Cleo.app 已不存在" }] }),
      { id: "package-cache:mac/pip-cache", kind: "package-cache", path: "/sys/online/pip-cache", bytes: 42, action: "reclaim",
        requiresAdmin: true, instance: "13:45", policy: "manual", reason: "回收需要管理员授权" },
      { id: "backup:apply-1", kind: "backup", path: "/control/backups/apply-1", bytes: 0.1 * GiB, action: "reclaim", policy: "manual",
        reason: "旧版切换前留下的数据副本，回退不需要" },
    ];
    const inventory = () => ({ computedAt: 1, dataHome: "/home", controlRoot: "/control", entries,
      totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
      reclaimableBytes: entries.filter(entry => entry.action === "reclaim").reduce((sum, entry) => sum + entry.bytes, 0),
      automaticBytes: 0, pending: [], lastCleanup: null });
    window.cleoDesktop = {
      request: async (method, params = {}) => {
        if (method === "load_workspace") return fixture;
        if (method === "load_memory") return { memories: fixture.memories, memoryOverview: fixture.memoryOverview };
        if (method === "load_thread") return fixture.threads.find(thread => thread.id === params.thread_id);
        if (method === "get_pending_questions") return [];
        if (method === "get_runtime_catalog") return { nonProductivityProfiles: [], defaultNonProductivityProfile: "", defaultProductivityProvider: "codex", productivityProviders: [] };
        if (method === "get_productivity_models") return { provider: "codex", source: "sdk", models: [] };
        if (method === "get_model_settings") return { profiles: [], connections: [], activeAgent: "", activeDreamAgent: "" };
        if (method === "get_agent_instructions") return { content: "", path: "AGENTS.md", exists: false };
        throw new Error(`Unhandled fixture method: ${method}`);
      },
      confirmHealthy: async () => {}, onStreamEvent: () => () => {},
      getUpdateState: async () => ({ phase: "up-to-date", currentVersion: "0.15.1", latestVersion: "0.15.1", downloadedBytes: 0, totalBytes: 0, error: null }),
      onUpdateState: () => () => {},
      storageInventory: async () => inventory(),
      reclaimStorage: async copies => {
        control.copies = copies;
        return { removed: [], failed: [], freedBytes: 0, inventory: inventory(), adminError: "已取消管理员授权。系统文件已保留。" };
      },
      reclaimStorageEntry: async (id, instance) => {
        control.reclaimed.push(`${id}@${instance}`);
        const entry = entries.find(item => item.id === id);
        entries = entries.filter(item => item.id !== id);
        return { removed: [id], failed: [], freedBytes: entry.bytes, estimatedBytes: entry.bytes, diskFreedBytes: 1.2 * GiB, inventory: inventory() };
      },
    };
  };
  await page.addInitScript(init, snapshot);
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByTestId("composer-input").waitFor();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settings.getByRole("button", { name: "存储与维护", exact: true }).click();
  await settings.getByText("占用明细", { exact: true }).click();
  const item = key => settings.locator("li", { has: page.getByText(`/rt/online/${key.repeat(64)}`, { exact: true }) });
  // Each online runtime names its status and the evidence for it (#141).
  await item("a").getByText("在用", { exact: true }).waitFor();
  await item("a").getByText("从 /Applications/Cleo.app 启动过的 Cleo 0.15.1", { exact: true }).waitFor();
  // Facts about registered users are shown as such; the runtime's ownership stays unknown.
  await item("b").getByText("归属未知", { exact: true }).waitFor();
  await item("b").getByText("已登记的使用者已退役", { exact: false }).first().waitFor();
  await item("b").getByText("/old/Cleo.app/Contents/Resources 已不存在", { exact: true }).waitFor();
  assert.equal(await item("b").getByText("已退役", { exact: true }).count(), 0);
  assert.equal(await item("b").getByRole("button", { name: "回收", exact: true }).count(), 1);
  // Copies in another root say where they can be reclaimed, beside their basis, and offer no button here.
  const elsewhere = (key) => settings.locator("li", { has: page.getByText(`/sys/online/${key.repeat(64)}`, { exact: true }) });
  for (const [key, basis] of [["e", "未找到使用它的程序"], ["f", "已登记的使用者已退役"]]) {
    await elsewhere(key).getByText(basis, { exact: false }).first().waitFor();
    await elsewhere(key).getByText("位于另一个运行环境目录，需在从该目录运行的 Cleo 中回收", { exact: true }).waitFor();
    assert.equal(await elsewhere(key).getByRole("button", { name: "回收", exact: true }).count(), 0);
  }
  await elsewhere("f").getByText("/gone/Cleo.app 已不存在", { exact: true }).waitFor();
  await item("c").getByText("归属未知", { exact: true }).waitFor();
  await item("c").getByText("未找到使用它的程序", { exact: false }).waitFor();
  // Old data copies say rollback does not need them (#166).
  await settings.getByText("旧版切换前留下的数据副本，回退不需要", { exact: true }).waitFor();
  assert.equal(await item("a").getByRole("button", { name: "回收", exact: true }).count(), 0);
  assert.equal(await item("d").getByRole("button", { name: "回收", exact: true }).count(), 0, "only confirmable entries offer it");
  // Declining the confirmation reclaims nothing; accepting reclaims exactly that runtime.
  page.once("dialog", dialog => { assert.match(dialog.message(), /未找到使用它的程序/); assert.match(dialog.message(), /\/rt\/online\/c{64}/); void dialog.dismiss(); });
  await item("c").getByRole("button", { name: "回收", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.storageTest.reclaimed), []);
  page.once("dialog", dialog => void dialog.accept());
  await item("c").getByRole("button", { name: "回收", exact: true }).click();
  // The deleted size is an estimate from file sizes; the measured free-space change is reported separately.
  await settings.getByText("已删除约 1.40 GB（按文件大小估算），磁盘可用空间增加 1.20 GB。", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.storageTest.reclaimed), [`online-runtime:${"c".repeat(64)}@42:1700000000000`]);
  assert.equal(await item("c").count(), 0);
  assert.deepEqual(errors, []);

  page.once("dialog", dialog => void dialog.accept());
  await settings.getByRole("button", { name: /^清理 [0-9]/ }).click();
  await settings.getByText("已取消管理员授权。系统文件已保留。").waitFor();
  assert.deepEqual(await page.evaluate(() => window.storageTest.copies),
    [{ id: "package-cache:mac/pip-cache", instance: "13:45" }]);

  // The same in English.
  const english = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  english.setDefaultTimeout(6000);
  english.on("pageerror", error => errors.push(error.message));
  await english.addInitScript(() => { window.cleoWindow = { language: "en", platform: "darwin", setTheme() {}, setBadge() {} }; });
  await english.addInitScript(init, snapshot);
  await english.goto(server.resolvedUrls.local[0]);
  await english.getByTestId("composer-input").waitFor();
  const en = english.getByRole("dialog", { name: "Settings", exact: true });
  await english.getByRole("button", { name: "Settings", exact: true }).click();
  await en.getByRole("button", { name: "Storage and maintenance", exact: true }).click();
  await en.getByText("Storage breakdown", { exact: true }).click();
  const row = (prefix, key) => en.locator("li", { has: english.getByText(`${prefix}${key.repeat(64)}`, { exact: true }) });
  for (const [key, basis] of [["e", "No program found that uses it"], ["f", "Registered users have retired"]]) {
    await row("/sys/online/", key).getByText(basis, { exact: false }).first().waitFor();
    await row("/sys/online/", key).getByText("In another runtime folder; reclaim it from a Cleo that runs from there", { exact: true }).waitFor();
    assert.equal(await row("/sys/online/", key).getByRole("button", { name: "Reclaim", exact: true }).count(), 0);
  }
  // A copy in the current root can still be confirmed.
  assert.equal(await row("/rt/online/", "b").getByRole("button", { name: "Reclaim", exact: true }).count(), 1);
  assert.deepEqual(errors, []);
  console.log("PASS: storage page shows runtime ownership with its evidence, says where other-root copies are reclaimed (zh/en), and reclaims an unknown runtime only after confirmation");
} finally {
  await browser?.close(); await server.close();
  assert.equal(dirname(scratch), resolve(tmpdir()));
  await rm(scratch, { recursive: true, force: true });
}
