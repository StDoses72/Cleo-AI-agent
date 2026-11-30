import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ProgramStore, readJson, writeJson, ownedPath, updateTimings } from "../electron/program-store.mjs";
// The registry writer as v0.12.2 shipped it: a retained program of that generation still starts,
// saves and discards local iterations against the same state.json.
import { EvolutionStore as LegacyStore } from "./fixtures/registry-writer-v0.12.2.mjs";

/** Purpose: Provide isolated program/data records. Input: test context. Output: disposable store. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cleo-evolution-test-"));
  t.after(async () => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(root.includes("cleo-evolution-test-"));
    await rm(root, { recursive: true, force: true });
  });
  const data = join(root, "home");
  await mkdir(join(data, "data"), { recursive: true });
  await writeFile(join(data, "data", "conversation.json"), '{"turn":1}');
  const store = new ProgramStore(join(root, "control"), data);
  const builds = ["baseline", "local"].map((id) => ({ id, executable: "Cleo/app.exe", kind: id === "local" ? "local" : "official" }));
  for (const build of builds) {
    const executable = join(store.root, "builds", build.id, build.executable);
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, build.id);
  }
  await store.update({ baseline: "baseline", active: "baseline", builds });
  return { root, data, store, legacy: new LegacyStore(store.root, data) };
}

test("a branch request recorded by an earlier version keeps its receipt after its program is cleaned", async (t) => {
  const { store } = await fixture(t);
  const branchRequests = [{ id: "request", buildId: "local", status: "requested" }];
  await store.update({ branchRequests });
  await store.pruneBuilds();
  assert.deepEqual((await store.read()).builds.map((build) => build.id), ["baseline"]);
  assert.deepEqual((await store.read()).branchRequests, branchRequests);
  await assert.rejects(readFile(join(store.root, "builds/local/Cleo/app.exe")), { code: "ENOENT" });
});

test("staging leaves the current app and data untouched; activation switches without copying data", async (t) => {
  const { data, store } = await fixture(t);
  const tx = await store.stage("local");
  assert.equal((await store.read()).active, "baseline");
  assert.equal((await store.read()).transaction.phase, "staged");
  await store.activate();
  const starting = await store.read();
  assert.equal(starting.active, "local");
  assert.equal(starting.transaction.phase, "starting");
  // #166: no apply-* snapshot, and the journal keeps the field earlier programs expect.
  assert.equal(starting.transaction.backup, null);
  await assert.rejects(readdir(join(store.root, "backups")), { code: "ENOENT" });
  assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), '{"turn":1}');
  await store.healthy("wrong-id");
  assert.ok((await store.read()).transaction);
  await store.healthy(tx.id);
  assert.equal((await store.read()).transaction, null);
  assert.equal((await store.read()).lastApplication.from, "baseline");
});

test("repeated version switches preserve the latest data instead of replaying snapshots", async (t) => {
  const { data, store } = await fixture(t);
  const initial = await store.stage("local");
  await store.activate();
  await store.healthy(initial.id);
  const latest = {
    "data/conversation.json": '{"turn":2,"messages":["new message"]}',
    "memory/MEMORY.md": "new memory",
    "config/cleo.json": '{"theme":"light","futureField":true}',
    "skills/new.txt": "new skill",
    "PERSONA.md": "updated persona",
    "AGENTS.md": "user guidance",
  };
  for (const [name, value] of Object.entries(latest)) {
    await mkdir(dirname(join(data, name)), { recursive: true });
    await writeFile(join(data, name), value);
  }
  for (const target of ["baseline", "local", "baseline"]) {
    const tx = await store.stage(target);
    await store.activate();
    await store.healthy(tx.id);
    assert.equal((await store.read()).active, target);
    for (const [name, value] of Object.entries(latest)) {
      assert.equal(await readFile(join(data, name), "utf8"), value);
    }
  }
});

test("a copy an earlier controller left unfinished is neither completed nor promoted on resume", async (t) => {
  const { store } = await fixture(t);
  const tx = await store.stage("local");
  const partial = join(store.root, "backups", `apply-${tx.id}`);
  await mkdir(partial, { recursive: true });
  await writeFile(join(partial, "partial"), "incomplete");
  await store.activate();
  const state = await store.read();
  assert.equal(state.active, "local");
  assert.equal(state.transaction.backup, null);
  assert.equal(await readJson(join(partial, "snapshot.json")), null);
  assert.equal(await readFile(join(partial, "partial"), "utf8"), "incomplete");
});

test("a journal an earlier controller wrote with a backup resumes and keeps that record", async (t) => {
  const { data, store, legacy } = await fixture(t);
  const tx = await legacy.stage("local");
  await legacy.backup(`apply-${tx.id}`);
  await store.update({ transaction: { ...(await store.read()).transaction, backup: `apply-${tx.id}` } });
  await writeFile(join(data, "data/conversation.json"), '{"turn":2}');
  await store.activate();
  await store.healthy(tx.id);
  const state = await store.read();
  assert.equal(state.active, "local");
  assert.equal(state.lastApplication.backup, `apply-${tx.id}`);
  assert.ok(await readJson(join(store.root, "backups", `apply-${tx.id}`, "snapshot.json")));
  assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), '{"turn":2}');
});

test("an earlier program can still complete a switch this program staged, backup and all", async (t) => {
  const { data, store, legacy } = await fixture(t);
  const tx = await store.stage("local");
  await legacy.activate();
  await legacy.healthy(tx.id);
  const state = await store.read();
  assert.equal(state.active, "local");
  assert.equal(state.lastApplication.backup, `apply-${tx.id}`);
  assert.equal(await readFile(join(store.root, "backups", `apply-${tx.id}`, "data/conversation.json"), "utf8"), '{"turn":1}');
  // And this program then switches back without adding another copy.
  const back = await store.stage("baseline");
  await store.activate();
  await store.healthy(back.id);
  assert.deepEqual(await readdir(join(store.root, "backups")), [`apply-${tx.id}`]);
  assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), '{"turn":1}');
});

test("missing executable never replaces a working selection", async (t) => {
  const { store } = await fixture(t);
  await rm(join(store.root, "builds/local/Cleo/app.exe"));
  await assert.rejects(store.stage("local"), /文件缺失/);
  assert.equal((await store.read()).active, "baseline");
  assert.equal((await store.read()).transaction, null);
});

test("failed-start recovery keeps new data whether or not a journaled backup exists", async (t) => {
  const { data, store } = await fixture(t);
  const tx = await store.stage("local");
  // A journal from an earlier controller may name a copy that is gone.
  await store.update({ transaction: { ...tx, backup: `apply-${tx.id}` } });
  await store.activate();
  await writeFile(join(data, "data/conversation.json"), '{"turn":3}');
  await store.recover("baseline");
  assert.equal((await store.read()).active, "baseline");
  assert.equal((await store.read()).transaction, null);
  assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), '{"turn":3}');
});

test("path traversal and unregistered executables are rejected", async (t) => {
  const { store } = await fixture(t);
  assert.throws(() => ownedPath(store.root, "..", "outside"), /Invalid/);
  await assert.rejects(store.recover("../outside"), /找不到/);
  await assert.rejects(store.stage("unregistered"), /找不到/);
  await store.update({ builds: [{ id: "escape", executable: "../../outside.exe" }] });
  await assert.rejects(store.build("escape"), /Invalid/);
});

test("linked data no longer blocks a switch, and nothing reads through the link", async (t) => {
  const { root, data, store } = await fixture(t);
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "notes.md"), "outside");
  await symlink(outside, join(data, "memory"), process.platform === "win32" ? "junction" : "dir");
  await store.stage("local");
  await store.activate();
  assert.equal((await store.read()).active, "local");
  await assert.rejects(readdir(join(store.root, "backups")), { code: "ENOENT" });
  assert.deepEqual(await readdir(outside), ["notes.md"]);
});

test("legacy restore requests and journals never overwrite current data during activation", async (t) => {
  const { data, store, legacy } = await fixture(t);
  await legacy.backup("before");
  await writeFile(join(data, "data/conversation.json"), '{"turn":2}');
  const tx = await store.stage("local");
  await store.update({ transaction: { ...tx, restore: "before" } });
  await writeJson(join(store.root, "restore.json"), { id: "before", completed: [] });
  await store.activate();
  assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), '{"turn":2}');
  assert.equal((await store.read()).transaction.restore, undefined);
  await store.healthy(tx.id);
  assert.equal((await store.read()).lastApplication.restore, undefined);
});

test("a missing recovery executable leaves selection and current data unchanged", async (t) => {
  const { data, store } = await fixture(t);
  await rm(join(store.root, "builds/baseline/Cleo/app.exe"));
  await assert.rejects(store.recover("baseline"), /文件缺失/);
  assert.equal((await store.read()).active, "baseline");
  assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), '{"turn":1}');
});

test("an earlier program can still save its applied local version through this journal", async (t) => {
  const { data, store, legacy } = await fixture(t);
  await legacy.beginIteration();
  await assert.rejects(legacy.saveVersion(), /先应用/);
  const tx = await store.stage("local");
  await store.activate();
  await assert.rejects(legacy.saveVersion(), /启动完成/);
  await store.healthy(tx.id);
  await writeFile(join(data, "data/conversation.json"), '{"turn":9}');
  const saved = await legacy.saveVersion("我的界面");
  assert.equal(saved.name, "我的界面");
  assert.ok(saved.savedAt);
  const state = await store.read();
  assert.equal(state.iteration, null);
  assert.equal(state.latestSaved, "local");
  assert.equal((await store.build("local")).name, "我的界面");
  assert.equal((await legacy.beginIteration()).base, "local");
  assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), '{"turn":9}');
});

test("switching programs keeps the iteration base an earlier version recorded", async (t) => {
  const { store, legacy } = await fixture(t);
  assert.equal((await legacy.beginIteration()).base, "baseline");
  const tx = await store.stage("local");
  await store.activate();
  await store.healthy(tx.id);
  assert.equal((await store.read()).iteration.base, "baseline");
  assert.equal((await legacy.beginIteration()).base, "baseline");
});

test("only one staged application can be outstanding", async (t) => {
  const { store } = await fixture(t);
  await store.stage("local");
  await assert.rejects(store.stage("baseline"), /尚未完成/);
});

test("a switch journals when it was activated and confirmed, so its phases can be timed", async (t) => {
  const { store, legacy } = await fixture(t);
  await store.update({ lastPreparation: { buildId: "local", totalMs: 1200 } });
  const tx = await store.stage("local");
  await store.activate();
  assert.ok(Date.parse((await store.read()).transaction.activatedAt) >= Date.parse(tx.createdAt));
  await store.healthy(tx.id);
  const timings = updateTimings(await store.read());
  assert.equal(timings.to, "local");
  assert.equal(timings.preparation.totalMs, 1200);
  assert.ok(timings.handoverMs >= 0 && timings.startupMs >= 0);
  assert.equal(timings.switchMs, timings.handoverMs + timings.startupMs);
  // A switch an earlier program completed has no timestamps to report.
  const back = await legacy.stage("baseline");
  await legacy.activate();
  await legacy.healthy(back.id);
  assert.equal(updateTimings(await store.read()), null);
});
