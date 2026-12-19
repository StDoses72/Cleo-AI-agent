import assert from "node:assert/strict";
import test from "node:test";
import { anchorSwarms, swarmLaunches } from "../src/swarm-anchors.ts";

// Clock times are local, as the timeline shows them: a swarm made at `clock` on some day.
const at = (clock, day = 12) => new Date(2026, 0, day, ...clock.split(":").map(Number)).getTime();
const swarm = (id, clock, day) => ({ id, status: "completed", manual: true, createdAt: at(clock, day), updatedAt: at(clock, day), concurrency: 1, tasks: [] });
const user = (id, content, time = "") => ({ id, type: "message", role: "user", content, time });
const reply = (id, time = "") => ({ id, type: "message", role: "assistant", content: "done", time });
const call = (id, output, extra = {}) => ({ id, type: "tool", name: "mcp__cleo__run_swarm", command: "{}", status: "done", output, ...extra });
const places = ({ placed, loose }) => ({
  placed: Object.fromEntries([...placed].map(([item, runs]) => [item, runs.map(run => run.id)])), loose: loose.map(run => run.id),
});

test("a swarm starts at the user's /swarm message or an agent's run_swarm call, and a retry starts none", () => {
  const items = [
    user("goal", "/swarm 检查兼容性"), user("batch", "/swarm · 3 个任务"), user("plain", "看看 /swarm 怎么用"),
    user("retry-zh", "/swarm · 重试未完成的任务"), user("retry-en", "/swarm · Retry unfinished tasks"), user("retry-raw", "/swarm retry swarm_1"),
    call("tool", ""), { ...call("status", ""), name: "mcp__cleo__swarm_status" }, { ...call("again", ""), name: "mcp__cleo__retry_swarm" },
    { ...user("steer", "/swarm 顺便"), steer: { id: "s" } },
  ];
  assert.deepEqual(swarmLaunches(items).map(launch => launch.item.id), ["goal", "batch", "tool"]);
});

test("a run_swarm call whose result names a swarm is where that swarm sits, whatever the order", () => {
  const items = [user("q1", "做完整的界面", "16:38"), call("tool", '{"id": "swarm_b", "status": "completed"}'), reply("a1", "16:47"),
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
