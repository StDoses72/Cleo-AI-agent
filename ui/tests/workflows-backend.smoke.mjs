// The real app against the real backend: a saved workflow is started from the library, runs
// through a scripted ACP harness, and shows as one card with a session per node. A node's
// session opened while the node works follows it live, and reads the same once it is over.
// Needs the backend's Python environment (CLEO_TEST_PYTHON, default ../.venv/bin/python) and,
// on Linux without a display, xvfb-run with ELECTRON_DISABLE_SANDBOX=1.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright";

const ui = resolve(import.meta.dirname, "..");
const repository = resolve(ui, "..");
const python = process.env.CLEO_TEST_PYTHON ?? join(repository, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const root = mkdtempSync(join(tmpdir(), "cleo-workflows-backend-"));

// The same isolated home and scripted harness the backend's own scenario tests use.
execFileSync(python, ["-c", `
import json, sys
from pathlib import Path
from tests.characterization.support.home import build_home
from tests.characterization.test_workflows import _node, _workflow
home = build_home(Path(sys.argv[1]), "http://127.0.0.1:9/v1")
flows = home.home / "data" / "workflows"
flows.mkdir(parents=True)
definition = _workflow()
for index, node in enumerate(definition["nodes"]):
    node.update(x=48, y=120 + index * 104)
definition["start"], definition["end"] = {"x": 120, "y": 48}, {"x": 120, "y": 340}
(flows / "wf-two-steps.json").write_text(json.dumps(definition), encoding="utf-8")
# Two nodes side by side; the Writer stops after each step until the user answers.
writer, reader = _node("write", "Writer"), _node("read", "Reader")
writer["instructions"] += " [[live]]"
writer.update(x=48, y=120)
reader.update(x=280, y=120)
side = {**definition, "id": "wf-side-by-side", "name": "Side by side", "nodes": [writer, reader],
        "edges": [{"id": "e0", "from": "start", "to": "write"}, {"id": "e1", "from": "start", "to": "read"},
                  {"id": "e2", "from": "write", "to": "end"}, {"id": "e3", "from": "read", "to": "end"}],
        "start": {"x": 200, "y": 48}, "end": {"x": 200, "y": 280}}
(flows / "wf-side-by-side.json").write_text(json.dumps(side), encoding="utf-8")
(Path(sys.argv[1]) / "env.json").write_text(json.dumps(home.env()), encoding="utf-8")
`, root], { cwd: repository });

const app = await electron.launch({ args: [".", `--user-data-dir=${join(root, "electron")}`], cwd: ui,
  env: { ...process.env, ...JSON.parse(readFileSync(join(root, "env.json"), "utf8")), CLEO_PYTHON: python,
    // Two nodes side by side each have a session of their own, with its own id as a real agent's.
    CHAR_ACP_UNIQUE_SESSIONS: "1" } });
const page = await app.firstWindow();
const errors = [];
page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
try {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 920));
  await page.getByTestId("open-workflows").click({ timeout: 60_000 });
  const tile = page.getByTestId("workflow-card").filter({ hasText: "Two steps" });
  await tile.waitFor({ timeout: 60_000 });
  assert.equal(await tile.locator(".wf-flag").count(), 0, "The scripted harness's models were read, so nothing is flagged");

  // The canvas offers the harness that exists and what a node on it can be held to.
  await tile.locator(".wf-tile-open").click();
  await page.locator('[data-testid="workflow-node"]', { hasText: "Planner" }).click();
  const detail = page.getByTestId("node-detail");
  assert.ok(await detail.locator('[data-field="harness"] option[value="scripted"]').count());
  await page.getByTestId("workflow-back").click();

  await tile.getByTestId("workflow-card-run").click();
  await page.getByTestId("workflow-chip").waitFor({ timeout: 15_000 });
  await page.getByTestId("composer-input").fill("ship the export");
  await page.getByTestId("send-button").click();
  await page.getByTestId("workflow-run-card").waitFor({ timeout: 60_000 });
  await page.waitForFunction(() => {
    const status = document.querySelector('[data-testid="workflow-run-status"]')?.dataset.status;
    return status && status !== "running";
  }, null, { timeout: 120_000 });
  assert.equal(await page.getByTestId("workflow-run-status").first().getAttribute("data-status"), "completed");
  assert.deepEqual(await page.locator(".wf-run-strip li").evaluateAll((items) => items.map((item) => item.dataset.status)), ["done", "done"]);
  assert.equal(await page.getByTestId("workflow-run-card").count(), 1);
  await page.getByText("From Planner:").first().waitFor();

  // Each node's session is listed under the conversation and opens without a composer.
  await page.getByTestId("node-sessions-toggle").click();
  const sessions = page.getByTestId("subtask-row");
  await sessions.nth(1).waitFor();
  assert.equal(await sessions.count(), 2);
  await sessions.filter({ hasText: "Planner" }).locator(".thread-row-select").click();
  await page.getByTestId("subtask-parent").waitFor();
  await page.getByText("You are the Planner.").first().waitFor();
  assert.equal(await page.getByTestId("composer-input").count(), 0);

  // Two nodes at work side by side. The Writer writes one reply in three steps around a tool and
  // asks the user (in the conversation) before each next step. An ACP reply is saved only when its
  // turn ends, so what the session shows of it meanwhile comes from the run alone.
  await page.getByTestId("open-workflows").click();
  const side = page.getByTestId("workflow-card").filter({ hasText: "Side by side" });
  await side.getByTestId("workflow-card-run").click();
  await page.getByTestId("workflow-chip").waitFor({ timeout: 15_000 });
  await page.getByTestId("composer-input").fill("write the notes");
  await page.getByTestId("send-button").click();
  const approval = page.getByTestId("approval-prompt");
  await approval.waitFor({ timeout: 60_000 });
  const call = (method, params) => page.evaluate(([name, values]) => window.cleoDesktop.request(name, values), [method, params]);
  const threads = (await call("load_workspace")).threads;
  const writer = threads.find((thread) => thread.title === "Writer");
  const reader = threads.find((thread) => thread.title === "Reader");
  const parentId = writer.parentId;
  assert.equal(reader.parentId, parentId);
  const until = async (check, what, timeout = 30_000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await page.waitForTimeout(100)) if (await check()) return;
    throw new Error(`Timed out waiting for ${what}`);
  };
  const pendingOf = async (id) => (await call("load_thread", { thread_id: id, activate: false })).pendingApprovals ?? [];
  // Each of the Writer's questions is asked once, in the conversation, never in the node's session.
  let answered = 0;
  const nextQuestion = async () => {
    // The question before has gone (see answer), so the one pending is the next.
    await until(async () => (await pendingOf(parentId)).length > 0, "the next question");
    const pending = await pendingOf(parentId);
    assert.equal(pending.length, 1);
    assert.deepEqual(await pendingOf(writer.id), []);
    return pending[0].id;
  };
  const answer = async (id) => {
    await call("resolve_approval", { thread_id: parentId, approval_id: id, decision: "accept" });
    answered += 1;
    await until(async () => !(await pendingOf(parentId)).some((request) => request.id === id), "the answer to land");
  };
  const first = await nextQuestion();
  assert.equal(await approval.count(), 1);

  const panel = page.getByTestId("workflow-run-panel");
  const timeline = page.getByTestId("timeline");
  const replies = timeline.locator("article.message-entry.assistant");
  const userMessages = timeline.locator("article.message-entry.user");
  const rowOf = (locator) => locator.evaluate((node) => node.closest("[data-row-id]")?.dataset.rowId);
  // A tool shows as a row, in a run of tools or folded into its turn's summary.
  const tools = ['.tool-process', '[data-testid="tool-run"]', '[data-testid="work-group"]']
    .map((selector) => `[data-testid="timeline"] ${selector}`).join(", ");
  const toolsAre = (state) => page.waitForFunction(([selector, wanted]) => {
    const found = [...document.querySelectorAll(selector)];
    return found.length > 0 && found.every((node) => node.classList.contains(wanted));
  }, [tools, state], { timeout: 15_000 });
  const shown = () => timeline.locator("[data-row-id]").evaluateAll((rows) => rows.map((row) =>
    [row.dataset.rowId, row.textContent.replace(/\s+/g, " ").trim()]));
  const status = async (id) => (await call("load_thread", { thread_id: id, activate: false })).status;
  const openNode = async (id, text) => {
    await panel.locator(`[data-node-id="${id}"]`).dblclick();
    await page.getByTestId("subtask-parent").waitFor();
    await timeline.getByText(text).first().waitFor({ timeout: 15_000 });
  };

  // Opened half way: what it has said so far is there, with its tool at work.
  await openNode("write", "You are the Writer.");
  await replies.filter({ hasText: "First half." }).waitFor({ timeout: 15_000 });
  await toolsAre("running");
  assert.equal(await status(writer.id), "running");
  assert.equal(await replies.count(), 1);
  const bubble = await rowOf(replies.first());
  assert.equal(await approval.count(), 0, "the question is the conversation's");

  // It goes on in the same bubble while it stays open, and its tool finishes.
  await answer(first);
  await replies.filter({ hasText: "First half. Second half." }).waitFor({ timeout: 15_000 });
  assert.equal(await replies.count(), 1);
  assert.equal(await rowOf(replies.first()), bubble);
  await toolsAre("done");
  assert.equal(await userMessages.count(), 1, "opening the node started nothing");
  const second = await nextQuestion();

  // The Reader shows only its own work, while the Writer goes on.
  await openNode("read", "You are the Reader.");
  assert.equal(await timeline.getByText("You are the Writer.").count(), 0);
  assert.equal(await timeline.getByText("First half.").count(), 0);
  await answer(second);
  const third = await nextQuestion();
  assert.equal(await timeline.getByText("All done.").count(), 0);

  // Back on the Writer, still at work: what it said meanwhile is there, in the one reply.
  await openNode("write", "You are the Writer.");
  await replies.filter({ hasText: "First half. Second half. All done." }).waitFor({ timeout: 15_000 });
  assert.equal(await replies.count(), 1);
  assert.equal(await rowOf(replies.first()), bubble);
  assert.equal(await status(writer.id), "running");
  await toolsAre("done");

  // It ends on screen; what it shows then is what it shows when opened again.
  await answer(third);
  await page.waitForFunction(() => document.querySelector('[data-testid="workflow-run-panel"]')?.dataset.status === "completed",
    null, { timeout: 60_000 });
  await until(async () => await status(writer.id) !== "running", "the Writer to end");
  await page.waitForTimeout(1000);
  const live = await shown();
  assert.equal(await replies.count(), 1);
  assert.equal(await userMessages.count(), 1);
  await page.getByTestId("subtask-parent").click();
  const card = page.getByTestId("workflow-run-card").last();
  await card.waitFor();
  assert.equal(await approval.count(), 0);
  await card.getByTestId("workflow-run-open").click();
  await openNode("write", "You are the Writer.");
  await replies.filter({ hasText: "All done." }).waitFor();
  assert.deepEqual(await shown(), live);
  const saved = await call("load_thread", { thread_id: writer.id, activate: false });
  assert.equal(saved.items.filter((item) => item.type === "message" && item.role === "user").length, 1);
  assert.deepEqual(saved.items.filter((item) => item.type === "message" && item.role === "assistant").map((item) => item.content),
    ["First half. Second half. All done."]);
  assert.equal(answered, 3);

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ status: "passed", realBackend: true, nodeSessions: 2, liveNodeSession: true }));
} finally {
  await app.close();
}
