import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ProgramStore, exists, readJson, writeJson } from "../electron/program-store.mjs";
// Switching no longer copies data (#166). Snapshots come from programs up to v0.15.1, whose copy
// routine is the one v0.12.2 shipped.
import { EvolutionStore as LegacyStore } from "./fixtures/registry-writer-v0.12.2.mjs";

const backupId = (index) => `apply-${String(index).padStart(8, "0")}-0000-0000-0000-000000000000`;

async function fixture(t, sameHome = false) {
  const root = await mkdtemp(join(tmpdir(), "cleo-backup-retention-test-"));
  t.after(async () => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const data = join(root, "home");
  await mkdir(join(data, "data"), { recursive: true });
  await writeFile(join(data, "data/conversation.json"), "current user data");
  const store = new ProgramStore(join(sameHome ? data : root, "evolution"), data);
  const executable = join(store.root, "builds/baseline/Cleo/app.exe");
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, "baseline");
  await store.update({ baseline: "baseline", active: "baseline",
    builds: [{ id: "baseline", kind: "official", executable: "Cleo/app.exe" }] });
  const parent = join(store.root, "backups");
  const legacy = new LegacyStore(store.root, data);
  async function seed(index) {
    const id = backupId(index);
    await legacy.backup(id);
    const path = join(parent, id, "snapshot.json");
    await writeJson(path, { ...await readJson(path), createdAt: `2026-01-${String(index).padStart(2, "0")}T00:00:00.000Z` });
    return id;
  }
  return { root, data, store, parent, seed, legacy };
}

const queued = ids => ({ backupCleanupPending: ids.map(backupId) });

for (const sameHome of [false, true]) {
  test(`a healthy startup keeps every snapshot the user has not confirmed (shared home: ${sameHome})`, async (t) => {
    const { data, store, parent, seed } = await fixture(t, sameHome);
    for (let index = 1; index <= 6; index++) await seed(index);
    await store.update({ lastApplication: { backup: backupId(6) } });

    await store.exclusive(() => store.healthy());
    await store.exclusive(() => store.healthy());

    // #166: nothing is added to a deletion queue on the user's behalf.
    assert.deepEqual((await readdir(parent)).sort(), [1, 2, 3, 4, 5, 6].map(backupId));
    assert.deepEqual((await store.read()).backupCleanupPending ?? [], []);
    assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), "current user data");
  });

  test(`a deletion an earlier program queued is finished on a healthy startup (shared home: ${sameHome})`, async (t) => {
    const { store, parent, seed } = await fixture(t, sameHome);
    for (let index = 1; index <= 6; index++) await seed(index);
    await store.update(queued([1, 2]));
    await store.exclusive(() => store.healthy());
    assert.deepEqual((await readdir(parent)).sort(), [3, 4, 5, 6].map(backupId));
    assert.deepEqual((await store.read()).backupCleanupPending, []);
  });
}

test("activation neither copies data nor trims snapshots, and neither does the healthy startup", async (t) => {
  const { store, parent, seed } = await fixture(t);
  for (let index = 1; index <= 5; index++) await seed(index);
  await store.update({ lastApplication: { backup: backupId(1) } });
  const tx = await store.stage("baseline");
  await store.exclusive(() => store.activate());
  assert.equal((await store.read()).transaction.backup, null);
  await store.exclusive(() => store.healthy(tx.id));
  assert.deepEqual((await readdir(parent)).sort(), [1, 2, 3, 4, 5].map(backupId));
});

test("repeated switches add no snapshots and keep live data", async (t) => {
  const { store, data, parent, seed } = await fixture(t);
  for (let index = 1; index <= 4; index++) await seed(index);
  for (let index = 1; index <= 6; index++) {
    const tx = await store.stage("baseline");
    await store.activate();
    await store.healthy(tx.id);
    assert.deepEqual((await readdir(parent)).sort(), [1, 2, 3, 4].map(backupId));
  }
  assert.equal(await readFile(join(data, "data/conversation.json"), "utf8"), "current user data");
});

test("an earlier program that still copies before a switch applies its own three-snapshot rule; this one adds nothing", async (t) => {
  const { store, parent, seed, legacy } = await fixture(t);
  for (let index = 1; index <= 3; index++) await seed(index);
  const tx = await legacy.stage("baseline");
  await legacy.activate();
  await legacy.healthy(tx.id);
  const state = await store.read();
  assert.equal(state.lastApplication.backup, `apply-${tx.id}`);
  const left = (await readdir(parent)).sort();
  assert.equal(left.length, 3);
  assert.ok(left.includes(`apply-${tx.id}`));
  await store.healthy();
  assert.deepEqual((await readdir(parent)).sort(), left);
});

test("ordinary startup without any backups needs no cleanup directory", async (t) => {
  const { store, parent } = await fixture(t);
  await store.healthy();
  assert.equal(await exists(parent), false);
});

