import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import * as nativeFs from "node:fs/promises";
import { copyFile, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { authorizationScript, cleanupCommand, cleanupResults, MAC_SYSTEM_ROOT, systemTarget } from "../electron/macos-reclaim.mjs";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { basename, dirname, join, posix, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ProgramStore, exists } from "../electron/program-store.mjs";
import { findInstalledRuntime, installRuntime, recordRuntimeOwner, RUNTIME_REGISTRY } from "../electron/online-runtime.mjs";
import { desktopPlatform } from "../electron/platform.mjs";
import { createStorageQueue, defaultLauncherPaths, directorySize, namespaceKey, planKey, reclaimStorage, storageInventory, venvHome, versionKey } from "../electron/storage-reclaim.mjs";

const target = desktopPlatform();
const hex = length => randomUUID().replaceAll("-", "").padEnd(length, "0").slice(0, length);

/** Purpose: Build a disposable data home and evolution control root shaped like a real Windows installation. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cleo-storage-test-"));
  t.after(async () => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const dataHome = join(root, "home");
  const store = new ProgramStore(join(root, "control"), dataHome);
  await mkdir(join(dataHome, "memory"), { recursive: true });
  await writeFile(join(dataHome, "memory", "notes.md"), "real memory".repeat(10));
  await mkdir(join(dataHome, "data"), { recursive: true });
  await writeFile(join(dataHome, "data", "sessions.json"), "{}");
  const runtimes = join(dataHome, "runtimes");
  const online = join(runtimes, "online");
  await mkdir(online, { recursive: true });

  /** Register a program bundle; `plan` writes a runtime-plan so it owns an online runtime. */
  const addBuild = async (kind, version, { plan = null, register = true } = {}) => {
    const id = `${kind}-${randomUUID()}`;
    const resources = join(store.root, "builds", id, target.bundle, target.resources);
    await mkdir(join(resources, "python"), { recursive: true });
    const executable = join(store.root, "builds", id, target.bundle, target.executable);
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, "exe");
    await writeFile(join(resources, "app.asar"), "bundle ".repeat(100));
    if (plan) await writeFile(join(resources, "runtime-plan.json"), JSON.stringify({ schema: 1, plan }));
    if (register) {
      const state = await store.read();
      await store.update({ builds: [...state.builds, { id, kind, version, executable: `${target.bundle}/${target.executable}` }] });
    }
    return { id, resources };
  };
  /** Create a dependency namespace whose snapshot venv points at `home`. */
  const addNamespace = async (key, home, { snapshots = 1, version = hex(24) } = {}) => {
    const namespace = join(runtimes, key);
    const versionRoot = join(namespace, version);
    for (let index = 0; index < snapshots; index++) {
      const snapshot = join(versionRoot, hex(32));
      await mkdir(join(snapshot, "python", "Lib"), { recursive: true });
      await writeFile(join(snapshot, "python", "pyvenv.cfg"), `home = ${home}\nversion = 3.12.4\n`);
      await writeFile(join(snapshot, "python", "Lib", "big.bin"), "x".repeat(4096));
    }
    await writeFile(join(namespace, "state.json"), "{}");
    return namespace;
  };
  const addOnlineRuntime = async (key, version = "0.8.0", { completed = true } = {}) => {
    const directory = join(online, key);
    await mkdir(join(directory, "python"), { recursive: true });
    if (completed) await writeFile(join(directory, "ready.json"), JSON.stringify({ key, version }));
    await writeFile(join(directory, "python", "python.bin"), "y".repeat(2048));
    return directory;
  };
  const addArchive = async (version, { partial = false, legacy = false } = {}) => {
    if (legacy) {
      const path = join(store.root, "downloads", `v${version}-${target.archive}`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "zip".repeat(50));
      return path;
    }
    const directory = join(store.root, "downloads", target.id, version, hex(64));
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, partial ? `${target.archive}.${randomUUID()}.partial` : target.archive), "zip".repeat(50));
    return directory;
  };
  const inventory = (options = {}) => storageInventory({ dataHome, store, ...options });
  return { root, dataHome, store, runtimes, online, addBuild, addNamespace, addOnlineRuntime, addArchive, inventory };
}

const byId = (result, prefix) => result.entries.filter(entry => entry.id.startsWith(prefix));

/** A complete runtime the launch registry proves retired: the only installation that used it is gone. */
/** A complete runtime the launch registry shows retired (its only registered installation is gone). Evidence
 * alone never deletes it (#141); unless `consent` is false, the user has confirmed reclaiming it in the storage
 * page, which is the only way such a runtime is deleted. The deletion mechanics below run on that path. */
async function retiredRuntime(f, version, { consent = true } = {}) {
  const runtime = await f.addOnlineRuntime(hex(64), version);
  const path = join(f.online, RUNTIME_REGISTRY);
  let registry = { schema: 1, installations: {} };
  try { registry = JSON.parse(await nativeFs.readFile(path, "utf8")); } catch { /* first entry */ }
  registry.installations[join(f.root, "removed", hex(8), target.resources)] = { key: basename(runtime), version };
  await writeFile(path, JSON.stringify(registry));
  if (consent) await confirmInStoragePage(f, runtime);
  return runtime;
}

/** Journal the user's confirmation of exactly this directory, as the storage page's Reclaim does. */
async function confirmInStoragePage(f, ...paths) {
  const state = await f.store.read();
  const records = [...(state.storageConfirmed || [])];
  for (const path of paths) {
    const info = await nativeFs.lstat(path);
    records.push({ id: `online-runtime:${basename(path)}`, path, instance: `${info.ino}:${Math.round(info.birthtimeMs || 0)}` });
  }
  await f.store.update({ storageConfirmed: records });
}

/** What the storage page shows for a directory: its id and the instance the user confirms. */
async function seen(path) {
  const info = await nativeFs.lstat(path);
  return { id: `online-runtime:${basename(path)}`, instance: `${info.ino}:${Math.round(info.birthtimeMs || 0)}` };
}

async function healthyOnlineRuntime(f) {
  const build = await f.addBuild("official", "0.10.3", { plan: "latest" });
  const runtime = await f.addOnlineRuntime(await planKey(build.resources), "0.10.3");
  await mkdir(join(runtime, "browser"));
  await mkdir(join(runtime, "python", "bin"), { recursive: true });
  await writeFile(join(runtime, "python", process.platform === "win32" ? "python.exe" : "bin/python3"), "python");
  await writeFile(join(runtime, "browser", process.platform === "win32" ? "node.exe" : "node"), "node");
  return { dataHome: f.dataHome, store: f.store, currentResources: build.resources,
    currentBaseResources: runtime, currentVersion: "0.10.3", pruneOnlineRuntimes: true,
    runtimeInUse: async () => false };
}

test("healthy official updates retire the original baseline and leave one runtime across successive updates", async t => {
  const f = await fixture(t);
  const systemRoot = join(f.root, "system", "runtimes", "online");
  const prepare = async (kind, version, { root = f.online, managed = true } = {}) => {
    const build = await f.addBuild(kind, version, { plan: version });
    const key = await planKey(build.resources);
    const runtime = join(root, key);
    await readyAt(runtime, key, { version, ...(managed ? { managedUpdateRoot: f.store.root } : {}) });
    return { ...build, version, key, runtime };
  };
  const baseline = await prepare("baseline", "0.14.3", { root: systemRoot, managed: false });
  // The original baseline has never launched, and the other old runtime predates provenance markers.
  let previous = await prepare("official", "0.15.8", { managed: false });
  const { builds } = await f.store.read();
  const launcher = join(f.root, "installed", target.bundle);
  const launcherResources = join(launcher, target.resources);
  await nativeFs.cp(baseline.resources, launcherResources, { recursive: true });
  assert.equal(recordRuntimeOwner(systemRoot, launcherResources, baseline), true);
  await f.store.update({ baseline: baseline.id, active: previous.id, workspaceBase: previous.id, downloadedOfficial: previous.id,
    installedReleases: { [join(launcher, target.executable)]: baseline.version },
    builds: builds.map(build => build.id === baseline.id ? { ...build, baseline: true } : build) });
  const run = current => ({ dataHome: f.dataHome, store: f.store, onlineRoots: [systemRoot],
    currentResources: current.resources, currentBaseResources: current.runtime, currentVersion: current.version,
    pruneOnlineRuntimes: true, runtimeInUse: async () => false });
  const kept = async current => (await f.inventory({ ...run(current), measure: "none" })).entries
    .filter(entry => entry.kind === "online-runtime").map(entry => entry.path).sort();

  for (const version of ["0.16.0", "0.16.1"]) {
    const next = await prepare("official", version);
    const staged = await f.store.stage(next.id, { officialSelection: true });
    const starting = await f.store.activate();
    assert.equal(recordRuntimeOwner(f.online, previous.resources, previous), true);
    assert.equal(recordRuntimeOwner(f.online, next.resources, next), true);
    assert.deepEqual((await reclaimStorage(run(next))).removed, [], "wait for a successful startup");
    assert.equal(await exists(previous.runtime), true, "the previous startup remains possible during the switch");
    await f.store.healthy(staged.id, { executable: starting.executable, beforePrune: async () => {
      assert.equal((await f.store.read()).transaction, null, "the restart controller can exit before its bundle is pruned");
      assert.equal(await exists(previous.resources), true);
    } });
    assert.equal((await f.store.read()).baseline, next.id);
    assert.equal((await reclaimStorage(run(next))).failed.length, 0);
    assert.deepEqual(await kept(next), [next.runtime]);
    await assert.rejects(f.store.recover(previous.id));
    previous = next;
  }
  assert.equal(await exists(join(f.dataHome, "memory", "notes.md")), true);
});

test("unused managed runtimes wait for a healthy current program and readable ownership", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const abandonedKey = hex(64);
  const abandoned = join(f.online, abandonedKey);
  await readyAt(abandoned, abandonedKey, { managedUpdateRoot: f.store.root });
  const externalKey = hex(64);
  const external = join(f.online, externalKey);
  await readyAt(external, externalKey, { managedUpdateRoot: join(f.root, "other-control") });
  assert.deepEqual((await reclaimStorage({ ...options, pruneOnlineRuntimes: false })).removed, []);

  const registry = join(f.online, RUNTIME_REGISTRY);
  await writeFile(registry, "{");
  assert.deepEqual((await reclaimStorage(options)).removed, []);

  await writeFile(registry, JSON.stringify({ schema: 1, installations: {} }));
  const pendingDirectory = join(f.online, "pending");
  await mkdir(pendingDirectory);
  const pending = join(pendingDirectory, "external-install.json");
  await writeFile(pending, JSON.stringify({ schema: 1, location: join(f.root, "custom-install"),
    key: abandonedKey, createdAt: new Date().toISOString() }));
  assert.deepEqual((await reclaimStorage(options)).removed, []);

  await rm(pending);
  const blocked = await reclaimStorage({ ...options, runtimeInUse: async path => path === await nativeFs.realpath(abandoned) });
  assert.equal(blocked.failed.length, 1);
  assert.deepEqual((await reclaimStorage(options)).removed, [`online-runtime:${abandonedKey}`]);
  assert.equal(await exists(external), true);
});

test("a healthy update keeps every older runtime a retained program still uses and retires the rest only on proof", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const owned = [];
  for (const version of ["0.7.0", "0.8.2", "0.10.2"]) {
    const build = await f.addBuild("official", version, { plan: version });
    owned.push(await f.addOnlineRuntime(await planKey(build.resources), version));
  }
  const retired = [];
  for (const version of ["0.7.1", "0.9.0", "0.10.1"]) retired.push(await retiredRuntime(f, version));
  const result = await reclaimStorage(options);
  assert.equal(result.removed.length, 3);
  for (const path of owned) assert.equal(await exists(path), true);
  for (const path of retired) assert.equal(await exists(path), false);
  assert.equal(await exists(options.currentBaseResources), true);
  assert.equal(await exists(join(f.dataHome, "memory", "notes.md")), true);
  assert.deepEqual((await reclaimStorage(options)).removed, []);
});

test("current, a registered fallback and an unregistered older install: only proof or the user retires anything", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f); // 0.10.3 running
  const fallback = await f.addBuild("official", "0.9.3", { plan: "fallback" });
  await f.store.update({ baseline: fallback.id });
  const fallbackRuntime = await f.addOnlineRuntime(await planKey(fallback.resources), "0.9.3");
  // A legacy custom installation somewhere the scan cannot see, registered nowhere.
  const legacy = await f.addOnlineRuntime(hex(64), "0.10.0");
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  const inventory = await f.inventory({ ...options, fs });
  const entry = path => inventory.entries.find(e => e.path === path);
  assert.deepEqual([entry(options.currentBaseResources).ownership, entry(options.currentBaseResources).action], ["in-use", "keep"]);
  assert.deepEqual([entry(fallbackRuntime).ownership, entry(fallbackRuntime).action], ["in-use", "keep"]);
  assert.ok(entry(fallbackRuntime).owners.some(owner => owner.evidence === "registered-build"));
  assert.deepEqual([entry(legacy).ownership, entry(legacy).action, entry(legacy).confirmable], ["unknown", "keep", true]);
  await reclaimStorage({ ...options, fs });
  await reclaimStorage({ ...options, fs }, { manual: true });
  assert.deepEqual(removedPaths.filter(path => path.startsWith(f.online)), []);
  for (const path of [options.currentBaseResources, fallbackRuntime, legacy]) assert.equal(await exists(path), true);
  // Confirming the fallback's runtime does nothing; confirming the unknown one reclaims it.
  await reclaimStorage({ ...options, fs }, { confirmed: [await seen(fallbackRuntime)] });
  assert.equal(await exists(fallbackRuntime), true);
  await reclaimStorage({ ...options, fs }, { confirmed: [await seen(legacy)] });
  assert.equal(await exists(legacy), false);
});

test("a program that registers a retired runtime between the scan and the deletion keeps it", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const runtime = await retiredRuntime(f, "0.10.1");
  const result = await reclaimStorage({ ...options, runtimeInUse: async () => {
    // A program (for example the other channel, just installed) launches with this runtime and registers it.
    const build = await f.addBuild("official", "0.10.1", { register: false });
    const registry = JSON.parse(await nativeFs.readFile(join(f.online, RUNTIME_REGISTRY), "utf8"));
    registry.installations[build.resources] = { key: basename(runtime), version: "0.10.1" };
    await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify(registry));
    return false;
  } });
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /归属已变化/);
  assert.equal(await exists(join(runtime, "ready.json")), true);
});

