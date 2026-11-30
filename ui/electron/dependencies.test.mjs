import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DependencyUpdater, managedPython, readDependencyState, selectRuntime } from "./dependencies.mjs";
import { bundledPython } from "./platform.mjs";

test("only complete managed snapshots override the bundled runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "cleo-dependency-selection-"));
  const resources = join(root, "bundled");
  try {
    const name = "a".repeat(32);
    await writeFile(join(root, "state.json"), JSON.stringify({ active: name }));
    assert.equal(selectRuntime(root, resources).python, bundledPython(resources));
    const snapshot = join(root, name);
    await mkdir(dirname(managedPython(snapshot)), { recursive: true });
    await writeFile(managedPython(snapshot), "python");
    await mkdir(join(snapshot, "browser"));
    await writeFile(join(snapshot, "browser", "package.json"), "{}");
    const selected = selectRuntime(root, resources);
    assert.equal(selected.current, name);
    assert.equal(selected.python, managedPython(snapshot));
    assert.equal(selected.browserRoot, join(snapshot, "browser"));
    await writeFile(join(root, "state.json"), JSON.stringify({ active: "../outside" }));
    assert.equal(selectRuntime(root, resources).python, bundledPython(resources));
    await writeFile(join(root, "state.json"), "incomplete json");
    assert.deepEqual(readDependencyState(root), {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent update requests share one operation and cannot restart after shutdown", async () => {
  const updater = new DependencyUpdater({
    app: { getVersion: () => "0.3.0" }, resourcesPath: ".", cleoHome: tmpdir(),
  });
  updater.runtime = {};
  let release;
  let calls = 0;
  updater.checkInternal = () => {
    calls += 1;
    return new Promise((done) => { release = done; });
  };
  const first = updater.check();
  const second = updater.check();
  assert.equal(first, second);
  assert.equal(calls, 1);
  await updater.close();
  release();
  await first;
  await updater.check();
  assert.equal(calls, 1);
});

test("automatic checks run at startup, repeat, and stop on shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const updater = new DependencyUpdater({
    app: { getVersion: () => "0.4.11" }, resourcesPath: ".", cleoHome: tmpdir(),
  });
  let calls = 0;
  updater.check = () => { calls++; return Promise.resolve(); };
  updater.startAutomaticChecks();
  updater.startAutomaticChecks();
  assert.equal(calls, 1);
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.equal(calls, 2);
  await updater.close();
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  updater.startAutomaticChecks();
  assert.equal(calls, 2);
});

test("a runtime checked by an earlier launch is used without waiting for the check (#183)", async () => {
  const root = await mkdtemp(join(tmpdir(), "cleo-dependency-checked-"));
  const resources = join(root, "bundled");
  const saved = process.env.CLEO_PYTHON;
  delete process.env.CLEO_PYTHON;
  try {
    await mkdir(dirname(bundledPython(resources)), { recursive: true });
    await writeFile(bundledPython(resources), "python");
    const codex = join(root, "codex");
    await writeFile(codex, "codex");
    const updater = new DependencyUpdater({
      app: { isPackaged: true, getVersion: () => "1.0.0" }, resourcesPath: resources, cleoHome: join(root, "home"),
    });
    assert.equal(updater.checkedRuntime(), null, "never checked: the launch waits for the check");
    await mkdir(updater.root, { recursive: true });
    const record = join(updater.root, "checked-runtime.json");
    await writeFile(record, JSON.stringify({ current: null, python: bundledPython(resources), codexBin: codex }));
    assert.deepEqual(
      { python: updater.checkedRuntime()?.python, codexBin: updater.checkedRuntime()?.codexBin },
      { python: bundledPython(resources), codexBin: codex },
    );
    await writeFile(record, JSON.stringify({ current: "b".repeat(32), python: bundledPython(resources), codexBin: codex }));
    assert.equal(updater.checkedRuntime(), null, "another runtime is now selected");
    await writeFile(record, JSON.stringify({ current: null, python: bundledPython(resources), codexBin: join(root, "gone") }));
    assert.equal(updater.checkedRuntime(), null, "its Codex binary is gone");
  } finally {
    if (saved === undefined) delete process.env.CLEO_PYTHON; else process.env.CLEO_PYTHON = saved;
    await rm(root, { recursive: true, force: true });
  }
});
