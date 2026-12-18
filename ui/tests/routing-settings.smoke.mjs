import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

// Exercise the real settings navigation with the existing offline mock client.
const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-routing-ui-"));
const server = await createServer({ root: ui, cacheDir: join(scratch, "vite"), server: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(10_000);
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByTestId("composer-input").waitFor();
  await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    const save = cleoClient.saveRoutingSettings.bind(cleoClient);
    cleoClient.saveRoutingSettings = update => {
      window.savedSettings = update;
      return save(update);
    };
  });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "蜂群协作", exact: true }).click();
  await dialog.getByText("模型选择参考", { exact: true }).waitFor();
  assert.equal(await dialog.getByLabel(/保守回退模型|评估器模型|路由执行权限|子任务分配方式/).count(), 0);
  await dialog.getByText("暂无数据", { exact: false }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "更新数据", exact: true }).isDisabled(), true);
  await dialog.getByRole("button", { name: "参考模型", exact: true }).click();
  const search = dialog.getByRole("combobox", { name: "搜索参考模型", exact: true });
  await search.fill("demo");
  assert.equal(await dialog.getByRole("option", { name: /demo/ }).count(), 1);
  await search.fill("fixture-no-match");
  await dialog.getByText("没有找到匹配的模型", { exact: true }).waitFor();
  await search.press("Escape");
  assert.equal(await dialog.getByRole("button", { name: "参考模型", exact: true }).getAttribute("aria-expanded"), "false");
  const toggle = dialog.getByRole("checkbox", { name: "允许自动启动蜂群", exact: true });
  assert.equal(await toggle.isChecked(), true);
  await toggle.uncheck();
  await dialog.getByLabel("优先考虑", { exact: true }).selectOption("cost");
  await dialog.getByText("模型档位与评测校准", { exact: true }).click();
  await dialog.getByLabel(/demo.*能力档位/).selectOption("balanced");
  await dialog.getByRole("checkbox", { name: "按任务统计用量", exact: true }).check();
  await dialog.getByRole("button", { name: "保存设置", exact: true }).click();
  await dialog.getByText("已保存", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(JSON.stringify(window.savedSettings))), {
    revision: "mock", preference: "cost", defaultMode: "manual", taskTrackingEnabled: true,
    candidates: [{ id: "codex/demo@high", enabled: true, tier: "balanced" }],
  });
  await dialog.getByRole("button", { name: "刷新模型目录", exact: true }).click();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await dialog.getByLabel("优先考虑", { exact: true }).inputValue(), "cost");
  assert.equal(await dialog.getByRole("checkbox", { name: "按任务统计用量", exact: true }).isChecked(), true);
  assert.equal(await dialog.getByLabel(/demo.*能力档位/).inputValue(), "balanced");
  await dialog.getByText("模型档位与评测校准", { exact: true }).click();
  await dialog.getByText("数据连接设置", { exact: true }).click();
  assert.equal(await dialog.getByLabel("Artificial Analysis API Key").count(), 1);
  await dialog.getByText("数据连接设置", { exact: true }).click();
  await dialog.locator(".settings-scroll").evaluate(element => element.scrollTo(0, 0));
  await mkdir(join(ui, "output/routing"), { recursive: true });
  await page.screenshot({ path: join(ui, "output/routing/settings-offline.png") });
  await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.locator("#inspector-tab-details").click();
  const mode = page.getByTestId("swarm-mode");
  await mode.and(page.locator(":enabled")).waitFor();
  assert.equal(await mode.isChecked(), false, "The open chat reflects the changed Swarm default");
  await mode.check();
  await mode.and(page.locator(":enabled")).waitFor();
  assert.equal(await mode.isChecked(), true, "This chat can override the default");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ status: "passed", swarmSettings: true, saveAndReload: true, advisoryBenchmarks: true, paidModelTurns: 0 }));
} finally {
  await browser?.close();
  await server.close();
  assert.equal(dirname(scratch), resolve(tmpdir()));
  await rm(scratch, { recursive: true, force: true });
}