test("online runtimes wait while the other release channel is switching programs", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const runtime = await retiredRuntime(f, "0.10.1");
  const sibling = { label: "Cleo Alpha", controlRoot: join(f.root, "alpha", "evolution") };
  await mkdir(sibling.controlRoot, { recursive: true });
  await writeFile(join(sibling.controlRoot, "state.json"), JSON.stringify({ builds: [], transaction: { id: "x", to: "y" } }));
  await reclaimStorage({ ...options, siblings: [sibling] });
  assert.equal(await exists(runtime), true);
  await writeFile(join(sibling.controlRoot, "state.json"), JSON.stringify({ builds: [], transaction: null }));
  assert.equal((await reclaimStorage({ ...options, siblings: [sibling] })).removed.length, 1);
});

test("online runtime pruning waits for health, a valid current plan and completed activation", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const old = await retiredRuntime(f, "0.10.2");
  for (const patch of [{ pruneOnlineRuntimes: false }, { currentBaseResources: null },
    { currentVersion: "0.10.4" }, { currentResources: join(f.root, "missing") }]) {
    await reclaimStorage({ ...options, ...patch });
    assert.equal(await exists(old), true);
  }
  await f.store.update({ transaction: { id: "pending", to: "next" } });
  await reclaimStorage(options);
  assert.equal(await exists(old), true);
});

test("a downloaded future runtime survives until that version starts successfully", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const future = await f.addOnlineRuntime(hex(64), "0.10.4");
  const invalid = await f.addOnlineRuntime(hex(64), "unknown");
  const older = await f.addOnlineRuntime(hex(64), "0.10.2");
  const old = await retiredRuntime(f, "0.10.2");
  await reclaimStorage(options);
  assert.equal(await exists(future), true);
  assert.equal(await exists(invalid), true);
  assert.equal(await exists(older), true, "an older version alone is no proof of retirement");
  assert.equal(await exists(old), false);
  assert.equal(await exists(options.currentBaseResources), true);
});

test("online runtime cleanup pauses during downloads and installer staging", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const old = await retiredRuntime(f, "0.10.2");
  await reclaimStorage({ ...options, downloadsBusy: () => true });
  assert.equal(await exists(old), true);
  const scratch = join(f.online, ".install-active");
  await mkdir(scratch);
  await reclaimStorage(options);
  assert.equal(await exists(old), true);
  await rm(scratch, { recursive: true });
  assert.equal((await reclaimStorage(options)).removed.length, 1);
});

test("running old runtimes remain intact and are retried after the process exits", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const old = await retiredRuntime(f, "0.10.2");
  const busy = await reclaimStorage({ ...options, runtimeInUse: async path => path === await nativeFs.realpath(old) });
  assert.equal(busy.failed.length, 1);
  assert.equal(await exists(join(old, "ready.json")), true);
  assert.equal(await exists(join(old, "python", "python.bin")), true);
  assert.deepEqual((await f.store.read()).storageCleanupPending, busy.failed.map(e => e.id));
  const retry = await reclaimStorage(options);
  assert.equal(retry.removed.length, 1);
  assert.deepEqual((await f.store.read()).storageCleanupPending, []);
});

test("failed image inspection never permits online runtime deletion", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const old = await retiredRuntime(f, "0.10.2");
  const result = await reclaimStorage({ ...options, runtimeInUse: async () => { throw new Error("image inspection denied"); } });
  assert.equal(result.failed.length, 1);
  assert.equal(await exists(join(old, "ready.json")), true);
});

test("a disappearing child during inspection is not reported as a removed runtime", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const old = await retiredRuntime(f, "0.10.2");
  const result = await reclaimStorage({ ...options, runtimeInUse: async () => {
    throw Object.assign(new Error("child disappeared"), { code: "ENOENT" });
  } });
  assert.deepEqual(result.removed, []);
  assert.equal(result.failed.length, 1);
  assert.equal(result.freedBytes, 0);
  assert.equal(await exists(join(old, "ready.json")), true);
});

test("a real running child protects its complete runtime until exit", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const options = { ...await healthyOnlineRuntime(f), runtimeInUse: undefined };
  const old = await retiredRuntime(f, "0.10.2");
  await mkdir(join(old, "browser"));
  const binary = join(old, "browser", process.platform === "win32" ? "node.exe" : "node");
  await copyFile(process.execPath, binary);
  const child = spawn(binary, ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  try {
    await Promise.race([once(child.stdout, "data", { signal: t.signal }),
      once(child, "error", { signal: t.signal }).then(([error]) => { throw error; })]);
    const busy = await reclaimStorage(options);
    assert.equal(busy.failed.length, 1);
    assert.equal(await exists(join(old, "ready.json")), true);
    assert.equal(await exists(join(old, "python", "python.bin")), true);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }
  assert.equal((await reclaimStorage(options)).removed.length, 1);
  assert.equal(await exists(old), false);
});

test("a damaged current runtime cannot authorize removal of the last working environment", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const old = await retiredRuntime(f, "0.10.2");
  await rm(join(options.currentBaseResources, "browser"), { recursive: true });
  await reclaimStorage(options);
  assert.equal(await exists(old), true);
});

test("a partial deletion retries even after a retired runtime loses its ready marker", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const old = await retiredRuntime(f, "0.10.2");
  const fs = { ...nativeFs, rm: async (path, flags) => {
    if (path === old) {
      await nativeFs.rm(join(old, "ready.json"));
      throw Object.assign(new Error("locked midway"), { code: "EPERM" });
    }
    return nativeFs.rm(path, flags);
  } };
  assert.equal((await reclaimStorage({ ...options, fs })).failed.length, 1);
  assert.equal(await exists(join(old, "ready.json")), false);
  await reclaimStorage({ ...options, downloadsBusy: () => true });
  assert.equal(await exists(old), true);
  assert.equal((await reclaimStorage(options)).removed.length, 1);
  assert.equal(await exists(old), false);
});

test("an installer starting during the image probe defers deletion", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const old = await retiredRuntime(f, "0.10.2");
  const result = await reclaimStorage({ ...options, runtimeInUse: async () => {
    await mkdir(join(f.online, ".install-new"));
    return false;
  } });
  assert.equal(result.failed.length, 1);
  assert.equal(await exists(join(old, "ready.json")), true);
});

test("pyvenv.cfg home parsing tolerates Windows paths and spacing", () => {
  assert.equal(venvHome("home = C:\\Program Files\\Cleo\\resources\\python\r\ninclude-system-site-packages = false\r\n"), "C:\\Program Files\\Cleo\\resources\\python");
  assert.equal(venvHome("version = 3.12\n"), null);
});

test("dependency namespaces survive while their program exists and are reclaimed once it is gone", async t => {
  const f = await fixture(t);
  const live = await f.addBuild("official", "0.8.2");
  const liveNamespace = await f.addNamespace(namespaceKey(live.resources), join(live.resources, "python"), { version: versionKey("0.8.2") });
  // Deleted program: the namespace key matches nothing and the venv home no longer exists.
  const orphan = await f.addNamespace(hex(24), join(f.store.root, "builds", "official-gone", target.bundle, target.resources, "python"), { snapshots: 2 });
  // Unregistered but present program (for example a copy the user installed by hand): keep.
  const foreign = join(f.root, "elsewhere", target.resources);
  await mkdir(join(foreign, "python"), { recursive: true });
  const foreignNamespace = await f.addNamespace(hex(24), join(foreign, "python"));
  const empty = join(f.runtimes, hex(24));
  await mkdir(empty); await writeFile(join(empty, "state.json"), "{}");

  const result = await f.inventory();
  const namespaces = byId(result, "runtime-namespace:");
  assert.equal(namespaces.length, 4);
  const liveEntry = namespaces.find(e => e.path.startsWith(liveNamespace));
  assert.equal(liveEntry.action, "keep");
  assert.match(liveEntry.reason, /程序 0\.8\.2/);
  assert.equal(namespaces.find(e => e.path === orphan).action, "reclaim");
  assert.equal(namespaces.find(e => e.path === orphan).snapshots, 2);
  assert.equal(namespaces.find(e => e.path === foreignNamespace).action, "keep");
  assert.match(namespaces.find(e => e.path === foreignNamespace).reason, /未登记/);
  assert.equal(namespaces.find(e => e.path === empty).action, "reclaim");
  assert.ok(result.reclaimableBytes > 0 && result.reclaimableBytes < result.totalBytes);
  assert.ok(byId(result, "user-data:").every(entry => entry.action === "keep"));
});

test("in-place upgrades leave old version snapshots that are reclaimed while the current version stays", async t => {
  const f = await fixture(t);
  // Installed launcher outside the evolution store: its release.json says which version runs now.
  const launcherRoot = join(f.root, "Program Files", target.bundle);
  const resources = join(launcherRoot, target.resources);
  await mkdir(join(resources, "python"), { recursive: true });
  const executable = join(launcherRoot, target.executable);
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, "exe");
  await writeFile(join(target.platform === "darwin" ? resources : launcherRoot, "release.json"), JSON.stringify({ app: "Cleo", version: "0.9.0" }));
  await f.store.update({ installedReleases: { [executable]: "0.7.0" } });
  const key = namespaceKey(resources);
  const current = join(await f.addNamespace(key, join(resources, "python"), { version: versionKey("0.9.0") }), versionKey("0.9.0"));
  const stale = join(await f.addNamespace(key, join(resources, "python"), { version: versionKey("0.7.0"), snapshots: 2 }), versionKey("0.7.0"));
  // A registered local build without a version keeps every version directory.
  const local = await f.addBuild("local", null);
  const localNamespace = await f.addNamespace(namespaceKey(local.resources), join(local.resources, "python"), { version: versionKey("0.5.0") });

  let result = await f.inventory();
  assert.equal(result.entries.find(e => e.path === current).action, "keep");
  assert.equal(result.entries.find(e => e.path === stale).action, "reclaim");
  assert.match(result.entries.find(e => e.path === stale).reason, /原地升级/);
  assert.equal(result.entries.find(e => e.path === stale).snapshots, 2);
  assert.ok(result.entries.filter(e => e.path.startsWith(localNamespace)).every(e => e.action === "keep"));

  // The running process protects its own version even without release.json.
  result = await f.inventory({ currentResources: join(f.root, "dev", target.resources), currentVersion: "0.7.0",
    currentRuntimeNamespace: join(f.runtimes, key) });
  assert.equal(result.entries.find(e => e.path === stale).action, "keep");
  await reclaimStorage({ dataHome: f.dataHome, store: f.store });
  assert.equal(await exists(stale), false);
  assert.equal(await exists(current), true);
});

test("a startup pass measures only what it reclaims", async t => {
  const f = await fixture(t);
  const live = await f.addBuild("official", "0.8.2");
  await f.addNamespace(namespaceKey(live.resources), join(live.resources, "python"));
  const orphan = await f.addNamespace(hex(24), join(f.root, "gone", "python"));
  const result = await f.inventory({ measure: "reclaim" });
  assert.ok(result.entries.find(e => e.path === orphan).bytes > 0);
  assert.ok(result.entries.filter(e => e.action === "keep").every(e => e.bytes === 0));
  assert.equal(result.totalBytes, result.reclaimableBytes);
});

test("the running program's namespace and runtime are protected even when unregistered", async t => {
  const f = await fixture(t);
  const current = join(f.root, "installed", target.resources);
  await mkdir(join(current, "python"), { recursive: true });
  await writeFile(join(current, "runtime-plan.json"), JSON.stringify({ schema: 1, plan: "current" }));
  const namespace = await f.addNamespace(namespaceKey(current), join(f.root, "nowhere", "python"));
  const key = await planKey(current);
  const runtime = await f.addOnlineRuntime(key, "0.7.0");
  const other = await f.addOnlineRuntime(hex(64), "0.8.1");
  const result = await f.inventory({ currentResources: current, currentRuntimeNamespace: namespace, currentBaseResources: runtime });
  assert.equal(result.entries.find(e => e.path.startsWith(namespace)).action, "keep");
  assert.equal(result.entries.find(e => e.path === runtime).action, "keep");
  assert.equal(result.entries.find(e => e.path === other).action, "keep");
  assert.match(result.entries.find(e => e.path === other).reason, /无法确认无人使用/);
});

test("online runtimes retain known owners and unproven orphans, and reclaim incomplete orphans", async t => {
  const f = await fixture(t);
  const retained = await f.addBuild("official", "0.8.2", { plan: "0.8.2" });
  const retiring = await f.addBuild("official", "0.7.1", { plan: "0.7.1", register: false });
  await f.store.update({ cleanupPending: [retiring.id] });
  const retainedRuntime = await f.addOnlineRuntime(await planKey(retained.resources), "0.8.2");
  const retiringRuntime = await f.addOnlineRuntime(await planKey(retiring.resources), "0.7.1");
  const unreferenced = await f.addOnlineRuntime(hex(64), "0.8.0");
  // A hand-installed program derives its snapshots from a runtime no registered build names.
  const handInstalled = join(f.root, "hand", target.resources);
  await mkdir(handInstalled, { recursive: true });
  const derived = await f.addOnlineRuntime(hex(64), "0.8.1");
  await f.addNamespace(hex(24), join(derived, "python"));
  const incomplete = join(f.online, hex(64));
  await mkdir(join(incomplete, "python"), { recursive: true });

  const result = await f.inventory();
  const find = path => result.entries.find(e => e.path === path);
  assert.equal(find(retainedRuntime).action, "keep");
  assert.match(find(retiringRuntime).reason, /等待退役/);
  assert.equal(find(retiringRuntime).action, "keep");
  assert.equal(find(unreferenced).action, "keep");
  assert.equal(find(derived).action, "keep");
  assert.equal(find(incomplete).action, "reclaim");
  assert.match(find(incomplete).reason, /未完成/);
});

