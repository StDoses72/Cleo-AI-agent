import assert from "node:assert/strict";
import test from "node:test";
import legacy from "../src/mcp-legacy-names.json" with { type: "json" };
import { cleoTool, cleoToolGroup, currentToolName } from "../src/cleo-tools.mjs";
import { anchorSwarms, swarmLaunches } from "../src/swarm-anchors.ts";

// Clock times are local, as the timeline shows them: a swarm made at `clock` on some day.
const at = (clock, day = 12) => new Date(2026, 0, day, ...clock.split(":").map(Number)).getTime();
const swarm = (id, clock, day) => ({ id, status: "completed", manual: true, createdAt: at(clock, day), updatedAt: at(clock, day), concurrency: 1, tasks: [] });
const user = (id, content, time = "") => ({ id, type: "message", role: "user", content, time });
const reply = (id, time = "") => ({ id, type: "message", role: "assistant", content: "done", time });
const call = (id, output, extra = {}) => ({ id, type: "tool", name: "mcp__cleo__swarm_start", command: "{}", status: "done", output, ...extra });
const places = ({ placed, loose }) => ({
  placed: Object.fromEntries([...placed].map(([item, runs]) => [item, runs.map(run => run.id)])), loose: loose.map(run => run.id),
});

test("a Cleo tool is recognised under today's name and under every name it had before", () => {
  const groups = new Set();
  for (const [old, current] of Object.entries(legacy)) {
    const tool = current.replace(/^mcp__(\w+?)__/, "$1.");
    assert.match(tool, /^cleo\.(memory|swarm|task|workflow|handoff)_[a-z_]+$|^cleo_computer\.(list_tools|call)$/, current);
    assert.equal(cleoTool(old), tool, old);
    assert.equal(cleoTool(current), tool, current);
    assert.equal(cleoTool(old.toUpperCase()), tool, old);
    assert.equal(currentToolName(old), current);
    assert.equal(currentToolName(current), current);
    assert.equal(cleoToolGroup(old), cleoToolGroup(current), old);
    groups.add(cleoToolGroup(old));
  }
  assert.deepEqual([...groups].sort(), ["computer", "handoff", "memory", "swarm", "task", "workflow"]);
  // The three notations of today's names, and each generation of older ones.
  for (const name of ["mcp__cleo__swarm_start", "cleo.swarm_start", "swarm_start", "mcp__cleo_swarm__start", "cleo_swarm.start",
    "mcp__cleo_memory__run_swarm", "mcp__cleo__run_swarm", "run_swarm"]) assert.equal(cleoTool(name), "cleo.swarm_start", name);
  assert.equal(cleoToolGroup("mcp__cleo_handoff__read"), "handoff");
  assert.equal(cleoToolGroup("mcp__cleo_context__read_context"), "handoff");
  assert.equal(cleoToolGroup("mcp__cleo_memory__label_current_task"), "task");
  assert.equal(cleoToolGroup("mcp__cleo_memory__submit_workflow_items"), "workflow");
  assert.equal(cleoToolGroup("mcp__cleo_memory__search_history"), "memory");
  assert.equal(cleoToolGroup("mcp__cleo_computer__computer_tools"), "computer");
  // Cleo's own agent reported the old tools under its own server.
  assert.equal(cleoTool("mcp__cleo-tools__computer_call"), "cleo_computer.call");
  // The names the split servers and the computer server use say nothing on their own: those are
  // Cleo's by their server.
  for (const name of ["start", "status", "read", "search", "call", "list_tools", "shell", "tool", "mcp__github__search", "mcp__github__call",
    "mcp__cleo__start", "mcp__cleo__call", "mcp__cleo_memory__start", "mcp__cleo_computer__start", "prerun_swarm", "preswarm_start"]) {
    assert.equal(cleoTool(name), undefined, name);
    assert.equal(cleoToolGroup(name), undefined, name);
    assert.equal(currentToolName(name), name);
  }
});

