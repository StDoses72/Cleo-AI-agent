import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";
import { snapshot } from "../src/services/mockData.ts";

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await mkdtemp(join(tmpdir(), "cleo-clients-"));
const server = await createServer({
  root: ui, cacheDir: join(scratch, "vite"), server: { host: "127.0.0.1", port: 0 },
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1"
    ? route.continue() : route.abort());
  await page.addInitScript(fixture => {
    const providers = [
      { id: "kimi", type: "acp", client: "kimi" },
      { id: "glm", type: "opencode_sdk" },
      { id: "minimax", type: "acp", client: "mcode" },
      { id: "qwen", type: "acp", client: "qwen" },
      { id: "legacy-minimax", type: "minimax_sdk" },
      { id: "legacy-qwen", type: "qwen_sdk" },
      { id: "copilot-sdk", type: "copilot_sdk" },
    ];
    fixture.threads = [];
    window.cleoDesktop = {
      request: async (method, params = {}) => {
        if (method === "load_workspace") return structuredClone(fixture);
        if (method === "load_memory") return { memories: fixture.memories, memoryOverview: fixture.memoryOverview };
        if (method === "get_runtime_catalog") return { defaultProductivityProvider: "kimi", productivityProviders: providers };
        if (method === "get_productivity_models") {
          if (params.provider === "copilot-sdk") throw Error("incompatible");
          const acp = providers.find(item => item.id === params.provider)?.type === "acp";
          return {provider: params.provider, source: acp ? "acp" : "config",
            models: [{id: "default", label: "Harness default", isDefault: true, supportedEfforts: []}]};
        }
        if (method === "get_model_settings") return {profiles: [], connections: [], activeAgent: "", activeDreamAgent: ""};
        if (method === "get_local_skills" || method === "get_pending_questions") return [];
        throw Error("Unexpected method " + method);
      },
      confirmHealthy: async () => {}, onStreamEvent: () => () => {},
      getUpdateState: async () => ({phase: "unsupported", currentVersion: "0.18.0"}), onUpdateState: () => () => {},
    };
  }, snapshot);
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByTestId("composer-input").waitFor();
  await page.getByTestId("runtime-selector").click();
  await page.getByTestId("runtime-harness-back").click();
  const row = name => page.getByTestId("runtime-harness").filter({hasText: name});
  await page.locator('[data-connection="unavailable"]').waitFor();
  assert(await row("Copilot SDK").isDisabled());
  assert.equal(await row("Qwen Code").getAttribute("data-connection"), "connected");
  assert.match(await row("Qwen Code").getAttribute("title"), /\/auth/);
  assert.match(await row("MiniMax Code").getAttribute("title"), /mcode login.*ACP/);
  await row("legacy-minimax").click();
  assert.match(await page.getByTestId("runtime-menu").innerText(), /Smart/);
  await page.getByTestId("runtime-harness-back").click();
  await row("legacy-qwen").click();
  await page.locator(".rp-model-id input").fill("local-test");
  await page.locator(".rp-model-id button").click();
  await page.getByTestId("runtime-menu").waitFor({state:"detached"});
  assert.match(await page.getByTestId("runtime-selector").innerText(), /local-test/);
  await page.getByRole("button", {name: /^(设置|Settings)$/}).click();
  await page.locator(".settings-modal nav button").filter({hasText:/模型连接|Model connections/}).click();
  const clients = page.getByTestId("task-clients");
  await clients.locator("summary").click();
  const description = await clients.innerText();
  for (const text of ["kimi login", "mcode login", "/auth", "zai-coding-plan", "COPILOT_CLI_PATH"])
    assert(description.includes(text), text);
  assert.deepEqual(errors, []);
  console.log("PASS: client availability, manual model ID, permission notice and settings guidance");
} finally {
  await browser?.close();
  await server.close();
  await rm(scratch, {recursive: true, force: true});
}
