import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StartupTimeline } from "./startup-timing.mjs";

function timeline(path, { boot = 1_000_000, start = 2_000_000 } = {}) {
  let now = 0;
  const clock = { advance: (ms) => { now += ms; } };
  const startup = new StartupTimeline({
    path, now: () => now, clock: () => start + now, systemUptime: () => (start - boot) / 1000, version: "test",
  });
  return { startup, clock };
}

test("a launch moves through its stages and records each point once", () => {
  const path = join(mkdtempSync(join(tmpdir(), "cleo-startup-")), "startup.jsonl");
  const { startup, clock } = timeline(path);
  assert.equal(startup.state().stage, "runtime");
  clock.advance(40); startup.mark("windowCreated");
  clock.advance(300); startup.mark("runtimeChecked");
  assert.equal(startup.state().stage, "backend");
  startup.mark("backendStarted");
  clock.advance(900); startup.mark("backendReady"); startup.mark("backendReady");
  assert.equal(startup.state().stage, "workspace");
  clock.advance(5_000);
  assert.equal(startup.state().stageMs, 5_000);
  startup.mark("workspaceLoaded");
  assert.equal(startup.state().stage, "interface");
  clock.advance(60); startup.mark("inputReady");
  const state = startup.state();
  assert.equal(state.stage, "ready");
  assert.deepEqual(state.marks, {
    windowCreated: 40, runtimeChecked: 340, backendStarted: 340, backendReady: 1240,
    workspaceLoaded: 6240, inputReady: 6300,
  });
  const [record] = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(record.firstSinceBoot, true);
  assert.equal(record.version, "test");
  assert.deepEqual(record.marks, state.marks);
});

test("a second launch in the same boot is the control case, a new boot is not", () => {
  const path = join(mkdtempSync(join(tmpdir(), "cleo-startup-")), "startup.jsonl");
  for (const [boot, start] of [[1_000_000, 2_000_000], [1_000_400, 3_000_000], [9_000_000, 9_500_000]]) {
    const { startup } = timeline(path, { boot, start });
    startup.mark("inputReady");
  }
  const records = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(records.map(record => record.firstSinceBoot), [true, false, true]);
});

test("a retry starts the backend stages again and is counted", () => {
  const { startup, clock } = timeline(null);
  startup.mark("runtimeChecked"); startup.mark("backendStarted"); startup.mark("backendReady");
  clock.advance(20_000);
  startup.retried();
  const state = startup.state();
  assert.equal(state.stage, "backend");
  assert.equal(state.stageMs, 0);
  assert.equal(state.attempts, 2);
  assert.deepEqual(Object.keys(state.marks), ["runtimeChecked"]);
});

test("an unwritable record never fails the launch", () => {
  const { startup } = timeline("/dev/null/startup.jsonl");
  assert.doesNotThrow(() => startup.mark("inputReady"));
});

test("a launch whose uptime cannot be read still opens and is classed unknown", () => {
  const path = join(mkdtempSync(join(tmpdir(), "cleo-startup-")), "startup.jsonl");
  const startup = new StartupTimeline({
    path, now: () => 5, clock: () => 1_000, systemUptime: () => { throw Object.assign(new Error("uv_uptime"), { code: "EPERM" }); },
  });
  for (const mark of ["windowCreated", "runtimeChecked", "backendReady", "workspaceLoaded", "inputReady"]) startup.mark(mark);
  assert.equal(startup.state().stage, "ready");
  const [record] = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(record.bootAt, null);
  assert.equal(record.firstSinceBoot, null);
});

test("a launch that stops short of the workspace is recorded with why, and so is opening Cleo again (#195)", () => {
  const path = join(mkdtempSync(join(tmpdir(), "cleo-startup-")), "startup.jsonl");
  const { startup, clock } = timeline(path);
  clock.advance(40); startup.mark("windowCreated");
  clock.advance(200); startup.mark("pageLoaded");
  clock.advance(20_000);
  startup.failed("interface-not-started", "SyntaxError: Unexpected token");
  startup.failed("quit-before-ready");
  startup.activation({ exists: true, visible: true, pageLoaded: true, interfaceStarted: false, failed: true }, true);
  const [launch, activation] = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(launch.outcome, "interface-not-started");
  assert.equal(launch.detail, "SyntaxError: Unexpected token");
  assert.deepEqual(launch.marks, { windowCreated: 40, pageLoaded: 240 });
  assert.equal(activation.kind, "activation");
  assert.equal(activation.shown, true);
  assert.equal(activation.window.interfaceStarted, false);
  assert.equal(activation.sinceStartMs, 20_240);
});

test("after the composer was ready, a window failure is a record of its own and quitting adds none", () => {
  const path = join(mkdtempSync(join(tmpdir(), "cleo-startup-")), "startup.jsonl");
  const { startup, clock } = timeline(path);
  startup.mark("inputReady");
  clock.advance(60_000);
  startup.failed("renderer-gone", "crashed");
  startup.failed("quit-before-ready");
  const records = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(records.map(record => record.kind ?? record.outcome), ["ready", "window"]);
  assert.equal(records[1].outcome, "renderer-gone");
});