test("package caches follow the size policy and an active installation suspends them", async t => {
  const f = await fixture(t);
  for (const name of ["pip-cache", "npm-cache", "downloads"]) {
    await mkdir(join(f.online, name), { recursive: true });
    await writeFile(join(f.online, name, "blob"), "c".repeat(1000));
  }
  let result = await f.inventory();
  let caches = byId(result, "package-cache:");
  assert.equal(caches.length, 3);
  assert.ok(caches.every(e => e.action === "reclaim" && e.policy === "manual"));
  assert.equal(result.automaticBytes, 0);
  assert.equal(result.reclaimableBytes, 3000);

  result = await f.inventory({ cacheLimit: 1000 });
  assert.ok(byId(result, "package-cache:").every(e => e.policy === "automatic"));
  assert.equal(result.automaticBytes, 3000);

  const scratch = join(f.online, `.install-${hex(6)}`);
  await mkdir(scratch); await writeFile(join(scratch, "partial"), "p");
  result = await f.inventory({ cacheLimit: 1000 });
  assert.ok(byId(result, "package-cache:").every(e => e.action === "keep"));
  assert.equal(result.entries.find(e => e.path === scratch).action, "keep");
  // The same scratch directory a day later is a crash leftover.
  result = await f.inventory({ now: Date.now() + 25 * 60 * 60 * 1000 });
  assert.equal(result.entries.find(e => e.path === scratch).action, "reclaim");
  assert.ok(byId(result, "package-cache:").every(e => e.action === "reclaim"));
});

test("release archives keep the newest, protected and in-progress downloads and reclaim superseded ones", async t => {
  const f = await fixture(t);
  const unknown = await f.addArchive("unrecognized");
  const old = await f.addArchive("0.5.6");
  const current = await f.addArchive("0.7.0");
  const pending = await f.addArchive("0.8.1");
  const newest = await f.addArchive("0.9.0");
  const partial = await f.addArchive("0.8.2", { partial: true });
  const legacy = await f.addArchive("0.6.0", { legacy: true });
  const options = { currentVersion: "0.7.0", protectedVersions: ["0.8.1"] };
  let result = await f.inventory(options);
  const find = path => result.entries.find(e => e.path === path);
  assert.equal(find(unknown).action, "keep");
  assert.equal(find(old).action, "reclaim");
  assert.equal(find(current).action, "keep");
  assert.equal(find(pending).action, "keep");
  assert.equal(find(newest).action, "keep");
  assert.equal(find(partial).action, "keep");
  assert.equal(find(legacy).action, "reclaim");
  result = await f.inventory({ ...options, downloadsBusy: () => true });
  assert.ok(byId(result, "release-download:").every(e => e.action === "keep"));
});

test("retained builds are kept; old data copies are reclaimable on request only", async t => {
  const f = await fixture(t);
  const base = await f.addBuild("official", "0.4.1");
  const active = await f.addBuild("official", "0.8.2");
  const last = "apply-11111111-1111-1111-1111-111111111111";
  const older = "apply-22222222-2222-2222-2222-222222222222";
  const partial = "apply-33333333-3333-3333-3333-333333333333";
  await f.store.update({ baseline: base.id, active: active.id, lastApplication: { backup: last } });
  for (const id of [last, older, "manual-copy"]) {
    await mkdir(join(f.store.root, "backups", id, "data"), { recursive: true });
    await writeFile(join(f.store.root, "backups", id, "data", "copy.json"), "copy".repeat(100));
    await writeFile(join(f.store.root, "backups", id, "snapshot.json"), JSON.stringify({ entries: ["data"], createdAt: "2026-01-01T00:00:00.000Z" }));
  }
  await mkdir(join(f.store.root, "backups", partial, "memory"), { recursive: true });
  const result = await f.inventory();
  assert.ok(byId(result, "build:").every(e => e.action === "keep"));
  assert.match(result.entries.find(e => e.id === `build:${base.id}`).reason, /初始可用版本/);
  assert.match(result.entries.find(e => e.id === `build:${active.id}`).reason, /当前程序/);
  const backup = id => result.entries.find(e => e.id === `backup:${id}`);
  // The last switch naming a copy does not make it a rollback dependency (#166).
  for (const id of [last, older]) {
    assert.deepEqual([backup(id).action, backup(id).policy], ["reclaim", "manual"]);
    assert.match(backup(id).reason, /回退不需要/);
  }
  assert.deepEqual([backup(partial).action, backup(partial).policy], ["reclaim", "manual"]);
  assert.match(backup(partial).reason, /未完成/);
  assert.equal(backup("manual-copy").action, "keep");
  assert.match(backup("manual-copy").reason, /未知/);
  assert.ok(result.reclaimableBytes >= 800);
  assert.equal(result.automaticBytes, 0);

  // A healthy startup's automatic pass neither measures nor deletes them.
  const automatic = await reclaimStorage({ dataHome: f.dataHome, store: f.store });
  assert.equal(automatic.removed.some(id => id.startsWith("backup:")), false);
  assert.equal(await exists(join(f.store.root, "backups", last)), true);
  const manual = await reclaimStorage({ dataHome: f.dataHome, store: f.store }, { manual: true });
  assert.deepEqual(manual.removed.filter(id => id.startsWith("backup:")).sort(), [last, older, partial].map(id => `backup:${id}`).sort());
  assert.deepEqual(await nativeFs.readdir(join(f.store.root, "backups")), ["manual-copy"]);
  assert.equal(await exists(join(f.dataHome, "memory", "notes.md")), true);
});

test("a switch in flight keeps its data copy, and a confirmed deletion that failed is retried automatically", async t => {
  const f = await fixture(t);
  const flight = "apply-44444444-4444-4444-4444-444444444444";
  const old = "apply-55555555-5555-5555-5555-555555555555";
  for (const id of [flight, old]) {
    await mkdir(join(f.store.root, "backups", id, "memory"), { recursive: true });
    await writeFile(join(f.store.root, "backups", id, "memory", "m.md"), "m".repeat(64));
    await writeFile(join(f.store.root, "backups", id, "snapshot.json"), JSON.stringify({ entries: ["memory"], createdAt: "2026-01-01T00:00:00.000Z" }));
  }
  await f.store.update({ transaction: { id: flight.slice(6), backup: null, phase: "staged" } });
  let result = await f.inventory();
  assert.equal(result.entries.find(e => e.id === `backup:${flight}`).action, "keep");
  assert.match(result.entries.find(e => e.id === `backup:${flight}`).reason, /切换进行中/);

  await f.store.update({ transaction: null });
  let locked = true;
  const fs = { ...nativeFs, rm: async (path, options) => {
    if (locked && resolve(path) === resolve(join(f.store.root, "backups", old))) {
      // Windows removes part of the tree before hitting the locked file.
      await nativeFs.rm(join(path, "snapshot.json"), { force: true });
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    }
    return nativeFs.rm(path, options);
  } };
  const first = await reclaimStorage({ dataHome: f.dataHome, store: f.store, fs }, { manual: true });
  assert.deepEqual(first.failed.map(item => item.id), [`backup:${old}`]);
  assert.deepEqual((await f.store.read()).storageCleanupPending, [`backup:${old}`]);
  result = await f.inventory();
  const retry = result.entries.find(e => e.id === `backup:${old}`);
  assert.deepEqual([retry.action, retry.policy], ["reclaim", "automatic"]);
  assert.match(retry.reason, /未完成/);
  locked = false;
  const second = await reclaimStorage({ dataHome: f.dataHome, store: f.store, fs });
  assert.deepEqual(second.removed, [`backup:${old}`]);
  assert.equal(await exists(join(f.store.root, "backups", old)), false);
  assert.equal(await exists(join(f.store.root, "backups", flight)), false, "the finished switch's copy went with the manual pass");
});

