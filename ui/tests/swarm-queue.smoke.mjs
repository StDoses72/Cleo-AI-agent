import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const server = await createServer({ root: fileURLToPath(new URL("../", import.meta.url)), logLevel: "error",
  server: { host: "127.0.0.1", port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CLEO_TEST_BROWSER, headless: true });
  const page = await browser.newPage({ viewport: { width: 1260, height: 850 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(server.resolvedUrls.local[0]);
  const input = page.getByTestId("composer-input");
  const queue = page.getByTestId("queued-messages");
  await input.waitFor();
  await page.evaluate(async () => {
    const { cleoClient } = await import("/src/services/cleoClient.ts");
    window.resetScenario = mode => {
      Object.assign(window, { mode, attempts: [], delivered: [], reviewFinished: false,
        releaseParent: null, releaseReview: null, rejectSend: null });
    };
    cleoClient.pickAttachments = async () => [{ name:"a.txt", path:"mock-attachment://a.txt", size:3, mimeType:"text/plain" }];
    cleoClient.streamTurn = async function* (threadId, prompt, attachments, runId) {
      const start = {type:"turn-started",item:{id:runId,turnId:runId,type:"message",role:"user",content:prompt,time:""}};
      if (prompt === "delegate") {
        yield start;
        await new Promise(resolve => { window.releaseParent = resolve; });
        yield {type:"done",summary:"delegated"};
        if (window.mode !== "worker-first") yield {type:"swarm-background",backgroundRunId:runId};
        yield {type:"swarm-resumed",runId};
        yield {type:"turn-started",item:{id:"wake",type:"notice",title:"Reviewing results",tone:"info",detail:""}};
        await new Promise(resolve => { window.releaseReview = resolve; });
        yield {type:"done",summary:"reviewed"};
        return;
      }
      window.attempts.push(runId);
      if (!window.reviewFinished) {
        await new Promise(resolve => { window.rejectSend = resolve; });
        if (window.mode === "busy") throw new Error("The current run has not ended.");
        yield {type:"delivery",status:window.mode};
        yield {type:"error",message:"late receipt"};
        return;
      }
      window.delivered.push([prompt, attachments.map(item=>item.path)]);
      yield start;
      yield {type:"delivery",status:"received"};
      yield {type:"done",summary:"delivered"};
    };
  });
  for (const mode of ["busy", "worker-first", "received", "unknown"]) {
    await page.evaluate(mode => window.resetScenario(mode), mode);
    await input.fill("delegate");
    await input.press("Enter");
    await page.waitForFunction(() => !!window.releaseParent);
    await page.getByRole("button", { name:"添加附件", exact:true }).click();
    await input.fill("keep this prompt");
    await input.press("Enter");
    await queue.waitFor();
    await input.fill("unsent draft");
    await page.evaluate(() => window.releaseParent());
    await page.waitForFunction(() => !!window.releaseReview);
    if (mode === "worker-first") {
      assert.equal(await page.evaluate(() => window.attempts.length), 0);
    } else {
      await page.waitForFunction(() => !!window.rejectSend);
      await page.evaluate(() => window.rejectSend());
    }
    if (mode !== "received") {
      await queue.waitFor();
      assert.equal(await queue.locator(".queued-text").innerText(), "keep this prompt");
    } else await queue.waitFor({state:"detached"});
    await page.evaluate(() => { window.reviewFinished = true; window.releaseReview(); });
    if (mode === "unknown" || mode === "received") {
      await page.getByTestId("send-button").waitFor();
      assert.equal(await page.evaluate(() => window.attempts.length), 1, "No automatic duplicate");
      if (mode === "unknown") {
        await queue.getByRole("button", { name:"发送", exact:true }).click();
        await page.waitForFunction(() => window.attempts.length === 2);
        assert.ok(await page.evaluate(() => window.attempts[0] === window.attempts[1]));
      }
    }
    if (mode !== "received") {
      await page.waitForFunction(() => window.delivered.length > 0);
      assert.deepEqual(await page.evaluate(() => window.delivered), [["keep this prompt", ["mock-attachment://a.txt"]]]);
    }
    await page.getByTestId("send-button").waitFor();
    assert.equal(await queue.count(), 0);
    assert.equal(await input.inputValue(), "unsent draft");
  }
  assert.deepEqual(errors, []);
  console.log("PASS: a Swarm wake cannot consume the queued prompt, file or newer draft");
} finally {
  await browser?.close();
  await server.close();
}
