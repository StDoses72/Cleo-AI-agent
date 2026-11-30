/** A message the harness never received is not lost (#183, #210), with controlled mock streams.
 *
 * 1. A is sent with an attachment, B is typed while A waits, and A fails before the harness takes
 *    it (another Codex client holds the session): the composer holds A then B, with A's file.
 * 2. A queued message whose turn the backend logged but the harness refused ("not-received")
 *    returns to the queue with its attachment, and is delivered once when sent again.
 * 3. "unknown" delivery is not treated as a failure to resend: nothing returns to the composer.
 */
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
    // Each send takes the next scripted outcome; every call is recorded with what it carried.
    window.delivery = { sent: [], outcomes: [], hold: null };
    cleoClient.pickAttachments = async () => [{ name: "spec.txt", path: "mock-attachment://spec.txt",
      mimeType: "text/plain", size: 12 }];
    cleoClient.streamTurn = async function* (threadId, prompt, attachments, runId, timing) {
      const outcome = window.delivery.outcomes.shift() ?? "ok";
      window.delivery.sent.push({ prompt, attachments: attachments.map(item => item.path), outcome, timing });
      if (outcome === "busy") {
        await new Promise(resolve => { window.delivery.hold = resolve; });
        window.delivery.hold = null;
        throw new Error("另一个 Codex 客户端正在使用此会话。在那边结束或关闭后重试。");
      }
      const turnId = `turn-${window.delivery.sent.length}`;
      yield { type: "turn-started", item: { id: turnId, turnId, type: "message", role: "user", content: prompt, time: "" } };
      if (outcome === "refused") {
        yield { type: "delivery", status: "not-received" };
        yield { type: "error", message: "Codex refused the turn" };
        return;
      }
      if (outcome === "unknown") {
        yield { type: "delivery", status: "unknown" };
        yield { type: "error", message: "连接中断，暂时无法确认 Codex 是否收到消息。" };
        return;
      }
      yield { type: "delivery", status: "received" };
      yield { type: "upsert-item", item: { id: `${turnId}:answer`, turnId, type: "message", role: "assistant", content: `answer ${window.delivery.sent.length}`, time: "" } };
      if (outcome === "held") {
        await new Promise(resolve => { window.delivery.hold = resolve; });
        window.delivery.hold = null;
      }
      yield { type: "done", summary: "done" };
    };
  });
  const input = page.locator("textarea").first();
  const sent = () => page.evaluate(() => window.delivery.sent);
  const script = (...outcomes) => page.evaluate(list => { window.delivery.outcomes.push(...list); }, outcomes);
  const idle = () => page.waitForFunction(() => !document.querySelector('[data-testid="stop-button"]'));

  // 1. A fails before the harness takes it while B is being written.
  await script("busy");
  await page.getByRole("button", { name: "添加附件", exact: true }).click();
  await input.fill("Message A");
  await input.press("Enter");
  await page.waitForFunction(() => Boolean(window.delivery.hold));
  await input.fill("Message B");
  await page.evaluate(() => window.delivery.hold());
  await page.waitForFunction(() => document.querySelector("textarea").value.startsWith("Message A"));
  assert.equal(await input.inputValue(), "Message A\n\nMessage B");
  assert.equal(await page.getByTestId("composer-attachments").locator(".attachment-chip").count(), 1);
  const first = (await sent())[0];
  assert.deepEqual(first.attachments, ["mock-attachment://spec.txt"]);
  assert.ok(first.timing.clickedAt <= first.timing.requestedAt, "the send carries its click time");
  await idle();
  await input.press("Enter");
  await page.waitForFunction(() => window.delivery.sent.length === 2);
  await idle();
  const retried = (await sent())[1];
  assert.equal(retried.prompt, "Message A\n\nMessage B");
  assert.deepEqual(retried.attachments, ["mock-attachment://spec.txt"]);
  assert.equal(await input.inputValue(), "");

  // 2. A queued message the harness refused returns to the queue with its attachment.
  await script("held", "refused");
  await input.fill("Run that queues");
  await input.press("Enter");
  await page.waitForFunction(() => Boolean(window.delivery.hold));
  await page.getByRole("button", { name: "添加附件", exact: true }).click();
  await input.fill("Queued Q");
  await input.press("Enter");
  const queue = page.getByTestId("queued-messages");
  await queue.waitFor();
  await page.evaluate(() => window.delivery.hold());
  await page.waitForFunction(() => window.delivery.sent.length === 4);
  await idle();
  await queue.waitFor();
  assert.equal(await queue.locator(".queued-text").innerText(), "Queued Q");
  assert.equal(await queue.locator(".queued-attachments").innerText(), "1");
  await queue.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForFunction(() => window.delivery.sent.length === 5);
  await idle();
  assert.equal(await queue.count(), 0);
  const deliveries = (await sent()).filter(item => item.prompt === "Queued Q");
  assert.deepEqual(deliveries.map(item => item.outcome), ["refused", "ok"]);
  assert.deepEqual(deliveries[1].attachments, ["mock-attachment://spec.txt"]);

  // 3. Unknown delivery leaves nothing to resend by accident.
  await script("unknown");
  await input.fill("Maybe delivered");
  await input.press("Enter");
  await page.waitForFunction(() => window.delivery.sent.length === 6);
  await idle();
  assert.equal(await input.inputValue(), "");
  assert.equal(await queue.count(), 0);
  assert.equal((await sent()).filter(item => item.prompt === "Maybe delivered").length, 1);

  assert.deepEqual(errors, []);
  console.log("PASS: failed sends keep A, its file and B in order; refused queue returns; unknown is not resent (mock UI)");
} finally {
  await browser?.close();
  await server.close();
}