test("old data copies behind links are never deleted", async t => {
  const f = await fixture(t);
  const outside = join(f.root, "outside");
  const id = "apply-66666666-6666-6666-6666-666666666666";
  await mkdir(join(outside, id), { recursive: true });
  await writeFile(join(outside, id, "snapshot.json"), JSON.stringify({ entries: [], createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(join(outside, "precious.txt"), "keep");
  await mkdir(f.store.root, { recursive: true });
  try { await symlink(outside, join(f.store.root, "backups"), "junction"); }
  catch (error) { if (error.code === "EPERM") { t.skip("symlinks unavailable"); return; } throw error; }
  const result = await reclaimStorage({ dataHome: f.dataHome, store: f.store }, { manual: true });
  assert.equal(result.inventory.entries.some(e => e.kind === "backup"), false);
  assert.equal(result.inventory.entries.find(e => e.id === "unknown:backups").action, "keep");
  assert.equal(await exists(join(outside, id, "snapshot.json")), true);

  // A single linked copy inside a real backups directory is skipped as well.
  await rm(join(f.store.root, "backups"));
  await mkdir(join(f.store.root, "backups"));
  await symlink(join(outside, id), join(f.store.root, "backups", id), "junction");
  await reclaimStorage({ dataHome: f.dataHome, store: f.store }, { manual: true });
  assert.equal(await exists(join(outside, id, "snapshot.json")), true);
  assert.equal(await exists(join(outside, "precious.txt")), true);
});

test("reclaim journals intent, removes only reclaimable entries and retries failures later", async t => {
  const f = await fixture(t);
  const live = await f.addBuild("official", "0.8.2", { plan: "0.8.2" });
  const liveNamespace = await f.addNamespace(namespaceKey(live.resources), join(live.resources, "python"), { version: versionKey("0.8.2") });
  const orphanA = await f.addNamespace(hex(24), join(f.root, "gone-a", "python"));
  const orphanB = await f.addNamespace(hex(24), join(f.root, "gone-b", "python"));
  const liveRuntime = await f.addOnlineRuntime(await planKey(live.resources), "0.8.2");
  const incompleteRuntime = await f.addOnlineRuntime(hex(64), "0.8.0", { completed: false });
  await mkdir(join(f.online, "pip-cache")); await writeFile(join(f.online, "pip-cache", "blob"), "c".repeat(100));
  const oldArchive = await f.addArchive("0.5.6");
  await f.addArchive("0.9.0");

  let locked = true;
  const fs = { ...nativeFs, rm: async (path, options) => {
    if (locked && resolve(path) === resolve(orphanB)) { const error = new Error("locked"); error.code = "EPERM"; throw error; }
    return nativeFs.rm(path, options);
  } };
  const options = { dataHome: f.dataHome, store: f.store, fs };
  const first = await reclaimStorage(options);
  assert.deepEqual(first.failed.map(item => item.id), [`runtime-namespace:${orphanB.split(/[\\/]/).pop()}`]);
  assert.equal(first.removed.length, 3);
  assert.equal(await exists(orphanA), false);
  assert.equal(await exists(incompleteRuntime), false);
  assert.equal(await exists(oldArchive), false);
  assert.equal(await exists(orphanB), true);
  // Convenience caches stay on an automatic pass.
  assert.equal(await exists(join(f.online, "pip-cache")), true);
  assert.equal(await exists(liveNamespace), true);
  assert.equal(await exists(liveRuntime), true);
  assert.equal(await exists(join(f.dataHome, "memory", "notes.md")), true);
  let state = await f.store.read();
  assert.deepEqual(state.storageCleanupPending, first.failed.map(item => item.id));
  assert.equal(state.lastStorageCleanup.failed, 1);
  assert.equal(state.lastStorageCleanup.removed, 3);
  assert.ok(first.freedBytes > 0);
  assert.equal(first.inventory.pending.length, 1);

  locked = false;
  const second = await reclaimStorage(options, { manual: true });
  assert.equal(second.failed.length, 0);
  assert.equal(await exists(orphanB), false);
  assert.equal(await exists(join(f.online, "pip-cache")), false);
  state = await f.store.read();
  assert.deepEqual(state.storageCleanupPending, []);
  assert.equal(state.lastStorageCleanup.manual, true);
  const third = await reclaimStorage(options);
  assert.deepEqual(third, { removed: [], failed: [], freedBytes: 0, estimatedBytes: 0, diskFreedBytes: null, inventory: third.inventory });
});

test("linked entries and anything overlapping user data are refused", async t => {
  const f = await fixture(t);
  const outside = join(f.root, "outside");
  await mkdir(join(outside, hex(24), hex(24)), { recursive: true });
  await writeFile(join(outside, "precious.txt"), "do not delete");
  const linked = join(f.runtimes, hex(24));
  try { await symlink(outside, linked, "junction"); }
  catch (error) { if (error.code === "EPERM") { t.skip("symlinks unavailable"); return; } throw error; }
  // A data entry living under runtimes would make a namespace overlap user data.
  const overlapping = join(f.runtimes, hex(24));
  await mkdir(join(overlapping, hex(24), hex(32)), { recursive: true });
  const result = await reclaimStorage({ dataHome: join(overlapping, hex(24)), store: f.store });
  assert.equal(result.removed.length, 0);
  const inventory = await f.inventory();
  assert.equal(inventory.entries.some(e => e.path === linked), false);
  await reclaimStorage({ dataHome: f.dataHome, store: f.store });
  assert.equal(await exists(join(outside, "precious.txt")), true);
});

test("another release channel's programs and snapshots keep the shared online runtime", async t => {
  const f = await fixture(t);
  // The sibling channel (Cleo Alpha) has its own registry and data home but installs into the same online root.
  const sibling = { label: "Cleo Alpha", controlRoot: join(f.root, "alpha-userdata", "evolution"), dataHome: join(f.root, "alpha-home") };
  const id = `official-${randomUUID()}`;
  const resources = join(sibling.controlRoot, "builds", id, target.bundle, target.resources);
  await mkdir(resources, { recursive: true });
  await writeFile(join(resources, "runtime-plan.json"), JSON.stringify({ schema: 1, plan: "alpha-0.9.1" }));
  await writeFile(join(sibling.controlRoot, "state.json"), JSON.stringify({ builds: [{ id, kind: "official", version: "0.9.1-alpha" }] }));
  const byPlan = await f.addOnlineRuntime(await planKey(resources), "0.9.1-alpha");
  const bySnapshot = await f.addOnlineRuntime(hex(64), "0.8.9-alpha");
  const alphaRuntimes = join(sibling.dataHome, "runtimes", hex(24), hex(24), hex(32), "python");
  await mkdir(alphaRuntimes, { recursive: true });
  await writeFile(join(alphaRuntimes, "pyvenv.cfg"), `home = ${join(bySnapshot, "python")}\n`);
  const orphan = await f.addOnlineRuntime(hex(64), "0.8.0", { completed: false });

  const without = await f.inventory();
  assert.match(without.entries.find(e => e.path === byPlan).reason, /无法确认无人使用/, "the sibling owner is unknown unless declared");
  const result = await f.inventory({ siblings: [sibling] });
  const find = path => result.entries.find(e => e.path === path);
  assert.equal(find(byPlan).action, "keep");
  assert.match(find(byPlan).reason, /Cleo Alpha/);
  assert.equal(find(bySnapshot).action, "keep");
  assert.equal(find(orphan).action, "reclaim");
});

test("a runtimes directory linked to user data is never inventoried or reclaimed", async t => {
  const f = await fixture(t);
  await rm(f.runtimes, { recursive: true, force: true });
  // Real memory data whose folder names happen to look like a runtime namespace and snapshot.
  const lookalike = join(f.dataHome, "memory", hex(24), hex(24), hex(32), "python");
  await mkdir(lookalike, { recursive: true });
  await writeFile(join(lookalike, "pyvenv.cfg"), `home = ${join(f.root, "gone", "python")}\n`);
  await writeFile(join(f.dataHome, "memory", "notes.md"), "irreplaceable");
  try { await symlink(join(f.dataHome, "memory"), f.runtimes, "junction"); }
  catch (error) { if (error.code === "EPERM") { t.skip("links unavailable"); return; } throw error; }

  const inventory = await f.inventory();
  assert.equal(inventory.entries.filter(e => e.kind === "runtime-namespace").length, 0);
  assert.equal(inventory.reclaimableBytes, 0);
  const result = await reclaimStorage({ dataHome: f.dataHome, store: f.store }, { manual: true });
  assert.equal(result.removed.length, 0);
  assert.equal(await exists(join(lookalike, "pyvenv.cfg")), true);
  assert.equal(await exists(join(f.dataHome, "memory", "notes.md")), true);
});

test("an entry that resolves into user data through a link is refused at reclaim time", async t => {
  const f = await fixture(t);
  // The inventory decided on a plain orphan namespace; a link swapped in underneath must still not reach user data.
  const orphan = await f.addNamespace(hex(24), join(f.root, "gone", "python"));
  const fs = { ...nativeFs, realpath: async path => resolve(path) === resolve(orphan) ? join(f.dataHome, "memory") : nativeFs.realpath(path) };
  const result = await reclaimStorage({ dataHome: f.dataHome, store: f.store, fs });
  assert.equal(result.removed.length, 0);
  assert.equal(result.failed.length, 0, "the inventory already refused it, so nothing was attempted");
  const entry = result.inventory.entries.find(e => e.path === orphan);
  assert.equal(entry.action, "keep");
  assert.match(entry.reason, /用户数据/);
  assert.equal(await exists(orphan), true);
});

test("queued storage requests resolve to their own results in order", async () => {
  const queue = createStorageQueue();
  const order = [];
  const slow = queue(async () => { await new Promise(done => setTimeout(done, 30)); order.push("reclaim"); return { removed: [] }; });
  const fast = queue(async () => { order.push("inventory"); return { entries: [] }; });
  const failing = queue(async () => { throw new Error("boom"); });
  const after = queue(async () => ({ entries: [1] }));
  assert.deepEqual(await slow, { removed: [] });
  assert.deepEqual(await fast, { entries: [] });
  await assert.rejects(failing, /boom/);
  assert.deepEqual(await after, { entries: [1] });
  assert.deepEqual(order, ["reclaim", "inventory"]);
});

test("an installed launcher that never opened the evolution registry keeps its online runtime", async t => {
  const f = await fixture(t);
  // A chat-only installation of the other channel: a launcher on disk, no builds, no state.json, no snapshots.
  const launcherRoot = join(f.root, "Programs", target.bundle);
  const resources = join(launcherRoot, target.resources);
  await mkdir(resources, { recursive: true });
  await mkdir(dirname(join(launcherRoot, target.executable)), { recursive: true });
  await writeFile(join(launcherRoot, target.executable), "exe");
  await writeFile(join(resources, "runtime-plan.json"), JSON.stringify({ schema: 1, plan: "stable-0.9.0" }));
  await writeFile(join(target.platform === "darwin" ? resources : launcherRoot, "release.json"), JSON.stringify({ app: "Cleo", version: "0.9.0" }));
  const runtime = await f.addOnlineRuntime(await planKey(resources), "0.9.0");
  const orphan = await f.addOnlineRuntime(hex(64), "0.8.0", { completed: false });
  const missing = join(f.root, "Programs", "Cleo Alpha", target.executable);

  const result = await f.inventory({ installedExecutables: [join(launcherRoot, target.executable), missing] });
  const find = path => result.entries.find(e => e.path === path);
  assert.equal(find(runtime).action, "keep");
  assert.match(find(runtime).reason, /已安装的 Cleo 0\.9\.0/);
  assert.equal(find(orphan).action, "reclaim");
  // Completed runtimes without a known launcher remain protected, but cannot name their owner.
  assert.match((await f.inventory()).entries.find(e => e.path === runtime).reason, /无法确认无人使用/);
});

test("default launcher locations cover both channels on every platform", () => {
  assert.deepEqual(defaultLauncherPaths("win32", { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }),
    ["C:\\Users\\u\\AppData\\Local\\Programs\\Cleo\\Cleo.exe"]);
  assert.deepEqual(defaultLauncherPaths("win32", {}), []);
  const mac = defaultLauncherPaths("darwin", { HOME: "/Users/u" });
  assert.ok(mac.includes(posix.join("/Applications", "Cleo.app", "Contents", "MacOS", "Cleo")));
  assert.ok(mac.includes(posix.join("/Users/u/Applications", "Cleo Alpha.app", "Contents", "MacOS", "Cleo")));
  assert.ok(defaultLauncherPaths("linux", {}).some(path => path.includes("Cleo Alpha")));
});

test("legacy script installations outside discoverable locations keep completed shared runtimes", async t => {
  const f = await fixture(t);
  const launcherRoot = join(f.root, "legacy-custom-install", target.bundle);
  const resources = join(launcherRoot, target.resources);
  await mkdir(resources, { recursive: true });
  await mkdir(dirname(join(launcherRoot, target.executable)), { recursive: true });
  await writeFile(join(launcherRoot, target.executable), "exe");
  await writeFile(join(resources, "runtime-plan.json"), JSON.stringify({ schema: 1, plan: "legacy-custom" }));
  // download.ps1 -InstallRoot records installation metadata locally, without an Inno registration.
  await writeFile(join(launcherRoot, "install.json"), JSON.stringify({ schema_version: 1, app: "Cleo", version: "0.9.0",
    installed_at: new Date().toISOString(), sha256: hex(64) }));
  const runtime = await f.addOnlineRuntime(await planKey(resources), "0.9.0");
  const alphaHome = join(f.root, "alpha-home");
  const store = new ProgramStore(join(f.root, "alpha-control"), alphaHome);
  const options = { dataHome: alphaHome, store, onlineRoots: [f.online], installedExecutables: [] };
  const inventory = await storageInventory(options);
  assert.equal(inventory.entries.find(entry => entry.path === runtime).action, "keep");
  for (const manual of [false, true]) {
    const result = await reclaimStorage(options, { manual });
    assert.equal(result.removed.length, 0);
    assert.equal(await exists(runtime), true);
    assert.equal(await exists(join(launcherRoot, target.executable)), true);
  }
});

test("invalid completion markers do not retain incomplete runtime remnants", async t => {
  const f = await fixture(t);
  const mismatched = await f.addOnlineRuntime(hex(64));
  const malformed = await f.addOnlineRuntime(hex(64));
  await writeFile(join(mismatched, "ready.json"), JSON.stringify({ key: hex(64), version: "0.8.0" }));
  await writeFile(join(malformed, "ready.json"), "invalid JSON");
  const result = await reclaimStorage({ dataHome: f.dataHome, store: f.store });
  assert.equal(result.removed.length, 2);
  assert.equal(await exists(mismatched), false);
  assert.equal(await exists(malformed), false);
});

test("an unreadable completion marker stops cleanup before deleting any runtime", async t => {
  const f = await fixture(t);
  const runtime = await f.addOnlineRuntime(hex(64));
  const incomplete = await f.addOnlineRuntime(hex(64), "0.8.0", { completed: false });
  const denied = Object.assign(new Error("completion marker access denied"), { code: "EACCES" });
  const fs = { ...nativeFs, readFile: async (path, ...args) => {
    if (resolve(path) === join(runtime, "ready.json")) throw denied;
    return nativeFs.readFile(path, ...args);
  } };
  await assert.rejects(reclaimStorage({ dataHome: f.dataHome, store: f.store, fs }), error => error === denied);
  assert.equal(await exists(runtime), true);
  assert.equal(await exists(incomplete), true);
  assert.equal((await f.store.read()).storageCleanupPending, undefined);
});

test("the launch registry names which installation still uses an online runtime", async t => {
  const f = await fixture(t);
  const installation = join(f.root, "Programs", target.bundle, target.resources);
  await mkdir(installation, { recursive: true });
  await writeFile(join(installation, "runtime-plan.json"), JSON.stringify({ schema: 1, plan: "registered" }));
  const key = await planKey(installation);
  const runtime = await f.addOnlineRuntime(key, "0.11.0");
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [installation]: { key, version: "0.11.0", updatedAt: new Date().toISOString() } } }));
  const result = await f.inventory();
  const entry = result.entries.find(e => e.path === runtime);
  assert.equal(entry.action, "keep");
  assert.equal(entry.ownership, "in-use");
  assert.deepEqual(entry.owners.map(owner => owner.evidence), ["launch-registry"]);
  assert.match(entry.owners[0].label, /Cleo 0\.11\.0/);
  assert.match(entry.reason, /0\.11\.0/);
  assert.deepEqual(entry.evidence, []);
  // The registry file itself is bookkeeping, not an unknown directory to report.
  assert.ok(!result.entries.some(e => e.path === join(f.online, RUNTIME_REGISTRY)));
  // Every online runtime carries an ownership verdict and its evidence.
  const current = await f.inventory(await healthyOnlineRuntime(f));
  for (const online of current.entries.filter(e => e.kind === "online-runtime")) {
    assert.ok(["in-use", "retired", "unknown"].includes(online.ownership), online.id);
    assert.ok(Array.isArray(online.owners) && Array.isArray(online.evidence), online.id);
  }
  assert.equal(current.entries.find(e => e.ownership === "in-use" && e.owners.some(o => o.evidence === "current-program")).action, "keep");
});

test("a runtime whose registered installations all upgraded or vanished is retired under the health gate", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  // Newer than the current version, so the version-based rule does not apply; only the registry can retire it.
  const stale = await f.addOnlineRuntime(hex(64), "9.9.9");
  const unproven = await f.addOnlineRuntime(hex(64), "9.9.8");
  const missing = join(f.root, "removed", target.resources);
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [options.currentResources]: { key: basename(stale), version: "0.10.2", updatedAt: "2026-10-01T00:00:00Z" },
    [missing]: { key: basename(stale), version: "0.10.1", updatedAt: "2026-09-01T00:00:00Z" } } }));

  const gated = (await f.inventory({ ...options, pruneOnlineRuntimes: false })).entries.find(e => e.path === stale);
  assert.equal(gated.action, "keep");
  assert.equal(gated.ownership, "unknown");
  assert.equal(gated.evidence.length, 2, "evidence is listed even while the gate keeps the runtime");

  const entries = (await f.inventory(options)).entries;
  const retired = entries.find(e => e.path === stale);
  // Evidence is shown, not acted on: unregistered older installs may still share the runtime.
  assert.equal(retired.action, "keep");
  assert.equal(retired.confirmable, true);
  assert.equal(retired.ownership, "unknown");
  assert.deepEqual(retired.evidence.map(e => e.kind).sort(), ["installation-removed", "installation-upgraded"]);
  assert.match(retired.reason, /已登记的使用者已退役/);
  assert.deepEqual(retired.owners, []);
  assert.deepEqual((await reclaimStorage(options)).removed, []);
  assert.equal(await exists(stale), true);
  await confirmInStoragePage(f, stale);
  const kept = entries.find(e => e.path === unproven);
  assert.equal(kept.action, "keep");
  assert.equal(kept.ownership, "unknown");
  assert.deepEqual(kept.evidence, []);
  assert.equal(entries.find(e => e.path === options.currentBaseResources).ownership, "in-use");

  const result = await reclaimStorage(options);
  assert.ok(result.removed.includes(retired.id));
  assert.equal(await exists(stale), false);
  assert.equal(await exists(unproven), true);
  assert.equal(await exists(options.currentBaseResources), true);
});

test("history journaled by an in-place upgrade retires the runtime the installation left", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  // The current program used `old` before upgrading in place; the launch registry now names the
  // current key and keeps `old` in history. Without a version the version rule cannot retire it.
  const old = await f.addOnlineRuntime(hex(64), null);
  const current = basename(options.currentBaseResources);
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [options.currentResources]: { key: current, version: "0.10.3", updatedAt: "2026-10-30T00:00:00Z",
      history: [{ key: basename(old), version: null, leftAt: "2026-10-30T00:00:00Z" }] } } }));
  const entries = (await f.inventory(options)).entries;
  const retired = entries.find(e => e.path === old);
  assert.equal(retired.ownership, "unknown");
  assert.equal(retired.action, "keep");
  assert.deepEqual(retired.evidence.map(e => e.kind), ["installation-upgraded"]);
  assert.equal(entries.find(e => e.path === options.currentBaseResources).ownership, "in-use");
  // Once the installation itself is gone, its history is evidence of removal instead.
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [join(f.root, "gone", target.resources)]: { key: hex(64), version: "0.10.3",
      history: [{ key: basename(old), version: null, leftAt: "2026-10-30T00:00:00Z" }] } } }));
  const removed = (await f.inventory(options)).entries.find(e => e.path === old);
  assert.equal(removed.ownership, "unknown");
  assert.deepEqual(removed.evidence.map(e => e.kind), ["installation-removed"]);
  assert.deepEqual((await reclaimStorage(options)).removed, []);
  await confirmInStoragePage(f, old);
  const result = await reclaimStorage(options);
  assert.ok(result.removed.includes(removed.id));
  assert.equal(await exists(old), false);
  assert.equal(await exists(options.currentBaseResources), true);
});

test("a corrupt or foreign launch registry is no evidence either way", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const runtime = await f.addOnlineRuntime(hex(64), "9.9.9");
  for (const text of ["not json", JSON.stringify({ schema: 2, installations: { [options.currentResources]: { key: basename(runtime) } } }),
    JSON.stringify({ schema: 1, installations: { [join(f.root, "gone")]: { key: hex(64), version: "1.0.0" } } })]) {
    await writeFile(join(f.online, RUNTIME_REGISTRY), text);
    const entry = (await f.inventory(options)).entries.find(e => e.path === runtime);
    assert.equal(entry.action, "keep", text);
    assert.equal(entry.ownership, "unknown", text);
    assert.deepEqual(entry.evidence, []);
    assert.equal((await reclaimStorage(options)).removed.length, 0, text);
  }
  assert.equal(await exists(runtime), true);
});