test("unavailable live-data paths suspend a queued deletion without preventing startup", async (t) => {
  const { store, data, parent, seed } = await fixture(t);
  for (let index = 1; index <= 5; index++) await seed(index);
  await store.update(queued([1, 2]));
  const realpath = fs.realpath;
  let deny = true;
  t.mock.method(fs, "realpath", async (path, ...options) => {
    if (resolve(path) === data && deny) throw Object.assign(new Error("temporarily inaccessible"), { code: "EACCES" });
    return realpath(path, ...options);
  });

  await store.healthy();
  assert.equal((await readdir(parent)).length, 5);
  deny = false;
  await store.healthy();
  assert.deepEqual((await readdir(parent)).sort(), [3, 4, 5].map(backupId));
});

test("a queued snapshot that a journal names again is not removed", async (t) => {
  const { store, parent, seed } = await fixture(t);
  for (let index = 1; index <= 5; index++) await seed(index);
  await store.update({ ...queued([1, 2, 3]), transaction: { id: backupId(2).slice(6), backup: null, phase: "staged" },
    lastApplication: { backup: backupId(1) } });
  await store.exclusive(() => store.pruneBackups());
  assert.deepEqual((await readdir(parent)).sort(), [1, 2, 4, 5].map(backupId));
});

test("an unconfirmed startup does not finish queued deletions", async (t) => {
  const { store, parent, seed } = await fixture(t);
  for (let index = 1; index <= 5; index++) await seed(index);
  await store.update({ ...queued([1, 2]), transaction: { id: "starting", backup: backupId(5), phase: "starting" } });
  await store.healthy("other-transaction");
  await store.healthy();
  assert.equal((await readdir(parent)).length, 5);
  await store.healthy("starting");
  assert.deepEqual((await readdir(parent)).sort(), [3, 4, 5].map(backupId));
});

test("partial deletion is retried after reopening even when its completion marker is gone", async (t) => {
  const { data, store, parent, seed } = await fixture(t);
  for (let index = 1; index <= 5; index++) await seed(index);
  await store.update(queued([1]));
  const blocked = join(parent, backupId(1));
  let deny = true;
  t.mock.method(fs, "rm", async (path, options) => {
    if (resolve(path) === blocked && deny) {
      await rm(join(blocked, "snapshot.json"), { force: true });
      throw Object.assign(new Error("temporarily locked"), { code: "EBUSY" });
    }
    return rm(path, options);
  });

  await store.pruneBackups();
  assert.deepEqual((await store.read()).backupCleanupPending, [backupId(1)]);
  assert.equal(await exists(join(blocked, "snapshot.json")), false);
  deny = false;
  const reopened = new ProgramStore(store.root, data);
  await reopened.pruneBackups();
  assert.deepEqual((await readdir(parent)).sort(), [2, 3, 4, 5].map(backupId));
  assert.deepEqual((await reopened.read()).backupCleanupPending, []);
});

test("unrelated names in the queue, and snapshots nobody queued, are left alone", async (t) => {
  const { store, parent, seed } = await fixture(t);
  for (let index = 1; index <= 5; index++) await seed(index);
  const incomplete = backupId(10);
  await mkdir(join(parent, incomplete));
  await writeFile(join(parent, incomplete, "partial.txt"), "unfinished");
  await new LegacyStore(store.root, store.dataHome).backup("manual-copy");
  await store.update({ backupCleanupPending: ["../home", "manual-copy", backupId(5)] });

  await store.pruneBackups();

  assert.deepEqual((await readdir(parent)).sort(), [...[1, 2, 3, 4].map(backupId), incomplete, "manual-copy"].sort());
  assert.equal(await readFile(join(parent, incomplete, "partial.txt"), "utf8"), "unfinished");
  assert.ok(await exists(join(parent, "manual-copy/snapshot.json")));
});

test("a linked backup cannot delete external files", async (t) => {
  const { root, store, parent, seed } = await fixture(t);
  for (let index = 1; index <= 5; index++) await seed(index);
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "important.txt"), "keep");
  await symlink(outside, join(parent, backupId(9)), process.platform === "win32" ? "junction" : "dir");
  await store.update(queued([9]));

  await store.pruneBackups();

  assert.equal(await readFile(join(outside, "important.txt"), "utf8"), "keep");
  assert.ok(await exists(join(parent, backupId(9))));
  assert.ok(await exists(join(parent, backupId(5), "snapshot.json")));
});

test("a relocated backups parent is not traversed", async (t) => {
  const { root, store, parent } = await fixture(t);
  const outside = join(root, "outside");
  for (let index = 1; index <= 5; index++) {
    await writeJson(join(outside, backupId(index), "snapshot.json"), {
      entries: [], createdAt: `2026-01-0${index}T00:00:00.000Z`,
    });
  }
  await symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
  await store.update(queued([1, 2]));

  await store.pruneBackups();

  assert.equal((await readdir(outside)).length, 5);
});

test("cleanup cannot remove a backup that is now the live data home", async (t) => {
  const { store, parent, seed } = await fixture(t);
  for (let index = 1; index <= 5; index++) await seed(index);
  const live = join(parent, backupId(1));
  const redirected = new ProgramStore(store.root, live);
  await redirected.update(queued([1]));

  await redirected.pruneBackups();

  assert.equal(await readFile(join(live, "data/conversation.json"), "utf8"), "current user data");
});