test("a swarm starts at the user's /swarm message or an agent's start call, and a retry starts none", () => {
  const items = [
    user("goal", "/swarm 检查兼容性"), user("batch", "/swarm · 3 个任务"), user("plain", "看看 /swarm 怎么用"),
    user("retry-zh", "/swarm · 重试未完成的任务"), user("retry-en", "/swarm · Retry unfinished tasks"), user("retry-raw", "/swarm retry swarm_1"),
    call("tool", ""), { ...call("status", ""), name: "mcp__cleo__swarm_status" }, { ...call("again", ""), name: "mcp__cleo__swarm_retry" },
    { ...call("options", ""), name: "mcp__cleo__swarm_runtime_options" },
    { ...call("codex", ""), name: "cleo.swarm_start" }, { ...call("bare", ""), name: "swarm_start" }, { ...call("other", ""), name: "mcp__deploy__start" },
    // Conversations keep the names they were recorded under: the six servers split by role,
    { ...call("split", ""), name: "mcp__cleo_swarm__start" }, { ...call("split-codex", ""), name: "cleo_swarm.start" },
    { ...call("split-status", ""), name: "mcp__cleo_swarm__status" }, { ...call("split-again", ""), name: "mcp__cleo_swarm__retry" },
    // and the memory server that held every tool before them.
    { ...call("old", ""), name: "mcp__cleo_memory__run_swarm" }, { ...call("old-codex", ""), name: "run_swarm" },
    { ...call("old-status", ""), name: "mcp__cleo_memory__swarm_status" }, { ...call("old-again", ""), name: "mcp__cleo_memory__retry_swarm" },
    { ...user("steer", "/swarm 顺便"), steer: { id: "s" } },
  ];
  assert.deepEqual(swarmLaunches(items).map(launch => launch.item.id),
    ["goal", "batch", "tool", "codex", "bare", "split", "split-codex", "old", "old-codex"]);
});

test("a start call whose result names a swarm is where that swarm sits, whatever the order", () => {
  const items = [user("q1", "做完整的界面", "16:38"), { ...call("tool", '{"id": "swarm_b", "status": "completed"}'), name: "mcp__cleo_memory__run_swarm" }, reply("a1", "16:47"),
    user("q2", "/swarm 检查兼容性", "16:52"), reply("a2", "16:55")];
  assert.deepEqual(places(anchorSwarms(items, [swarm("swarm_a", "16:52"), swarm("swarm_b", "16:40")])),
    { placed: { tool: ["swarm_b"], q2: ["swarm_a"] }, loose: [] });
});

test("swarms take the remaining starting points in order, and a call that started none is passed over", () => {
  const items = [user("q1", "/swarm 一"), reply("a1"), user("q2", "继续"), call("refused", '{"status": "rejected"}'), call("cut", '{"status":', { more: { output: 900 } }),
    reply("a2"), user("q3", "/swarm 三"), call("live", undefined, { status: "running" })];
  const runs = [swarm("swarm_d", "10:04"), swarm("swarm_c", "10:03"), swarm("swarm_b", "10:02"), swarm("swarm_a", "10:01")];
  // The refused call has its whole result and names no swarm; the cut one may have started one.
  assert.deepEqual(places(anchorSwarms(items, runs)), { placed: { q1: ["swarm_a"], cut: ["swarm_b"], q3: ["swarm_c"], live: ["swarm_d"] }, loose: [] });
  // A swarm that is not there yet leaves its starting point empty; the others stay where they are.
  assert.deepEqual(places(anchorSwarms(items, runs.slice(1))), { placed: { q1: ["swarm_a"], cut: ["swarm_b"], q3: ["swarm_c"] }, loose: [] });
});

test("the clock keeps a swarm away from a turn it cannot have come from", () => {
  const items = [user("q1", "/swarm 一", "10:04"), reply("a1", "10:20"), user("q2", "/swarm 二", "14:30"), reply("a2", "14:31"),
    user("q3", "/swarm 三", "15:00")];
  // The first request started nothing (it was stopped while planning): its place stays empty.
  assert.deepEqual(places(anchorSwarms(items, [swarm("swarm_c", "15:02"), swarm("swarm_b", "14:30")])), { placed: { q2: ["swarm_b"], q3: ["swarm_c"] }, loose: [] });
  // The third is still being planned: the second swarm does not move down to it.
  assert.deepEqual(places(anchorSwarms(items, [swarm("swarm_b", "14:30"), swarm("swarm_a", "10:05")])), { placed: { q1: ["swarm_a"], q2: ["swarm_b"] }, loose: [] });
  // A swarm older than everything loaded has no place here.
  assert.deepEqual(places(anchorSwarms(items.slice(2), [swarm("swarm_b", "14:30"), swarm("swarm_a", "10:05")])), { placed: { q2: ["swarm_b"] }, loose: ["swarm_a"] });
});

test("with earlier history not loaded, the newest swarms are the ones in view", () => {
  // Without clock times only the order is left: counted from the end, the older swarm is out of the window.
  const items = [reply("a1"), user("q2", "/swarm 二"), reply("a2"), user("q3", "/swarm 三")];
  const runs = [swarm("swarm_c", "10:03"), swarm("swarm_b", "10:02"), swarm("swarm_a", "10:01")];
  assert.deepEqual(places(anchorSwarms(items, runs, true)), { placed: { q2: ["swarm_b"], q3: ["swarm_c"] }, loose: ["swarm_a"] });
  // The last request has no swarm yet and says when it was made: the earlier swarms stay with their own turns.
  const timed = [user("q2", "/swarm 二", "10:02"), reply("a2", "10:10"), user("q3", "/swarm 三", "14:30")];
  assert.deepEqual(places(anchorSwarms(timed, runs.slice(1), true)), { placed: { q2: ["swarm_b"] }, loose: ["swarm_a"] });
});