test("a runtime of unknown ownership is reclaimed only after the user confirms it, under the same gates", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  // Newer than the running version and registered nowhere: no rule can prove it retired.
  const unknown = await f.addOnlineRuntime(hex(64), "9.9.9");
  const id = `online-runtime:${basename(unknown)}`;
  let entry = (await f.inventory(options)).entries.find(e => e.id === id);
  assert.deepEqual([entry.ownership, entry.action, entry.confirmable], ["unknown", "keep", true]);
  await reclaimStorage(options);
  await reclaimStorage(options, { manual: true });
  assert.equal(await exists(unknown), true, "neither cleanup pass decides for the user");

  // Without the health gate, or while a switch is in flight, there is nothing to confirm.
  entry = (await f.inventory({ ...options, pruneOnlineRuntimes: false })).entries.find(e => e.id === id);
  assert.equal(entry.confirmable, undefined);
  await reclaimStorage({ ...options, pruneOnlineRuntimes: false }, { confirmed: [await seen(unknown)] });
  await f.store.update({ transaction: { id: "pending", to: "next" } });
  await reclaimStorage(options, { confirmed: [await seen(unknown)] });
  assert.equal(await exists(unknown), true);
  await f.store.update({ transaction: null });

  // A running process still makes the confirmed deletion fail, and the confirmation is kept for the retry.
  let running = true;
  const busy = { ...options, runtimeInUse: async () => running };
  const failed = await reclaimStorage(busy, { confirmed: [await seen(unknown)] });
  assert.deepEqual(failed.failed.map(item => item.id), [id]);
  assert.equal(await exists(unknown), true);
  entry = failed.inventory.entries.find(e => e.id === id);
  assert.equal(entry.action, "reclaim");
  running = false;
  const retried = await reclaimStorage(busy);
  assert.deepEqual(retried.removed, [id]);
  assert.equal(await exists(unknown), false);
  assert.equal(await exists(options.currentBaseResources), true);
});

test("confirming a runtime someone uses does not reclaim it", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const result = await reclaimStorage(options, { confirmed: [await seen(options.currentBaseResources)] });
  assert.equal(result.removed.length, 0);
  assert.equal(await exists(options.currentBaseResources), true);
  // An older runtime without proof is not retired by its version; one the registry retires shows why.
  const older = await f.addOnlineRuntime(hex(64), "0.10.1");
  const old = await retiredRuntime(f, "0.10.0");
  const entries = (await f.inventory(options)).entries;
  assert.deepEqual([entries.find(e => e.path === older).ownership, entries.find(e => e.path === older).confirmable], ["unknown", true]);
  const retired = entries.find(e => e.path === old);
  assert.deepEqual([retired.ownership, retired.evidence.map(item => item.kind)], ["unknown", ["installation-removed"]]);
});

test("a current runtime whose python3 is a link to python3.x still passes the health gate, a link outside it does not", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const python = join(options.currentBaseResources, "python", "bin", "python3");
  await rm(python);
  await writeFile(join(options.currentBaseResources, "python", "bin", "python3.12"), "python");
  await symlink("python3.12", python);
  const old = await retiredRuntime(f, "0.10.2");
  // A link that leaves the runtime is no proof the current runtime is complete.
  const outside = join(f.root, "outside-python");
  await writeFile(outside, "python");
  await rm(python); await symlink(outside, python);
  await reclaimStorage(options);
  assert.equal(await exists(old), true);
  await rm(python); await symlink("python3.12", python);
  await reclaimStorage(options);
  assert.equal(await exists(old), false);
});

test("deleted sizes are scanned estimates; an entry already gone counts nothing; disk change is measured separately", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const kept = await retiredRuntime(f, "0.10.1");
  const keptBytes = await directorySize(kept);
  const vanished = await retiredRuntime(f, "0.10.0");
  const fs = { ...nativeFs, rm: async (path, flags) => {
    // Something else removed this one first: the pass deleted nothing there.
    if (path === vanished) { await nativeFs.rm(path, flags); throw Object.assign(new Error("gone"), { code: "ENOENT" }); }
    return nativeFs.rm(path, flags);
  } };
  const result = await reclaimStorage({ ...options, fs });
  assert.deepEqual(result.removed.sort(), [`online-runtime:${basename(kept)}`, `online-runtime:${basename(vanished)}`].sort());
  const size = result.inventory.lastCleanup.estimatedBytes;
  assert.equal(size, keptBytes, "only the runtime this pass deleted is counted");
  assert.equal(result.freedBytes, size);
  assert.equal(typeof result.diskFreedBytes, "number");
  assert.deepEqual((await f.store.read()).lastStorageCleanup.estimatedBytes, size);
  // Without a measurable filesystem the disk change is unknown, not assumed.
  const blind = await reclaimStorage({ ...options, fs: { ...nativeFs, statfs: undefined } });
  assert.equal(blind.diskFreedBytes, null);
});

test("an installation upgraded in place but not started yet keeps the runtime its new plan names", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  // A custom installation that last launched with A; its files now plan B (installer ran, no start since).
  const custom = join(f.root, "Custom", target.bundle, target.resources);
  await mkdir(custom, { recursive: true });
  await writeFile(join(custom, "runtime-plan.json"), JSON.stringify({ schema: 1, plan: "B" }));
  const a = await f.addOnlineRuntime(hex(64), "0.10.0");
  const b = await f.addOnlineRuntime(await planKey(custom), "0.10.1");
  // Another installation that used B is gone: on its own that would retire B.
  const gone = join(f.root, "Gone", target.resources);
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [custom]: { key: basename(a), version: "0.10.0" }, [gone]: { key: basename(b), version: "0.10.1" } } }));
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  const entry = (await f.inventory({ ...options, fs })).entries.find(e => e.path === b);
  assert.deepEqual([entry.ownership, entry.action], ["in-use", "keep"]);
  assert.ok(entry.owners.some(owner => owner.evidence === "installation-plan"));
  await reclaimStorage({ ...options, fs });
  assert.equal(removedPaths.includes(b), false);
  assert.equal(await exists(b), true);
  // A is what the installation left behind: retired by evidence, kept until the user confirms it.
  const left = (await f.inventory(options)).entries.find(e => e.path === a);
  assert.deepEqual([left.ownership, left.action, left.confirmable], ["unknown", "keep", true]);
  assert.equal(await exists(a), true);
});

test("retirement evidence alone never deletes, and a deletion journal is never consent", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const runtime = await retiredRuntime(f, "0.10.1", { consent: false });
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  // An earlier pass journaled this id (for example a program up to v0.15.1 did); that is not the user's consent.
  await f.store.update({ storageCleanupPending: [`online-runtime:${basename(runtime)}`] });
  const result = await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths, []);
  assert.deepEqual((await f.store.read()).storageConfirmed ?? [], []);
  let entry = result.inventory.entries.find(e => e.path === runtime);
  assert.deepEqual([entry.ownership, entry.action, entry.confirmable], ["unknown", "keep", true]);
  // Without the evidence it is unknown, and still kept.
  await rm(join(f.online, RUNTIME_REGISTRY));
  entry = (await reclaimStorage({ ...options, fs })).inventory.entries.find(e => e.path === runtime);
  assert.deepEqual([entry.ownership, entry.action], ["unknown", "keep"]);
  assert.deepEqual(removedPaths, []);
});

test("a confirmation covers the instance the user saw: a runtime rebuilt under the same key needs a new one", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const unknown = await f.addOnlineRuntime(hex(64), "9.9.9");
  const id = `online-runtime:${basename(unknown)}`;
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  // Confirmed, but the first deletion fails on a running process.
  const failed = await reclaimStorage({ ...options, fs, runtimeInUse: async () => true }, { confirmed: [await seen(unknown)] });
  assert.equal(failed.failed.length, 1);
  assert.equal((await f.store.read()).storageConfirmed.length, 1);
  // Something else removes it; a full default pass sees it gone and retires the confirmation.
  await nativeFs.rm(unknown, { recursive: true });
  await reclaimStorage({ ...options, fs });
  assert.deepEqual((await f.store.read()).storageCleanupPending, []);
  assert.deepEqual((await f.store.read()).storageConfirmed, []);
  // An older installation prepares the same key again: a new instance nobody confirmed.
  await f.addOnlineRuntime(basename(unknown), "9.9.9");
  const again = await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths, []);
  const entry = again.inventory.entries.find(e => e.id === id);
  assert.deepEqual([entry.ownership, entry.action], ["unknown", "keep"]);
});

test("a rebuilt instance does not inherit a confirmation even when no pass saw the gap", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const unknown = await f.addOnlineRuntime(hex(64), "9.9.9");
  const id = `online-runtime:${basename(unknown)}`;
  await reclaimStorage({ ...options, runtimeInUse: async () => true }, { confirmed: [await seen(unknown)] });
  await nativeFs.rm(unknown, { recursive: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  await f.addOnlineRuntime(basename(unknown), "9.9.9");
  await reclaimStorage(options);
  assert.equal(await exists(join(unknown, "ready.json")), true);
});

test("a confirmed instance that failed on a lock is still retried, also after a restart", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const unknown = await f.addOnlineRuntime(hex(64), "9.9.9");
  const listed = (await f.inventory(options)).entries.find(e => e.path === unknown);
  await reclaimStorage({ ...options, runtimeInUse: async () => true }, { confirmed: [{ id: listed.id, instance: listed.instance }] });
  assert.equal(await exists(unknown), true);
  const reopened = new ProgramStore(f.store.root, f.dataHome);
  const retry = await reclaimStorage({ ...options, store: reopened });
  assert.deepEqual(retry.removed, [listed.id]);
  // A confirmation for an instance the user did not see confirms nothing.
  const other = await f.addOnlineRuntime(hex(64), "9.9.8");
  await reclaimStorage(options, { confirmed: [{ id: `online-runtime:${basename(other)}`, instance: "1:1" }] });
  assert.equal(await exists(other), true);
});

test("a runtimes directory relocated through a link is neither scanned for runtimes nor cleaned", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  // Replace runtimes with a link to an unrelated directory that looks like a runtime root with proof of retirement.
  const elsewhere = join(f.root, "elsewhere");
  await nativeFs.rename(f.runtimes, join(f.root, "moved-runtimes"));
  await mkdir(join(elsewhere, "online"), { recursive: true });
  const key = hex(64);
  await mkdir(join(elsewhere, "online", key, "python"), { recursive: true });
  await writeFile(join(elsewhere, "online", key, "ready.json"), JSON.stringify({ key, version: "0.1.0" }));
  await writeFile(join(elsewhere, "online", RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [join(f.root, "gone", "resources")]: { key, version: "0.1.0" } } }));
  try { await symlink(elsewhere, f.runtimes, "junction"); }
  catch (error) { if (error.code === "EPERM") { t.skip("symlinks unavailable"); return; } throw error; }
  const result = await reclaimStorage({ ...options, currentBaseResources: null }, { manual: true });
  assert.equal(result.inventory.entries.some(e => e.kind === "online-runtime"), false);
  assert.ok(result.inventory.entries.some(e => e.id === "unknown:runtimes"));
  assert.equal(await exists(join(elsewhere, "online", key, "ready.json")), true);
  // The same holds when only the online directory is the link.
  await rm(f.runtimes);
  await mkdir(f.runtimes);
  await symlink(join(elsewhere, "online"), f.online, "junction");
  await reclaimStorage({ ...options, currentBaseResources: null }, { manual: true });
  assert.equal(await exists(join(elsewhere, "online", key, "ready.json")), true);
});

test("deletion waits for no one: a live cleanup lock keeps the runtime, a stale one is taken over", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const runtime = await retiredRuntime(f, "0.10.1");
  const lock = join(f.online, ".cleanup.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  const busy = await reclaimStorage(options);
  assert.match(busy.failed[0].error, /另一项清理/);
  assert.equal(await exists(join(runtime, "ready.json")), true);
  // The lock file is bookkeeping, not an unknown directory.
  assert.equal(busy.inventory.entries.some(e => e.path === lock), false);
  await writeFile(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
  const taken = await reclaimStorage(options);
  assert.equal(taken.removed.length, 1);
  assert.equal(await exists(lock), false);
});

test("a directory replaced after the scan but before the journal is neither deleted now nor after a restart", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const unknown = await f.addOnlineRuntime(hex(64), "9.9.9");
  const confirmation = await seen(unknown);
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  // The store is the real one; the replacement happens right when the deletion journal is about to be written.
  let replaced = false;
  const store = Object.create(f.store);
  store.update = async patch => {
    if (!replaced && "storageConfirmed" in patch) {
      replaced = true;
      await nativeFs.rm(unknown, { recursive: true });
      await new Promise(resolve => setTimeout(resolve, 20));
      await f.addOnlineRuntime(basename(unknown), "9.9.9");
    }
    return f.store.update(patch);
  };
  const result = await reclaimStorage({ ...options, store, fs }, { confirmed: [confirmation] });
  assert.equal(replaced, true);
  assert.deepEqual(removedPaths, []);
  assert.match(result.failed[0].error, /已被替换|归属已变化/);
  // Only what the user confirmed was journaled, and the next start does not act on it.
  assert.notEqual((await seen(unknown)).instance, confirmation.instance);
  assert.ok(((await f.store.read()).storageConfirmed || []).every(item => item.instance === confirmation.instance));
  const restarted = await reclaimStorage({ ...options, store: new ProgramStore(f.store.root, f.dataHome), fs });
  assert.deepEqual(removedPaths, []);
  const entry = restarted.inventory.entries.find(e => e.path === unknown);
  assert.deepEqual([entry.ownership, entry.action], ["unknown", "keep"]);
  assert.deepEqual((await f.store.read()).storageConfirmed, []);
});

test("a cleanup lock is released only by its holder, and a live holder is never taken over however old", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const lock = join(f.online, ".cleanup.lock");
  const first = await retiredRuntime(f, "0.10.1");
  // While this pass holds the lock, another cleaner takes it over (as after a crash) with its own token.
  await reclaimStorage({ ...options, runtimeInUse: async () => {
    await writeFile(lock, JSON.stringify({ pid: process.pid, token: "someone-else", at: new Date().toISOString() }));
    return false;
  } });
  assert.equal(await exists(first), false);
  assert.equal(JSON.parse(await nativeFs.readFile(lock, "utf8")).token, "someone-else", "our release left their lock alone");
  // That holder is alive and its lock is an hour old: still not taken over.
  const old = new Date(Date.now() - 60 * 60 * 1000);
  await nativeFs.utimes(lock, old, old);
  const second = await retiredRuntime(f, "0.10.0");
  const busy = await reclaimStorage(options);
  assert.match(busy.failed[0].error, /另一项清理/);
  assert.equal(await exists(join(second, "ready.json")), true);
});

