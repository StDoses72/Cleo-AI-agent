import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

let server;
let catalog;
let clientGuide;
let usageHarnesses;
let i18n;
let ConnectionDetails;
let ConnectionWizard;
const previousWindow = globalThis.window;

before(async () => {
  globalThis.window = { cleoDesktop: {} };
  server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)),
    server: { middlewareMode: true }, appType: "custom" });
  i18n = await server.ssrLoadModule("/electron/i18n.mjs");
  catalog = await server.ssrLoadModule("/src/components/model-settings/catalog.ts");
  ({ clientGuide, usageHarnesses } = await server.ssrLoadModule("/src/task-clients.ts"));
  ({ ConnectionDetails } = await server.ssrLoadModule("/src/components/model-settings/ConnectionDetails.tsx"));
  ({ ConnectionWizard } = await server.ssrLoadModule("/src/components/model-settings/ConnectionWizard.tsx"));
});
after(async () => {
  i18n?.setLanguage("zh-CN");
  await server?.close();
  if (previousWindow === undefined) delete globalThis.window;
  else globalThis.window = previousWindow;
});

const profile = { name: "agy", backend: "antigravity", provider: "antigravity", model: "default", models: ["default"], hasApiKey: false };
const settings = { activeAgent: "", profiles: [profile] };
const noop = () => {};

test("the Antigravity account is listed apart from Gemini CLI and the Google API key", () => {
  const { accounts, apiProviders, billingLabel, providerInfo } = catalog;
  assert.equal(accounts.antigravity.name, "Antigravity");
  assert.notEqual(accounts.antigravity.name, accounts.gemini.name);
  assert.notEqual(accounts.antigravity.billing, accounts.gemini.billing);
  assert.equal(apiProviders.some(item => item.id === "antigravity"), false);
  assert.equal(providerInfo(profile).name, "Antigravity");
  assert.equal(billingLabel(profile), "使用所选 Google 套餐的额度");
  assert.match(accounts.antigravity.note, /不使用 Gemini API 密钥/);
});

test("connection details show the usage source, and the plan only when the client names it", () => {
  const render = status => renderToStaticMarkup(createElement(ConnectionDetails, {
    profile, settings, busy: false, status, onStatus: noop, onApply: noop, onReconnect: noop, onClose: noop,
  }));
  const named = render({ state: "connected", plan: "Google AI Pro" });
  assert.match(named, /Antigravity/);
  assert.match(named, /使用所选 Google 套餐的额度/);
  assert.match(named, /客户端检查通过/);
  assert.match(named, /<dt>套餐<\/dt><dd>Google AI Pro<\/dd>/);
  const unnamed = render({ state: "connected" });
  assert.doesNotMatch(unnamed, /<dt>套餐<\/dt>/);
  assert.doesNotMatch(unnamed, /Google AI/);
});

test("signing in again uses the generic account flow with the Google login", () => {
  const html = renderToStaticMarkup(createElement(ConnectionWizard, {
    existing: profile, settings, busy: false, onApply: noop, onDone: noop,
  }));
  assert.match(html, /Antigravity/);
  assert.match(html, /使用 Google 账号登录/);
  assert.match(html, /不使用 Gemini API 密钥/);
  assert.doesNotMatch(html, /agy login/);
});

test("the built-in Antigravity clients name their billing; custom IDs stay as written", () => {
  const acp = clientGuide({ id: "antigravity", type: "acp", client: "agy" });
  assert.equal(acp.label, "Antigravity · Google 账号");
  assert.match(acp.help, /按所选 Google 套餐计算/);
  assert.match(acp.help, /模型连接/);
  assert.doesNotMatch(acp.help, /agy login/);

  const sdk = clientGuide({ id: "antigravity-sdk", type: "antigravity_sdk" });
  assert.equal(sdk.label, "Antigravity SDK · API");
  assert.match(sdk.help, /API 密钥/);
  assert.match(sdk.help, /不使用 Google 账号的套餐额度/);

  assert.equal(clientGuide({ id: "my-agy", type: "acp", client: "agy" }).label, "my-agy");
  assert.equal(clientGuide({ id: "work-sdk", type: "antigravity_sdk" }).label, "work-sdk");
  // A name alone never selects the Antigravity account.
  const other = clientGuide({ id: "antigravity", type: "acp", client: "opencode" });
  assert.equal(other.label, "antigravity");
  assert.doesNotMatch(other.help, /Google/);
});

test("only the built-in agy client adds Antigravity to the plan windows", () => {
  const listed = providers => usageHarnesses(providers).map(item => item.provider);
  assert.deepEqual(listed(undefined), ["codex", "claude"]);
  assert.deepEqual(usageHarnesses([{ id: "antigravity", type: "acp", client: "agy" }]).at(-1), { provider: "antigravity", label: "Antigravity" });
  for (const provider of [
    { id: "antigravity", type: "acp", client: "opencode" },
    { id: "antigravity", type: "antigravity_sdk" },
    { id: "antigravity-sdk", type: "antigravity_sdk" },
    { id: "my-agy", type: "acp", client: "agy" },
  ]) assert.deepEqual(listed([provider]), ["codex", "claude"], JSON.stringify(provider));
});

test("no copy promises that there is no extra charge", () => {
  for (const language of ["zh-CN", "en"]) {
    const copy = i18n.translator(language);
    const text = ["taskClients.agy", "catalog.uses_google_plan_quota", "catalog.antigravity_sign_in_note"].map(key => copy(key)).join(" ");
    assert.doesNotMatch(text, /免费|不按 API|额外费用|not API billing|no API usage|free/i);
  }
});

test("English copy keeps the plan and API billing apart", () => {
  const en = i18n.translator("en");
  assert.match(en("taskClients.agy"), /follows your Google plan/);
  assert.doesNotMatch(en("taskClients.agy"), /agy login/);
  assert.match(en("taskClients.agySdk"), /separate from your Google account plan/);
  assert.equal(en("catalog.uses_google_plan_quota"), "Uses your Google plan's quota");
  i18n.setLanguage("en");
  try {
    assert.equal(clientGuide({ id: "antigravity", type: "acp", client: "agy" }).label, "Antigravity · Google account");
  } finally { i18n.setLanguage("zh-CN"); }
});