test("a swarm that recorded where it started goes there, whatever the clock says", () => {
  // Two manual swarms: the first is planned until 10:01, and the second request comes in that same
  // minute, its swarm made at 10:02. By the clock alone the first swarm looks like the second's.
  const items = [user("first", "/swarm 检查兼容性", "10:00"), user("second", "/swarm 审查权限", "10:01"), reply("answer", "10:03")];
  const first = { ...swarm("swarm_a", "10:01"), anchorItemId: "first" };
  const second = { ...swarm("swarm_b", "10:02"), anchorItemId: "second" };
  assert.deepEqual(places(anchorSwarms(items, [first, second])), { placed: { first: ["swarm_a"], second: ["swarm_b"] }, loose: [] });
  // Without what they recorded, the old matching is all there is to go by.
  const { anchorItemId: _a, ...oldFirst } = first;
  const { anchorItemId: _b, ...oldSecond } = second;
  assert.deepEqual(places(anchorSwarms(items, [oldFirst, oldSecond])).loose, ["swarm_b"]);
  // A swarm from before anchors were recorded is matched among the starting points the newer ones leave.
  const older = [user("old", "/swarm 旧任务", "08:00"), reply("old-answer", "08:05"), ...items];
  assert.deepEqual(places(anchorSwarms(older, [swarm("swarm_old", "08:01"), first, second])),
    { placed: { old: ["swarm_old"], first: ["swarm_a"], second: ["swarm_b"] }, loose: [] });
});

test("an agent's swarm is anchored to its call, or to the call's turn until the call is reported", () => {
  const items = [user("ask", "做一下", "09:00"), call("tool", "", { turnId: "turn-1", status: "running" }), reply("answer", "09:05")];
  const run = { ...swarm("swarm_a", "09:01"), manual: false };
  assert.deepEqual(places(anchorSwarms(items, [{ ...run, anchorItemId: "tool" }])).placed, { tool: ["swarm_a"] });
  assert.deepEqual(places(anchorSwarms(items, [{ ...run, anchorItemId: "turn-1" }])).placed, { tool: ["swarm_a"] });
  // Its turn is loaded but the call is not yet: the turn's first item stands for it.
  assert.deepEqual(places(anchorSwarms([{ ...user("ask", "做一下"), turnId: "turn-2" }], [{ ...run, anchorItemId: "turn-2" }])).placed,
    { ask: ["swarm_a"] });
  // Started from history that is not loaded: it is loose, not given to another starting point.
  assert.deepEqual(places(anchorSwarms(items, [{ ...run, anchorItemId: "earlier" }])), { placed: {}, loose: ["swarm_a"] });
});

test("compacted tool IDs still locate the original reply, never a later turn", () => {
  const run = { ...swarm("batch", "15:12"), anchorItemId: "gone-tool", anchorTurnId: "original" };
  const second = user("next", "Another topic");
  assert.deepEqual(places(anchorSwarms([user("original", "Build"), second], [run])), {
    placed: { original: ["batch"] }, loose: [],
  });
  assert.deepEqual(places(anchorSwarms([second], [run], true)), { placed: {}, loose: ["batch"] });
});

test("one turn owns all its batches through steering, compaction and subsequent replies", async () => {
  const { swarmTurns } = await import("../src/swarm-anchors.ts");
  const items = [user("one", "设计"), call("a", ""), { ...user("steer", "再来一个"), steer: {} },
    call("b", ""), reply("answer"), user("two", "别的事"), call("c", "")];
  const runs = ["a", "b", "c"].map((anchorItemId, i) => ({
    ...swarm("run" + i, "10:0" + i), anchorItemId, anchorTurnId: i < 2 ? "one" : "two",
    status: i === 1 ? "running" : "completed", tasks: [{ id: "check" }],
  }));
  for (const page of [items, items.filter(item => item.type !== "tool"), items.slice(-2)]) {
    const turns = swarmTurns(page, runs, true);
    assert.equal(turns.length, 2);
    assert.equal(turns[0].turn, "two");
    assert.equal(turns[1].turn, "one");
    assert.equal(turns[1].run.status, "running");
    assert.deepEqual(turns[1].run.tasks.map(t => t.id), ["run0/check", "run1/check"]);
    assert.deepEqual(turns[1].batches.map(t => t.id), ["run0", "run1"]);
    assert.equal(turns[1].at, page === items ? "a" : page.length > 2 ? "one" : undefined);
  }
});