test("an old data copy replaced after the user confirmed the cleanup is kept by the identity check alone", async t => {
  const f = await fixture(t);
  const id = "apply-77777777-7777-7777-7777-777777777777";
  const copy = join(f.store.root, "backups", id);
  const make = async () => {
    await mkdir(join(copy, "data"), { recursive: true });
    await writeFile(join(copy, "snapshot.json"), JSON.stringify({ entries: ["data"], createdAt: "2026-01-01T00:00:00.000Z" }));
  };
  await make();
  const listed = (await f.inventory()).entries.find(e => e.id === `backup:${id}`);
  // Replaced after the user saw it: a manual pass over what the user saw must not delete the new one.
  await nativeFs.rm(copy, { recursive: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  await make();
  const result = await reclaimStorage({ dataHome: f.dataHome, store: f.store }, { manual: true, copies: [{ id: listed.id, instance: listed.instance }] });
  assert.equal(result.removed.includes(listed.id), false);
  assert.equal(await exists(join(copy, "snapshot.json")), true);
  // The copy the user did see is deleted.
  const now = (await f.inventory()).entries.find(e => e.id === `backup:${id}`);
  await reclaimStorage({ dataHome: f.dataHome, store: f.store }, { manual: true, copies: [{ id: now.id, instance: now.instance }] });
  assert.equal(await exists(copy), false);
});

test("where the filesystem reports no creation time, a confirmation lasts only for the pass it was given in", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const unknown = await f.addOnlineRuntime(hex(64), "9.9.9");
  // A filesystem without birth times: inode numbers alone cannot tell a rebuilt directory apart.
  const fs = { ...nativeFs, lstat: async (...args) => Object.assign(await nativeFs.lstat(...args), { birthtimeMs: 0 }) };
  const info = await nativeFs.lstat(unknown);
  const confirmation = { id: `online-runtime:${basename(unknown)}`, instance: `${info.ino}:0` };
  const failed = await reclaimStorage({ ...options, fs, runtimeInUse: async () => true }, { confirmed: [confirmation] });
  assert.equal(failed.failed.length, 1);
  assert.deepEqual((await f.store.read()).storageConfirmed, [], "not journaled for later passes");
  await reclaimStorage({ ...options, fs });
  assert.equal(await exists(join(unknown, "ready.json")), true, "a retry needs the user to confirm again");
  await reclaimStorage({ ...options, fs }, { confirmed: [confirmation] });
  assert.equal(await exists(unknown), false);
});

/** A program package an installer is about to publish, whose valid runtime plan names `key`. */
async function stagedPackage(f, name) {
  const resources = join(f.root, name, "resources");
  await mkdir(join(resources, "runtime"), { recursive: true });
  const files = {};
  const digest = text => createHash("sha256").update(text).digest("hex");
  for (const file of ["requirements.txt", "package.json", "package-lock.json", "cleo.whl"]) {
    await writeFile(join(resources, "runtime", file), file);
    files[file] = digest(file);
  }
  const artifact = { archive: "a.tar.gz", url: "https://example.test/a.tar.gz", version: "1", sha256: digest("a"), bytes: 1 };
  await writeFile(join(resources, "runtime-plan.json"), JSON.stringify({ schema: 1, platform: target.id, version: "0.10.5",
    files, wheel: { archive: "cleo.whl" }, python: artifact, node: artifact }));
  return resources;
}

async function readyAt(directory, key, fields = {}) {
  await mkdir(join(directory, "python", "bin"), { recursive: true });
  await mkdir(join(directory, "browser"), { recursive: true });
  await writeFile(join(directory, "python", process.platform === "win32" ? "python.exe" : "bin/python3"), "python");
  await writeFile(join(directory, "browser", process.platform === "win32" ? "node.exe" : "node"), "node");
  await writeFile(join(directory, "ready.json"), JSON.stringify({ key, version: "0.10.5", ...fields }));
}

test("a runtime handed to an installer stays until its program is published and first starts offline", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const staging = await stagedPackage(f, "staging");
  const key = await planKey(staging);
  const b = join(f.online, key);
  await readyAt(b, key);
  // B was used by an installation that is gone: on its own, proof of retirement.
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [join(f.root, "Gone", "resources")]: { key, version: "0.10.4", updatedAt: "2026-01-01T00:00:00Z" } } }));
  const final = join(f.root, "Custom Cleo", "resources");
  // The installer prepares from staging and names where it will publish (CLEO_INSTALL_LOCATION).
  assert.equal(await installRuntime({ resources: staging, root: f.online, location: final }), b);
  assert.deepEqual((await nativeFs.readdir(f.online)).filter(name => name.startsWith(".install-")), []);
  // Publication is paused; a healthy startup cleans up in between.
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  const entry = (await f.inventory({ ...options, fs })).entries.find(e => e.path === b);
  assert.deepEqual([entry.ownership, entry.action], ["in-use", "keep"]);
  assert.ok(entry.owners.some(owner => owner.evidence === "installation-pending"));
  await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths.filter(path => path.startsWith(f.online)), []);
  // The program is published, then started for the first time without a network.
  await mkdir(final, { recursive: true });
  await copyFile(join(staging, "runtime-plan.json"), join(final, "runtime-plan.json"));
  assert.equal(findInstalledRuntime(final, f.dataHome), b);
  // Its start fulfilled the pending installation; its ordinary registration keeps protecting B.
  assert.deepEqual(await nativeFs.readdir(join(f.online, "pending")), []);
  await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths.filter(path => path.startsWith(f.online)), []);
});

test("an in-place upgrade being installed keeps both the runtime its program uses now and the one it was prepared", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  // The installation exists and still plans A; the installer prepared B for the new package.
  const final = await stagedPackage(f, "Installed");
  const a = join(f.online, await planKey(final));
  await readyAt(a, basename(a));
  const staging = await stagedPackage(f, "staging");
  await writeFile(join(staging, "runtime", "cleo.whl"), "newer wheel");
  const plan = JSON.parse(await nativeFs.readFile(join(staging, "runtime-plan.json"), "utf8"));
  plan.files["cleo.whl"] = createHash("sha256").update("newer wheel").digest("hex");
  await writeFile(join(staging, "runtime-plan.json"), JSON.stringify(plan));
  const b = join(f.online, await planKey(staging));
  await readyAt(b, basename(b));
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [final]: { key: basename(a), version: "0.10.4", updatedAt: "2026-01-01T00:00:00Z" } } }));
  assert.equal(await installRuntime({ resources: staging, root: f.online, location: final }), b);
  await reclaimStorage(options);
  assert.equal(await exists(join(a, "ready.json")), true);
  assert.equal(await exists(join(b, "ready.json")), true);
});

test("a pending installation whose program never appeared stops protecting after a day", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const staging = await stagedPackage(f, "staging");
  const key = await planKey(staging);
  await readyAt(join(f.online, key), key);
  const final = join(f.root, "Never Published", "resources");
  await installRuntime({ resources: staging, root: f.online, location: final });
  let entry = (await f.inventory(options)).entries.find(e => e.id === `online-runtime:${key}`);
  assert.deepEqual([entry.ownership, entry.action], ["in-use", "keep"]);
  const [name] = await nativeFs.readdir(join(f.online, "pending"));
  const intent = JSON.parse(await nativeFs.readFile(join(f.online, "pending", name), "utf8"));
  intent.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  await writeFile(join(f.online, "pending", name), JSON.stringify(intent));
  // Expired, it no longer owns the runtime, and nothing proves retirement: it waits for the user.
  entry = (await reclaimStorage(options)).inventory.entries.find(e => e.id === `online-runtime:${key}`);
  assert.deepEqual([entry.ownership, entry.action], ["unknown", "keep"]);
});

/** Hand B to an installer that will publish at `final`, with B's earlier user gone (on its own, proof of retirement). */
async function handOver(f, final, { installedPlan = null } = {}) {
  const staging = await stagedPackage(f, "staging");
  const key = await planKey(staging);
  const b = join(f.online, key);
  await readyAt(b, key);
  const registry = { schema: 1, installations: { [join(f.root, "Gone", "resources")]: { key, version: "0.10.4", updatedAt: "2026-01-01T00:00:00Z" } } };
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify(registry));
  assert.equal(await installRuntime({ resources: staging, root: f.online, location: final }), b);
  return { staging, key, b };
}

async function cleanTwiceAndPublish(f, options, { staging, b }, final) {
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  await reclaimStorage({ ...options, fs });
  // And again as after a restart.
  await reclaimStorage({ ...options, fs, store: new ProgramStore(f.store.root, f.dataHome) });
  assert.deepEqual(removedPaths.filter(path => path.startsWith(f.online)), []);
  assert.equal(await exists(join(b, "ready.json")), true);
  await mkdir(final, { recursive: true });
  await copyFile(join(staging, "runtime-plan.json"), join(final, "runtime-plan.json"));
  assert.equal(findInstalledRuntime(final, f.dataHome), b, "the first offline start finds B");
  assert.deepEqual(await nativeFs.readdir(join(f.online, "pending")), [], "and that start ends the pending installation");
}

test("an in-place upgrade whose old program starts again before publication keeps B", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  // The final location still holds A.
  const final = join(f.root, "Custom Cleo", "resources");
  const installed = await stagedPackage(f, "installed-a");
  await writeFile(join(installed, "runtime", "cleo.whl"), "older wheel");
  const planA = JSON.parse(await nativeFs.readFile(join(installed, "runtime-plan.json"), "utf8"));
  planA.files["cleo.whl"] = createHash("sha256").update("older wheel").digest("hex");
  await mkdir(final, { recursive: true });
  await writeFile(join(final, "runtime-plan.json"), JSON.stringify(planA));
  const a = join(f.online, await planKey(final));
  await readyAt(a, basename(a));
  const handed = await handOver(f, final);
  // Before the installer publishes B, the user starts A from that location: an ordinary launch registration.
  assert.equal(findInstalledRuntime(final, f.dataHome), a);
  assert.equal(JSON.parse(await nativeFs.readFile(join(f.online, RUNTIME_REGISTRY), "utf8")).installations[final].key, basename(a));
  await nativeFs.rm(join(final, "runtime-plan.json"));
  await cleanTwiceAndPublish(f, options, handed, final);
});

test("a retained 0.15.1 starting elsewhere before publication keeps B", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const final = join(f.root, "Custom Cleo", "resources");
  const handed = await handOver(f, final);
  // Another location starts with the launch code v0.15.1 shipped, which rewrites installations.json.
  const legacy = await import("./fixtures/online-runtime-v0.15.1.mjs");
  const other = await stagedPackage(f, "retained-0.15.1");
  await writeFile(join(other, "runtime", "cleo.whl"), "0.15.1 wheel");
  const planC = JSON.parse(await nativeFs.readFile(join(other, "runtime-plan.json"), "utf8"));
  planC.files["cleo.whl"] = createHash("sha256").update("0.15.1 wheel").digest("hex");
  await writeFile(join(other, "runtime-plan.json"), JSON.stringify(planC));
  const c = join(f.online, await planKey(other));
  await readyAt(c, basename(c));
  assert.equal(legacy.findInstalledRuntime(other, f.dataHome), c);
  assert.ok(JSON.parse(await nativeFs.readFile(join(f.online, RUNTIME_REGISTRY), "utf8")).installations[other]);
  await cleanTwiceAndPublish(f, options, handed, final);
});

async function backdatePending(f, hours) {
  for (const name of await nativeFs.readdir(join(f.online, "pending"))) {
    const path = join(f.online, "pending", name);
    const intent = JSON.parse(await nativeFs.readFile(path, "utf8"));
    intent.createdAt = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    await writeFile(path, JSON.stringify(intent));
  }
}

async function spyFs() {
  const removedPaths = [];
  return { removedPaths, fs: { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } } };
}

test("a program published the same day and first opened the next day keeps B throughout", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const final = join(f.root, "Custom Cleo", "resources");
  const { staging, b } = await handOver(f, final);
  // Published right away, with the plan that names B; nobody opens it that day.
  await mkdir(final, { recursive: true });
  await copyFile(join(staging, "runtime-plan.json"), join(final, "runtime-plan.json"));
  await backdatePending(f, 25);
  // Meanwhile another program starts (settling records) and healthy startups clean up.
  const other = await stagedPackage(f, "other");
  await writeFile(join(other, "runtime", "cleo.whl"), "other wheel");
  const planC = JSON.parse(await nativeFs.readFile(join(other, "runtime-plan.json"), "utf8"));
  planC.files["cleo.whl"] = createHash("sha256").update("other wheel").digest("hex");
  await writeFile(join(other, "runtime-plan.json"), JSON.stringify(planC));
  const c = join(f.online, await planKey(other));
  await readyAt(c, basename(c));
  assert.equal(findInstalledRuntime(other, f.dataHome), c);
  assert.equal((await nativeFs.readdir(join(f.online, "pending"))).length, 1, "a published record outlives its day");
  const { removedPaths, fs } = await spyFs();
  const entry = (await f.inventory({ ...options, fs })).entries.find(e => e.path === b);
  assert.deepEqual([entry.ownership, entry.action], ["in-use", "keep"]);
  await reclaimStorage({ ...options, fs });
  await reclaimStorage({ ...options, fs, store: new ProgramStore(f.store.root, f.dataHome) });
  assert.deepEqual(removedPaths, []);
  // Hour 25: the first, offline, start.
  assert.equal(findInstalledRuntime(final, f.dataHome), b);
  assert.deepEqual(await nativeFs.readdir(join(f.online, "pending")), []);
  await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths, []);
});

test("a first start that cannot write its registration keeps the pending record", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const final = join(f.root, "Custom Cleo", "resources");
  const { staging, b } = await handOver(f, final);
  await mkdir(final, { recursive: true });
  await copyFile(join(staging, "runtime-plan.json"), join(final, "runtime-plan.json"));
  // installations.json cannot be replaced (the root refuses new files); the pending directory itself is writable.
  await nativeFs.chmod(f.online, 0o555);
  try { assert.equal(findInstalledRuntime(final, f.dataHome), b, "the start itself still works"); }
  finally { await nativeFs.chmod(f.online, 0o755); }
  assert.equal((await nativeFs.readdir(join(f.online, "pending"))).length, 1, "the record stays until a registration replaces it");
  const { removedPaths, fs } = await spyFs();
  await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths, []);
  assert.equal(findInstalledRuntime(final, f.dataHome), b);
  assert.deepEqual(await nativeFs.readdir(join(f.online, "pending")), []);
});

