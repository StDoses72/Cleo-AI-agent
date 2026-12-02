/** A message the harness never received is not lost (#183, #210), with controlled mock streams.
 *
 * 1. A is sent with an attachment, B is typed while A waits, and A fails before the harness takes
 *    it (another Codex client holds the session): the composer holds A then B, with A's file.
 * 2. A queued message whose turn the backend logged but the harness refused ("not-received")
 *    returns to the queue with its attachment, and is delivered once when sent again.
 * 3. "unknown" delivery: the message waits at the head of the queue under its first send's id;
 *    sending it again reuses that id, and a backend answer "already-delivered" ends it there.
 * 4. An unconfirmed message survives a window reload with its id and attachment, and sending it
 *    again is the same operation.
 * 5. A new task's first message that never reached the harness returns to that task's composer.
 * 6. An unconfirmed message offers neither steer nor edit, and what is queued after it is not
 *    sent on its own ahead of it; once it is settled the rest follows.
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
  // The mock streams live in the page: a reload needs them installed again.
  const install = async () => {
    await page.getByTestId("runtime-selector").waitFor();
    await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    // Each send takes the next scripted outcome; every call is recorded with what it carried.
    window.delivery = { sent: [], outcomes: [], hold: null };
    cleoClient.pickAttachments = async () => [{ name: "spec.txt", path: "mock-attachment://spec.txt",
      mimeType: "text/plain", size: 12 }];
    cleoClient.streamTurn = async function* (threadId, prompt, attachments, runId, timing) {
      const outcome = window.delivery.outcomes.shift() ?? "ok";
      window.delivery.sent.push({ threadId, prompt, attachments: attachments.map(item => item.path), outcome, timing, runId });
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
      if (outcome === "already-delivered") {
        yield { type: "delivery", status: "already-delivered" };
        yield { type: "error", message: "这条消息此前已送达 Codex，未重复发送。" };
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
  };
  await install();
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
  // The reason stays at the composer, whatever the conversation shows after it is read again.
  assert.match(await page.getByTestId("composer").getByRole("alert").innerText(), /另一个 Codex 客户端正在使用此会话/);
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

  // 3. Unknown delivery: kept under its first send's id; the retry reuses it.
  await script("unknown", "already-delivered");
  await input.fill("Maybe delivered");
  await input.press("Enter");
  await page.waitForFunction(() => window.delivery.sent.length === 6);
  await idle();
  assert.equal(await input.inputValue(), "", "not handed back to the composer for a fresh send");
  await queue.waitFor();
  assert.equal(await queue.locator(".queued-text").innerText(), "Maybe delivered");
  await queue.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForFunction(() => window.delivery.sent.length === 7);
  await idle();
  const attempts = (await sent()).filter(item => item.prompt === "Maybe delivered");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].runId, attempts[0].runId, "the retry is the same operation");
  assert.equal(await queue.count(), 0, "already delivered: nothing left to send");
  assert.equal(await input.inputValue(), "");
  // The same words typed again are a new operation.
  await input.fill("Maybe delivered");
  await input.press("Enter");
  await page.waitForFunction(() => window.delivery.sent.length === 8);
  await idle();
  const again = (await sent()).at(-1);
  assert.notEqual(again.runId, attempts[0].runId);

  // 4. An unconfirmed message is kept across a window reload under its first send's id.
  await script("unknown");
  await page.getByRole("button", { name: "添加附件", exact: true }).click();
  await input.fill("Kept across a reload");
  await input.press("Enter");
  await page.waitForFunction(() => window.delivery.sent.length === 9);
  await idle();
  await queue.waitFor();
  const kept = (await sent()).at(-1);
  await page.reload();
  await install();
  await queue.waitFor();
  assert.equal(await queue.locator(".queued-message").count(), 1);
  assert.equal(await queue.locator(".queued-text").innerText(), "Kept across a reload");
  assert.equal(await queue.locator(".queued-attachments").innerText(), "1");
  await queue.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForFunction(() => window.delivery.sent.length === 1);
  await idle();
  const afterReload = (await sent())[0];
  assert.equal(afterReload.runId, kept.runId, "after the reload it is still the same operation");
  assert.equal(afterReload.threadId, kept.threadId);
  assert.deepEqual(afterReload.attachments, ["mock-attachment://spec.txt"]);
  assert.equal(await queue.count(), 0);
  // Nothing stays saved once it is sent (the send returns a little after the run ends).
  await page.waitForFunction(() => localStorage.getItem("cleo-unconfirmed-sends") === null);

  // 5. A new task's first message that never reached the harness: back in that task's composer.
  await script("busy");
  await page.getByTestId("new-thread").click();
  await page.getByRole("button", { name: "添加附件", exact: true }).click();
  await input.fill("First message of a new task");
  await input.press("Enter");
  await page.waitForFunction(() => Boolean(window.delivery.hold));
  const newTask = (await sent()).at(-1).threadId;
  await page.evaluate(() => window.delivery.hold());
  await page.waitForFunction(() => document.querySelector("textarea").value === "First message of a new task");
  assert.equal(await page.getByTestId("composer-attachments").locator(".attachment-chip").count(), 1);
  await idle();
  await input.press("Enter");
  await page.waitForFunction(() => window.delivery.sent.length === 3);
  await idle();
  const resent = (await sent()).at(-1);
  assert.equal(resent.threadId, newTask, "the retry goes to the same new task");
  assert.equal(resent.prompt, "First message of a new task");
  assert.deepEqual(resent.attachments, ["mock-attachment://spec.txt"]);

  // 6. Nothing gets past an unconfirmed message: no steer, no edit, no automatic send.
  await script("unknown", "held");
  await input.fill("Unconfirmed U");
  await input.press("Enter");
  await page.waitForFunction(() => window.delivery.sent.length === 4);
  await idle();
  await queue.waitFor();
  const unconfirmed = (await sent()).at(-1);
  await input.fill("Run beside it");
  await input.press("Enter");
  await page.waitForFunction(() => Boolean(window.delivery.hold));
  await input.fill("Queued after");
  await input.press("Enter");
  const rows = queue.locator(".queued-message");
  await page.waitForFunction(() => document.querySelectorAll(".queued-message").length === 2);
  assert.deepEqual(await rows.locator(".queued-text").allInnerTexts(), ["Unconfirmed U", "Queued after"]);
  // The running task steers (the later message offers it); the unconfirmed one does not.
  assert.equal(await rows.nth(1).getByTestId("steer-queued").count(), 1);
  assert.equal(await rows.nth(1).getByRole("button", { name: "编辑", exact: true }).count(), 1);
  assert.equal(await rows.nth(0).getByTestId("steer-queued").count(), 0);
  assert.equal(await rows.nth(0).getByRole("button", { name: "编辑", exact: true }).count(), 0);
  assert.equal(await rows.nth(0).getByRole("button", { name: "移除", exact: true }).count(), 1);
  await page.evaluate(() => window.delivery.hold());
  await idle();
  await page.waitForTimeout(300);
  assert.equal((await sent()).length, 5, "the later message is not sent ahead on its own");
  assert.deepEqual(await rows.locator(".queued-text").allInnerTexts(), ["Unconfirmed U", "Queued after"]);
  assert.equal(await rows.nth(0).getByRole("button", { name: "编辑", exact: true }).count(), 0);
  // Sent again, it is the same operation; settled, the rest follows in order.
  await rows.nth(0).getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForFunction(() => window.delivery.sent.length === 7);
  await idle();
  const [settled, followed] = (await sent()).slice(-2);
  assert.equal(settled.prompt, "Unconfirmed U");
  assert.equal(settled.runId, unconfirmed.runId, "the retry is the same operation");
  assert.equal(followed.prompt, "Queued after");
  assert.notEqual(followed.runId, unconfirmed.runId);
  assert.equal(await queue.count(), 0);

  assert.deepEqual(errors, []);
  console.log("PASS: failed sends keep A, its file and B in order; refused queue returns; unknown retries reuse the operation and survive a reload; a new task's first message returns to it; nothing passes an unconfirmed message (mock UI)");
} finally {
  await browser?.close();
  await server.close();
}