test("a pending record that cannot be read pauses automatic deletion in its root until it can", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const final = join(f.root, "Custom Cleo", "resources");
  const { staging, b } = await handOver(f, final);
  const [name] = await nativeFs.readdir(join(f.online, "pending"));
  const record = join(f.online, "pending", name);
  await nativeFs.chmod(record, 0o000);
  const { removedPaths, fs } = await spyFs();
  try {
    const result = await reclaimStorage({ ...options, fs });
    assert.deepEqual(removedPaths, []);
    assert.equal(result.inventory.entries.find(e => e.path === b).action, "keep");
  } finally { await nativeFs.chmod(record, 0o644); }
  // Readable again: the record owns B; published and started, B stays protected.
  assert.equal((await f.inventory(options)).entries.find(e => e.path === b).ownership, "in-use");
  await mkdir(final, { recursive: true });
  await copyFile(join(staging, "runtime-plan.json"), join(final, "runtime-plan.json"));
  assert.equal(findInstalledRuntime(final, f.dataHome), b);
});

test("a pending directory that is a link is neither written, settled through, nor trusted by cleanup", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const elsewhere = join(f.root, "elsewhere-pending");
  await mkdir(elsewhere);
  const staging = await stagedPackage(f, "staging");
  const key = await planKey(staging);
  const outsideRecord = join(elsewhere, "keep-me.json");
  await writeFile(outsideRecord, JSON.stringify({ schema: 1, location: join(f.root, "x"), key, createdAt: "2020-01-01T00:00:00Z" }));
  await symlink(elsewhere, join(f.online, "pending"));
  await readyAt(join(f.online, key), key);
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [join(f.root, "Gone", "resources")]: { key, version: "0.10.4", updatedAt: "2026-01-01T00:00:00Z" } } }));
  await assert.rejects(installRuntime({ resources: staging, root: f.online, location: join(f.root, "Custom", "resources") }),
    error => error.retryable === true);
  // A start settling records does not reach through the link.
  findInstalledRuntime(staging, f.dataHome);
  assert.equal(await exists(outsideRecord), true);
  const { removedPaths, fs } = await spyFs();
  await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths, []);
});

/** Publish B at `final`, age the record past its day, and make the published plan unreadable. */
async function publishedButUnreadable(t, f) {
  const final = join(f.root, "Custom Cleo", "resources");
  const handed = await handOver(f, final);
  await mkdir(final, { recursive: true });
  await copyFile(join(handed.staging, "runtime-plan.json"), join(final, "runtime-plan.json"));
  await backdatePending(f, 25);
  await nativeFs.chmod(join(final, "runtime-plan.json"), 0o000);
  t.after(() => nativeFs.chmod(join(final, "runtime-plan.json"), 0o644).catch(() => {}));
  return { ...handed, final, restore: () => nativeFs.chmod(join(final, "runtime-plan.json"), 0o644) };
}

test("hour 25: a published plan that cannot be read right now keeps the record and B", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const { b, final, restore } = await publishedButUnreadable(t, f);
  const { removedPaths, fs } = await spyFs();
  const entry = (await f.inventory({ ...options, fs })).entries.find(e => e.path === b);
  assert.deepEqual([entry.ownership, entry.action], ["in-use", "keep"]);
  await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths, []);
  assert.equal((await nativeFs.readdir(join(f.online, "pending"))).length, 1);
  await restore();
  assert.equal(findInstalledRuntime(final, f.dataHome), b, "the first offline start after recovery finds B");
});

test("hour 25: another program starting while the published plan is unreadable keeps the record, and later cleanup keeps B", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const { b, final, restore } = await publishedButUnreadable(t, f);
  const other = await stagedPackage(f, "other");
  await writeFile(join(other, "runtime", "cleo.whl"), "other wheel");
  const planC = JSON.parse(await nativeFs.readFile(join(other, "runtime-plan.json"), "utf8"));
  planC.files["cleo.whl"] = createHash("sha256").update("other wheel").digest("hex");
  await writeFile(join(other, "runtime-plan.json"), JSON.stringify(planC));
  const c = join(f.online, await planKey(other));
  await readyAt(c, basename(c));
  assert.equal(findInstalledRuntime(other, f.dataHome), c);
  assert.equal((await nativeFs.readdir(join(f.online, "pending"))).length, 1, "an unreadable plan proves nothing");
  await restore();
  const { removedPaths, fs } = await spyFs();
  await reclaimStorage({ ...options, fs });
  assert.deepEqual(removedPaths, []);
  assert.equal(findInstalledRuntime(final, f.dataHome), b);
});

test("an expired record whose location provably plans another runtime is settled", async t => {
  const f = await fixture(t);
  const final = join(f.root, "Custom Cleo", "resources");
  const { staging } = await handOver(f, final);
  await mkdir(final, { recursive: true });
  await writeFile(join(final, "runtime-plan.json"), "a different plan");
  await backdatePending(f, 25);
  // Any start settles it: the location is readable and plans something else.
  findInstalledRuntime(staging, f.dataHome);
  assert.deepEqual(await nativeFs.readdir(join(f.online, "pending")), []);
});

test("a runtime an unregistered v0.10.3 custom install shares is kept even when a registered user of it is gone", async t => {
  const f = await fixture(t);
  const options = await healthyOnlineRuntime(f);
  const legacy = await import("./fixtures/online-runtime-v0.10.3.mjs");
  // A custom installation from before the launch registry: it finds B and records nothing.
  const custom = await stagedPackage(f, "Legacy Custom");
  const key = await planKey(custom);
  const b = join(f.online, key);
  await readyAt(b, key);
  assert.equal(legacy.findInstalledRuntime(custom, f.dataHome), b);
  assert.equal(await exists(join(f.online, RUNTIME_REGISTRY)), false);
  let entry = (await f.inventory(options)).entries.find(e => e.path === b);
  assert.deepEqual([entry.ownership, entry.action], ["unknown", "keep"]);
  // A registered installation elsewhere also used B and is gone: proof about that installation only.
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [join(f.root, "Gone", "resources")]: { key, version: "0.10.4", updatedAt: "2026-01-01T00:00:00Z" } } }));
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  const result = await reclaimStorage({ ...options, fs });
  await reclaimStorage({ ...options, fs, store: new ProgramStore(f.store.root, f.dataHome) });
  assert.deepEqual(removedPaths, []);
  entry = result.inventory.entries.find(e => e.path === b);
  assert.deepEqual([entry.ownership, entry.action, entry.confirmable], ["unknown", "keep", true]);
  assert.ok(entry.evidence.some(item => item.kind === "installation-removed"), "the evidence is shown for the user to judge");
  assert.equal(legacy.findInstalledRuntime(custom, f.dataHome), b, "the old installation still starts offline");
});

/** The user's and the system's online roots, the same plan key B complete in both, the current runtime in `currentIn`. */
async function twoRoots(t, currentIn) {
  const f = await fixture(t);
  const system = join(f.root, "system", "runtimes", "online");
  await mkdir(system, { recursive: true });
  const build = await f.addBuild("official", "0.10.3", { plan: "latest" });
  const key = await planKey(build.resources);
  const current = join(currentIn === "system" ? system : f.online, key);
  await readyAt(current, key);
  const shared = hex(64);
  const userCopy = join(f.online, shared), systemCopy = join(system, shared);
  await readyAt(userCopy, shared);
  await readyAt(systemCopy, shared);
  const options = { dataHome: f.dataHome, store: f.store, currentResources: build.resources, currentBaseResources: current,
    currentVersion: "0.10.5", pruneOnlineRuntimes: true, runtimeInUse: async () => false, onlineRoots: [system] };
  // ready.json versions must match the current program for the health gate.
  await writeFile(join(current, "ready.json"), JSON.stringify({ key, version: "0.10.5" }));
  return { f, options, userCopy, systemCopy, current };
}

for (const currentIn of ["user", "system"]) {
  test(`the same runtime in the user's and the system's root: confirming one copy deletes exactly that copy (current in ${currentIn} root)`, async t => {
    const { f, options, userCopy, systemCopy } = await twoRoots(t, currentIn);
    const target = currentIn === "user" ? userCopy : systemCopy;
    const other = target === userCopy ? systemCopy : userCopy;
    const before = await f.inventory(options);
    const copies = before.entries.filter(e => e.kind === "online-runtime" && basename(e.path) === basename(target));
    assert.equal(copies.length, 2);
    assert.notEqual(copies[0].id, copies[1].id, "each copy is its own entry");
    const listed = copies.find(e => e.path === target);
    assert.equal(listed.confirmable, true);
    assert.equal(copies.find(e => e.path === other).confirmable, undefined, "only the current root's copy is offered");
    const result = await reclaimStorage(options, { confirmed: [{ id: listed.id, instance: listed.instance }] });
    assert.deepEqual(result.removed, [listed.id]);
    assert.deepEqual(result.failed, []);
    assert.equal(await exists(target), false);
    assert.equal(await exists(join(other, "ready.json")), true);
    // What the page receives is what a fresh scan finds.
    const rescan = await f.inventory(options);
    const ids = inventory => inventory.entries.map(e => e.id).sort();
    assert.deepEqual(ids(result.inventory), ids(rescan));
    assert.equal(result.inventory.totalBytes, rescan.totalBytes);
    assert.ok(result.inventory.entries.some(e => e.path === other));
  });
}

/** Only the system root first (the user's root may appear later); the current runtime and B both in the system root. */
async function systemRootOnly(t, { userRootToo = false } = {}) {
  const f = await fixture(t);
  await rm(f.online, { recursive: true });
  if (userRootToo) await mkdir(f.online);
  const system = join(f.root, "system", "runtimes", "online");
  await mkdir(system, { recursive: true });
  const build = await f.addBuild("official", "0.10.5", { plan: "latest" });
  const key = await planKey(build.resources);
  const current = join(system, key);
  await readyAt(current, key);
  await writeFile(join(current, "ready.json"), JSON.stringify({ key, version: "0.10.5" }));
  const b = join(system, hex(64));
  await readyAt(b, basename(b));
  const options = { dataHome: f.dataHome, store: f.store, currentResources: build.resources, currentBaseResources: current,
    currentVersion: "0.10.5", pruneOnlineRuntimes: true, runtimeInUse: async () => false, onlineRoots: [system] };
  return { f, options, b, system };
}

/** Confirm B as the page sends it, with the first deletion failing on a held file. */
async function confirmAndFailOnce(f, options, b) {
  const listed = (await f.inventory(options)).entries.find(e => e.path === b);
  assert.equal(listed.confirmable, true);
  const fs = { ...nativeFs, rm: async (path, flags) => {
    if (path === b) throw Object.assign(new Error("held"), { code: "EBUSY" });
    return nativeFs.rm(path, flags);
  } };
  const failed = await reclaimStorage({ ...options, fs }, { confirmed: [{ id: listed.id, instance: listed.instance }] });
  assert.equal(failed.failed.length, 1);
  assert.equal((await f.store.read()).storageConfirmed.length, 1);
  return listed;
}

test("a confirmed copy is retried after a failed deletion even when the user's root appears meanwhile", async t => {
  const { f, options, b } = await systemRootOnly(t);
  const listed = await confirmAndFailOnce(f, options, b);
  await mkdir(f.online);
  const again = (await f.inventory(options)).entries.find(e => e.path === b);
  assert.equal(again.id, listed.id, "the id of a copy does not depend on which other roots exist");
  const retry = await reclaimStorage(options);
  assert.deepEqual(retry.removed, [listed.id]);
  assert.equal(await exists(b), false);
  assert.deepEqual((await f.store.read()).storageConfirmed, []);
  assert.equal(retry.inventory.entries.some(e => e.path === b), false);
});

test("a confirmed copy is retried after a failed deletion even when the user's root disappears meanwhile", async t => {
  const { f, options, b } = await systemRootOnly(t, { userRootToo: true });
  const listed = await confirmAndFailOnce(f, options, b);
  await rm(f.online, { recursive: true });
  const retry = await reclaimStorage(options);
  assert.deepEqual(retry.removed, [listed.id]);
  assert.equal(await exists(b), false);
  assert.deepEqual((await f.store.read()).storageConfirmed, []);
});

test("a copy rebuilt under the same name while the user's root appears does not inherit the confirmation", async t => {
  const { f, options, b } = await systemRootOnly(t);
  await confirmAndFailOnce(f, options, b);
  await mkdir(f.online);
  await nativeFs.rm(b, { recursive: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  await readyAt(b, basename(b));
  const removedPaths = [];
  const fs = { ...nativeFs, rm: async (path, flags) => { removedPaths.push(path); return nativeFs.rm(path, flags); } };
  const result = await reclaimStorage({ ...options, fs });
  await reclaimStorage({ ...options, fs, store: new ProgramStore(f.store.root, f.dataHome) });
  assert.deepEqual(removedPaths, []);
  const entry = result.inventory.entries.find(e => e.path === b);
  assert.deepEqual([entry.ownership, entry.action, entry.confirmable], ["unknown", "keep", true]);
  assert.deepEqual((await f.store.read()).storageConfirmed, []);
});

test("a copy in another root than the current runtime says where it can be reclaimed", async t => {
  const { f, options, b, system } = await systemRootOnly(t, { userRootToo: true });
  const userCopy = join(f.online, basename(b));
  await readyAt(userCopy, basename(b));
  const entry = (await f.inventory(options)).entries.find(e => e.path === userCopy);
  assert.deepEqual([entry.ownership, entry.action, entry.confirmable], ["unknown", "keep", undefined]);
  assert.equal(entry.elsewhere, true);
  assert.notEqual(entry.id, (await f.inventory(options)).entries.find(e => e.path === b).id);
  assert.ok(system);
});

test("a copy in another root keeps its evidence as basis and also says where to reclaim it", async t => {
  const { f, options, b } = await systemRootOnly(t, { userRootToo: true });
  const userCopy = join(f.online, basename(b));
  await readyAt(userCopy, basename(b));
  await writeFile(join(f.online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [join(f.root, "Gone", "resources")]: { key: basename(b), version: "0.10.4", updatedAt: "2026-01-01T00:00:00Z" } } }));
  const entries = (await f.inventory(options)).entries;
  const other = entries.find(e => e.path === userCopy);
  assert.deepEqual([other.ownership, other.elsewhere, other.confirmable], ["unknown", true, undefined]);
  assert.match(other.reason, /已登记的使用者已退役/);
  const same = entries.find(e => e.path === b);
  assert.deepEqual([same.elsewhere, same.confirmable], [undefined, true]);
});

/** Download caches in the user's and the system's root with the given sizes. */
async function cachesInBothRoots(f, system, userBytes, systemBytes) {
  const user = join(f.online, "downloads"), sys = join(system, "downloads");
  await mkdir(user, { recursive: true });
  await mkdir(sys, { recursive: true });
  await writeFile(join(user, "blob"), "u".repeat(userBytes));
  await writeFile(join(sys, "blob"), "s".repeat(systemBytes));
  return { user, sys };
}

test("confirming one runtime leaves download caches in both roots alone while their total is under the limit", async t => {
  const { f, options, b, system } = await systemRootOnly(t, { userRootToo: true });
  const { user, sys } = await cachesInBothRoots(f, system, 3000, 10);
  const limited = { ...options, cacheLimit: 5000 };
  const inventory = await f.inventory(limited);
  const caches = inventory.entries.filter(e => e.kind === "package-cache");
  assert.equal(caches.length, 2);
  assert.notEqual(caches[0].id, caches[1].id, "each root's cache is its own entry");
  assert.ok(caches.every(e => e.policy === "manual"), "3010 bytes is under the 5000-byte limit");
  const listed = inventory.entries.find(e => e.path === b);
  const result = await reclaimStorage(limited, { confirmed: [{ id: listed.id, instance: listed.instance }] });
  assert.deepEqual(result.removed, [listed.id]);
  assert.equal(await exists(join(user, "blob")), true);
  assert.equal(await exists(join(sys, "blob")), true);
  const rescan = await f.inventory(limited);
  assert.deepEqual(result.inventory.entries.map(e => e.id).sort(), rescan.entries.map(e => e.id).sort());
  assert.equal(result.inventory.totalBytes, rescan.totalBytes);
});

test("caches really over the limit: one root's failed deletion stays listed, counted and journaled", async t => {
  const { f, options, b, system } = await systemRootOnly(t, { userRootToo: true });
  const { user, sys } = await cachesInBothRoots(f, system, 3000, 3000);
  const limited = { ...options, cacheLimit: 5000 };
  const listed = (await f.inventory(limited)).entries.find(e => e.path === b);
  const fs = { ...nativeFs, rm: async (path, flags) => {
    if (path === sys) throw Object.assign(new Error("held"), { code: "EBUSY" });
    return nativeFs.rm(path, flags);
  } };
  const result = await reclaimStorage({ ...limited, fs }, { confirmed: [{ id: listed.id, instance: listed.instance }] });
  const sysId = result.inventory.entries.find(e => e.path === sys)?.id;
  assert.ok(sysId, "the cache that could not be deleted is still listed");
  assert.deepEqual(result.failed.map(item => item.id), [sysId]);
  assert.equal(result.removed.includes(sysId), false);
  assert.equal(await exists(user), false);
  assert.equal(await exists(join(sys, "blob")), true);
  assert.deepEqual((await f.store.read()).storageCleanupPending, [sysId]);
  const rescan = await f.inventory(limited);
  assert.deepEqual(result.inventory.entries.map(e => e.id).sort(), rescan.entries.map(e => e.id).sort());
  assert.equal(result.inventory.totalBytes, rescan.totalBytes);
});

/** Reproduce the Mac that installed a newer PKG over its first launcher, then updated
 * in-app. All system filesystem operations (including any attempted deletion) stay in tmp. */
async function legacyMac(t) {
  const f = await fixture(t);
  const system = join(f.root, "system", "runtimes", "online");
  const pathOf = path => path === dirname(MAC_SYSTEM_ROOT) ? dirname(system) : path === MAC_SYSTEM_ROOT || path.startsWith(MAC_SYSTEM_ROOT + "/")
    ? system + path.slice(MAC_SYSTEM_ROOT.length) : path;
  const fs = { ...nativeFs };
  for (const method of ["lstat", "readFile", "readdir", "realpath", "stat", "rm", "writeFile", "unlink"]) {
    fs[method] = async (path, ...args) => {
      const file = pathOf(path);
      const result = await nativeFs[method](file, ...args);
      if (file !== path) {
        if (method === "realpath") return path;
        if (method === "lstat") result.uid = 0;
      }
      return result;
    };
  }
  const opts = await healthyOnlineRuntime(f);
  const launcher = join(f.root, "Applications", target.bundle);
  const location = join(launcher, target.resources);
  const executable = join(launcher, target.executable);
  const { builds } = await f.store.read();
  const version = "0.10.2";
  const release = { app: "Cleo", build_kind: "official", platform: target.id, version, evolution_protocol: 3 };
  await mkdir(location, { recursive: true });
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, "launcher");
  await writeFile(join(location, "release.json"), JSON.stringify(release));
  await writeFile(join(location, "runtime-plan.json"), JSON.stringify({ schema: 1, version, platform: target.id }));
  const key = await planKey(location);
  const baseline = hex(64);
  await f.store.update({ active: builds[0].id, baseline: builds[0].id, installedReleases: { [executable]: "0.9.0" },
    retiredBaselineRuntime: { key: baseline, launchers: [executable] } });
  await readyAt(join(system, key), key, { version });
  await readyAt(join(system, baseline), baseline, { version: "0.9.0" });
  await readyAt(join(f.online, key), key, { version, managedUpdateRoot: f.store.root });
  await mkdir(join(system, "pending"));
  await writeFile(join(system, "pending", "pkg.json"), JSON.stringify({
    schema: 1, location, key, version, createdAt: "2020-01-01T00:00:00Z",
  }));
  await mkdir(join(system, "pip-cache"));
  await writeFile(join(system, "pip-cache", "wheel"), "cache");
  const options = { ...opts, fs, onlineRoots: [MAC_SYSTEM_ROOT], installedExecutables: [executable], cacheLimit: 0,
    autoRequestAdmin: true, reclaimMacSystem: async () => { throw new Error("unexpected admin request"); } };
  return { f, options, system, key, baseline, location, release };
}

const macOnly = { skip: process.platform !== "darwin" };

test("one healthy startup reclaims the launcher duplicates, original baseline, caches and installed archive", macOnly, async t => {
  const { f, options, system, key, baseline } = await legacyMac(t);
  const archive = await f.addArchive(options.currentVersion);
  const next = await f.addArchive("0.12.0");
  let calls = 0;
  options.reclaimMacSystem = async (targets, recheck) => {
    calls++;
    assert.deepEqual(targets.map(item => item.name).sort(), [key, baseline, "pip-cache"].sort());
    assert.equal(await recheck(), true);
    for (const item of targets) await rm(join(system, item.name), { recursive: true });
    return targets.map(item => item.name);
  };
  const result = await reclaimStorage(options);
  assert.equal(result.adminError, undefined);
  assert.equal(calls, 1);
  assert.deepEqual(result.inventory.entries.filter(e => e.kind === "online-runtime").map(e => e.path), [options.currentBaseResources]);
  assert.equal(await exists(archive), false);
  assert.equal(await exists(next), true);
  assert.equal(await exists(join(f.online, key)), false);
  assert.equal(await exists(join(f.dataHome, "memory/notes.md")), true);
  await reclaimStorage(options);
  assert.equal(calls, 1);
});

test("cancelled Mac authorization stays quiet across launches and manual retry covers only seen instances", macOnly, async t => {
  const { f, options, system } = await legacyMac(t);
  let prompts = 0;
  options.reclaimMacSystem = async () => { prompts++; return ["cancelled"]; };
  const result = await reclaimStorage(options);
  assert.match(result.adminError, /取消/);
  assert.equal(await exists(join(system, "pip-cache")), true);
  assert.deepEqual((await f.store.read()).storageCleanupPending, []);
  const restart = { ...options, store: new ProgramStore(f.store.root, f.dataHome) };
  await reclaimStorage(restart);
  assert.equal(prompts, 1);
  const copies = result.inventory.entries.filter(entry => entry.requiresAdmin);
  assert.equal(copies.length, 3);
  await reclaimStorage(restart, { manual: true, copies: [] });
  assert.equal(prompts, 1);
  await reclaimStorage(restart, { manual: true, copies });
  assert.equal(prompts, 2);
});

test("new references received during Mac authorization block removal under the lock", macOnly, async t => {
  const { f, options, system, key } = await legacyMac(t);
  let checked;
  options.reclaimMacSystem = async (_, recheck) => {
    await writeFile(join(system, "pending", "another.json"), JSON.stringify({
      schema: 1, location: join(f.root, "independent"), key, createdAt: new Date().toISOString(),
    }));
    checked = await recheck();
    return [];
  };
  await reclaimStorage(options);
  assert.equal(checked, false);
  assert.equal(await exists(join(system, key)), true);
});

test("independent owners, a newer installer and unfinished switches retain the launcher's runtime", macOnly, async t => {
  const { f, options, key, location, release } = await legacyMac(t);
  const candidate = async opts => (await storageInventory(opts)).entries.find(e => e.path === join(f.online, key));
  assert.equal((await candidate({ ...options, pruneOnlineRuntimes: false })).action, "keep");
  await writeFile(join(location, "release.json"), JSON.stringify({ ...release, version: "0.11.0" }));
  assert.equal((await candidate(options)).action, "keep");
  await writeFile(join(location, "release.json"), JSON.stringify(release));
  const other = await f.addBuild("local", "0.10.2");
  await copyFile(join(location, "runtime-plan.json"), join(other.resources, "runtime-plan.json"));
  assert.equal((await candidate(options)).action, "keep");
});

test("administrator cleanup accepts only fixed cache names and retired root-owned runtime instances", () => {
  const name = "a".repeat(64);
  const entry = { kind: "online-runtime", path: MAC_SYSTEM_ROOT + "/" + name, action: "reclaim", ownership: "retired", instance: "42:1234" };
  const stat = { ino: 42, birthtimeMs: 1234, dev: 5, uid: 0, mode: 0o755, isDirectory: () => true };
  const target = systemTarget(entry, stat);
  assert.deepEqual(target, { name, stamp: "5:42:1" });
  for (const patch of [{ action: "keep" }, { ownership: "unknown" }, { ownership: "in-use" }, { instance: "12:1234" },
    { path: "/tmp/" + name }, { path: MAC_SYSTEM_ROOT + "/../" + name }, { path: MAC_SYSTEM_ROOT + "/pending" }]) {
    assert.equal(systemTarget({ ...entry, ...patch }, stat), null);
  }
  for (const patch of [{ uid: 501 }, { mode: 0o777 }, { isDirectory: () => false }]) {
    assert.equal(systemTarget(entry, { ...stat, ...patch }), null);
  }
  for (const patch of [{ name: ".." }, { name: "downloads;echo test" }, { stamp: "1:2:3\nexit" }]) {
    assert.throws(() => cleanupCommand([{ ...target, ...patch }], randomUUID(), "/private/tmp/cleo-reclaim-123456"));
  }
});

test("Mac helper checks the directory, install lock, live files and marker in a disposable tree without elevation", macOnly, async t => {
  const gate = await mkdtemp("/private/tmp/cleo-reclaim-");
  t.after(() => rm(gate, { recursive: true, force: true }));
  const root = join(gate, "online");
  await mkdir(root);
  await writeFile(join(gate, "approved"), "");
  const keys = ["a", "b", "c"].map(letter => letter.repeat(64));
  const targets = [];
  for (const name of [...keys, "downloads", "pip-cache", "npm-cache"]) {
    const path = join(root, name);
    await mkdir(path);
    await writeFile(join(path, "ready.json"), JSON.stringify({ key: name === keys[1] ? keys[0] : name }));
    const info = await nativeFs.lstat(path);
    targets.push({ name, stamp: [info.dev, info.ino, Math.floor(info.birthtimeMs / 1000)].join(":") });
  }
  const handle = await nativeFs.open(join(root, keys[2], "ready.json"), "r");
  t.after(() => handle.close());
  await nativeFs.rename(join(root, "pip-cache"), join(root, "original"));
  await mkdir(join(root, "pip-cache"));
  await rm(join(root, "npm-cache"), { recursive: true });
  await symlink(join(root, "original"), join(root, "npm-cache"));
  const command = cleanupCommand(targets, randomUUID(), gate)
    .replace(MAC_SYSTEM_ROOT, root)
    .replace(/for dir in .*; do/, 'for dir in "$root"; do')
    .replaceAll(" = 0 ]", " = " + process.getuid() + " ]");
  const script = authorizationScript.replace(" with prompt (item 2 of argv) with administrator privileges", "");
  assert.ok(!command.includes("/Library/") && !script.includes("administrator privileges"));
  const run = () => promisify(execFile)("/usr/bin/osascript", ["-e", script, command], { timeout: 10000 });
  await mkdir(join(root, ".install-test"));
  await assert.rejects(run());
  assert.equal(await exists(join(root, ".cleanup.lock")), false);
  await nativeFs.rmdir(join(root, ".install-test"));
  const { stdout } = await run();
  assert.deepEqual(cleanupResults(stdout), [keys[0], "downloads"]);
  assert.deepEqual((await nativeFs.readdir(root)).sort(), [keys[1], keys[2], "pip-cache", "npm-cache", "original"].sort());
});

test("a PKG that publishes the current plan in place frees its previous system receipt", macOnly, async t => {
  const { options, location, key } = await legacyMac(t);
  await copyFile(join(options.currentResources, "runtime-plan.json"), join(location, "runtime-plan.json"));
  const inventory = await storageInventory(options);
  const old = inventory.entries.find(entry => entry.path === join(MAC_SYSTEM_ROOT, key));
  assert.equal(old.requiresAdmin, true);
  assert.equal(old.policy, "automatic");
  assert.equal(old.action, "reclaim");
});

test("Mac admin prompts are deferred while busy and do not repeat on a failed or partial batch", macOnly, async t => {
  const { f, options, system } = await legacyMac(t);
  let prompts = 0;
  options.reclaimMacSystem = async () => {
    prompts++;
    await rm(join(system, "pip-cache"), { recursive: true });
    return ["pip-cache"];
  };
  await reclaimStorage({ ...options, tasksBusy: () => true });
  assert.equal(prompts, 0);
  const result = await reclaimStorage(options);
  assert.match(result.adminError, /部分系统文件/);
  assert.equal(result.removed.length, 1);
  assert.equal(Object.keys((await f.store.read()).storageAdminAttempts).length, 2);
  await reclaimStorage(options);
  assert.equal(prompts, 1);
});
