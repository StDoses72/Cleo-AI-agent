import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { awaitCleanup, prepareUserRuntime, CLEANUP_LOCK, findInstalledRuntime, INSTALL_STAGES, installProgress, installRuntime, lockDelta, parseRuntimeRegistry,
  pipProgress, readRuntimePlan, readRuntimeRegistry, reusableRuntimes, RUNTIME_REGISTRY, runtimeLayers,
  watchCancellation } from "../electron/online-runtime.mjs";
import { desktopPlatform } from "../electron/platform.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const electron = join(dirname(fileURLToPath(import.meta.url)), "../electron");
// prepare-online-package.py ships these modules beside the installer entry point.
const PACKAGED = ["online-runtime.mjs", "release-downloads.mjs", "platform.mjs", "run-command.mjs",
  "i18n.mjs", "locales.json", "recovery-locales.json",
  "computer/startup.mjs", "computer/schemes.mjs", "demo-frame.mjs"];

async function readyRuntime(directory, key) {
  const python = join(directory, "python", process.platform === "win32" ? "python.exe" : "bin/python3");
  await mkdir(join(directory, "browser"), { recursive: true });
  await mkdir(dirname(python), { recursive: true });
  await writeFile(python, "fixture");
  await writeFile(join(directory, "browser", process.platform === "win32" ? "node.exe" : "node"), "fixture");
  await writeFile(join(directory, "ready.json"), JSON.stringify({ key }));
}

function recorder() {
  const events = [];
  const progress = (stage, detail = {}) => events.push({ stage, ...detail });
  return { events, progress };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "cleo-online-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resources = join(root, "app");
  await mkdir(join(resources, "runtime"), { recursive: true });
  const files = {};
  for (const name of ["requirements.txt", "package.json", "package-lock.json", "cleo.whl"]) {
    await writeFile(join(resources, "runtime", name), "fixture");
    files[name] = hash("fixture");
  }
  const artifact = { archive: "python.tar.gz", url: "https://example.test/python.tar.gz",
    version: "3.12.13", sha256: hash("archive"), bytes: 7 };
  const plan = { schema: 1, platform: desktopPlatform().id, version: "0.6.1", files,
    wheel: { archive: "cleo.whl" }, python: artifact, node: artifact };
  await writeFile(join(resources, "runtime-plan.json"), JSON.stringify(plan));
  return { root, resources, plan };
}

test("offline packages retain their bundled runtimes without installing anything", async t => {
  const { root } = await fixture(t);
  assert.equal(readRuntimePlan(root), null);
  assert.equal(await installRuntime({ resources: root }), root);
  assert.equal(findInstalledRuntime(root, root), root);
});

test("opening an online package requires a complete already-installed matching runtime", async t => {
  const { root, resources } = await fixture(t);
  const { key } = readRuntimePlan(resources);
  assert.throws(() => findInstalledRuntime(resources, root), /运行环境尚未安装/);
  const runtime = join(root, "runtimes/online", key);
  const python = join(runtime, "python", process.platform === "win32" ? "python.exe" : "bin/python3");
  await mkdir(join(runtime, "browser"), { recursive: true });
  await mkdir(join(python, ".."), { recursive: true });
  await writeFile(python, "fixture");
  await writeFile(join(runtime, "browser", process.platform === "win32" ? "node.exe" : "node"), "fixture");
  assert.throws(() => findInstalledRuntime(resources, root), /运行环境尚未安装/);
  await writeFile(join(runtime, "ready.json"), JSON.stringify({ key }));
  assert.equal(findInstalledRuntime(resources, root), runtime);
  assert.equal(await installRuntime({ resources, root: join(root, "runtimes/online"), managedUpdateRoot: join(root, "control") }), runtime);
  assert.deepEqual(JSON.parse(await readFile(join(runtime, "ready.json"), "utf8")), { key }, "an update does not take ownership of a reused runtime");
});

test("tampered lockfiles stop installation before downloading or changing runtimes", async t => {
  const { root, resources } = await fixture(t);
  await writeFile(join(resources, "runtime/requirements.txt"), "tampered");
  t.mock.method(globalThis, "fetch", () => { throw new Error("Must not download"); });
  await assert.rejects(installRuntime({ resources, root: join(root, "cache") }), /Invalid installation file/);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("a corrupt runtime archive is rejected and its staging files are cleaned", async t => {
  const { root, resources } = await fixture(t);
  t.mock.method(globalThis, "fetch", async () => new Response("corrupt"));
  const cache = join(root, "cache");
  await assert.rejects(installRuntime({ resources, root: cache }), /SHA-256/);
  assert.deepEqual(await readdir(cache), []);
  assert.equal((await readFile(join(resources, "runtime/cleo.whl"), "utf8")), "fixture");
});

test("cancelled installation cannot publish a partially prepared runtime", async t => {
  const { root, resources } = await fixture(t);
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const cache = join(root, "cache");
  await assert.rejects(installRuntime({ resources, root: cache, signal: controller.signal }), /cancelled/);
  assert.deepEqual(await readdir(cache), []);
});

test("a plan for another architecture cannot be installed", async t => {
  const { resources, plan } = await fixture(t);
  plan.platform = "unsupported-arm64";
  await writeFile(join(resources, "runtime-plan.json"), JSON.stringify(plan));
  assert.throws(() => readRuntimePlan(resources), /does not match/);
});

test("installer progress replaces its file atomically and prints one line per stage", async t => {
  const root = await mkdtemp(join(tmpdir(), "cleo-progress-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "progress.json");
  const lines = [];
  const report = installProgress(path, { stdout: true, print: text => lines.push(text) });
  report("python-download", { bytes: 0, totalBytes: 2097152 });
  report("python-download", { bytes: 1048576, totalBytes: 2097152 });
  const { updatedAt, ...written } = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(written, { stage: "python-download", label: "Downloading Python", done: null, total: null,
    bytes: 1048576, totalBytes: 2097152 });
  assert.ok(Number.isSafeInteger(updatedAt));
  // A concurrently polling reader, like the Windows installer, only ever observes complete documents.
  const reader = new Worker(`
    const { readFileSync } = require("node:fs");
    const { workerData, parentPort } = require("node:worker_threads");
    let partial = 0, reads = 0;
    parentPort.on("message", () => parentPort.postMessage({ partial, reads }));
    const poll = () => {
      let text;
      try { text = readFileSync(workerData, "utf8"); } catch { return; }
      try { JSON.parse(text); reads++; } catch { partial++; }
    };
    poll();
    parentPort.postMessage("polling");
    setInterval(poll, 1);`, { eval: true, workerData: path });
  // Write only once the reader polls; otherwise a slow worker start sees none of the replacements.
  await new Promise(resolve => reader.once("message", resolve));
  for (let done = 0; done < 100; done++) report("python-packages", { done, total: 100 });
  const result = await new Promise(resolve => { reader.once("message", resolve); reader.postMessage("result"); });
  await reader.terminate();
  assert.equal(result.partial, 0);
  assert.ok(result.reads > 0);
  report("python-packages", { done: 100, total: 100 });
  assert.equal(JSON.parse(await readFile(path, "utf8")).done, 100);
  report("done");
  assert.deepEqual(lines, ["Cleo installer: Downloading Python (2.0 MB)\n",
    "Cleo installer: Installing Python packages\n", "Cleo installer: Runtime ready\n"]);
  assert.deepEqual(await readdir(root), ["progress.json"]);
});

test("installer progress failures never interrupt installation", async t => {
  const { root, resources } = await fixture(t);
  const report = installProgress(join(root, "missing", "progress.json"), { stdout: true,
    print: () => { throw new Error("closed stdout"); } });
  for (const stage of Object.keys(INSTALL_STAGES)) assert.doesNotThrow(() => report(stage, { done: 1, total: 2 }));
  const { key } = readRuntimePlan(resources);
  await readyRuntime(join(root, "cache", key), key);
  assert.equal(await installRuntime({ resources, root: join(root, "cache"),
    progress: () => { throw new Error("progress unavailable"); } }), join(root, "cache", key));
});

test("a verified prepared runtime is reported and reused", async t => {
  const { root, resources } = await fixture(t);
  const { key } = readRuntimePlan(resources);
  await readyRuntime(join(root, "cache", key), key);
  const { events, progress } = recorder();
  assert.equal(await installRuntime({ resources, root: join(root, "cache"), progress }), join(root, "cache", key));
  assert.deepEqual(events.map(event => event.stage), ["runtime-check", "runtime-ready", "done"]);
  assert.equal(INSTALL_STAGES["runtime-ready"], "Using prepared runtime");
});

test("pip progress counts collected requirements across split output", () => {
  const { events, progress } = recorder();
  const collected = pipProgress([
    "# Generated", "alpha==1.0 \\", "    --hash=sha256:aa", "beta==2.0 ; sys_platform == 'win32' \\",
    "    --hash=sha256:bb", "gamma==3.0 \\", "    --hash=sha256:cc", "delta==4.0", "",
  ].join("\n"), progress);
  for (const chunk of ["Ignoring beta: markers 'sys_platform == \"win32\"' don't match\nColl", "ecting alpha==1.0\n",
    "  Downloading alpha-1.0.whl (1 kB)\r\nCollecting gamma==3.0\nRequirement already satisfied: delta==4.0\n",
    "Installing collected packages: alpha, gamma\nSuccessfully installed alpha gamma\nCollecting ignored\n"])
    collected(chunk);
  assert.deepEqual(events, [
    { stage: "python-packages", done: 0, total: 4 }, { stage: "python-packages", done: 0, total: 3 },
    { stage: "python-packages", done: 1, total: 3 }, { stage: "python-packages", done: 2, total: 3 },
    { stage: "python-packages", done: 3, total: 3 }, { stage: "python-packages" },
  ]);
});

test("a cancel file stops a runtime download and removes its staging", async t => {
  const { root, resources } = await fixture(t);
  t.mock.method(globalThis, "fetch", async (url, { signal }) => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode("arc"));
      signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
    },
  })));
  const cache = join(root, "cache");
  const request = join(root, "cancel");
  const controller = new AbortController();
  t.after(watchCancellation(request, controller, 20));
  const { events, progress } = recorder();
  const installation = installRuntime({ resources, root: cache, signal: controller.signal, progress });
  // Observe rejection before the cancellation watcher can fire during an awaited file write.
  const cancelled = assert.rejects(installation, /cancelled/i);
  while (!events.some(event => event.stage === "python-download" && event.bytes === 3))
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(events.find(event => event.stage === "python-download"),
    { stage: "python-download", bytes: 0, totalBytes: 7 });
  await writeFile(request, "cancel");
  await cancelled;
  assert.equal(controller.signal.reason.message, "Installation cancelled.");
  assert.deepEqual((await readdir(cache)).filter(name => name.startsWith(".install-")), []);
});

test("launching with an installed runtime journals the program location and prunes stale entries", async t => {
  const { root, resources, plan } = await fixture(t);
  const key = readRuntimePlan(resources).key;
  const online = join(root, "runtimes", "online");
  await readyRuntime(join(online, key), key);
  assert.equal(findInstalledRuntime(resources, root), join(online, key));
  const registry = JSON.parse(await readFile(join(online, RUNTIME_REGISTRY), "utf8"));
  assert.deepEqual(Object.keys(registry.installations), [resolve(resources)]);
  assert.equal(registry.installations[resolve(resources)].key, key);
  assert.equal(registry.installations[resolve(resources)].version, plan.version);
  assert.ok(registry.installations[resolve(resources)].updatedAt);
  // Entries for runtimes that no longer exist are dropped; an older entry for this location is refreshed.
  await writeFile(join(online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    "/elsewhere/resources": { key: hash("gone"), version: "0.1.0" }, [resolve(resources)]: { key, version: "0.0.1" } } }));
  findInstalledRuntime(resources, root);
  const refreshed = readRuntimeRegistry(online);
  assert.deepEqual(Object.keys(refreshed.installations), [resolve(resources)]);
  assert.equal(refreshed.installations[resolve(resources)].version, plan.version);
  // An in-place upgrade switches this location to a new key: the key it leaves stays in history
  // (with the time it left) while its runtime directory exists, so cleanup can retire it later.
  const upgraded = { ...plan, version: "0.6.2" };
  await writeFile(join(resources, "runtime-plan.json"), JSON.stringify(upgraded));
  const newKey = readRuntimePlan(resources).key;
  assert.notEqual(newKey, key);
  await readyRuntime(join(online, newKey), newKey);
  assert.equal(findInstalledRuntime(resources, root), join(online, newKey));
  const afterUpgrade = readRuntimeRegistry(online).installations[resolve(resources)];
  assert.equal(afterUpgrade.key, newKey);
  assert.equal(afterUpgrade.version, "0.6.2");
  assert.deepEqual(afterUpgrade.history.map(item => [item.key, item.version]), [[key, plan.version]]);
  assert.ok(afterUpgrade.history[0].leftAt);
  // Launching again does not duplicate the history item; removing the old runtime prunes it.
  findInstalledRuntime(resources, root);
  assert.equal(readRuntimeRegistry(online).installations[resolve(resources)].history.length, 1);
  await rm(join(online, key), { recursive: true });
  findInstalledRuntime(resources, root);
  assert.deepEqual(readRuntimeRegistry(online).installations[resolve(resources)].history, []);
  // Malformed content is an empty registry, never an exception or a trusted entry.
  assert.deepEqual(parseRuntimeRegistry("nonsense"), { schema: 1, installations: {} });
  assert.deepEqual(parseRuntimeRegistry(JSON.stringify({ schema: 1, installations: {
    "/x": { key: newKey, history: [{ key: "bad" }, { key: newKey }, { key, version: 1 }] } } })).installations["/x"].history,
  [{ key, version: null, leftAt: null }]);
  assert.deepEqual(parseRuntimeRegistry(JSON.stringify({ schema: 1, installations: { a: { key: "short" } } })), { schema: 1, installations: {} });
  // A registry location that cannot be written never blocks startup.
  await rm(join(online, RUNTIME_REGISTRY));
  await mkdir(join(online, RUNTIME_REGISTRY));
  assert.equal(findInstalledRuntime(resources, root), join(online, newKey));
});

test("the packaged entry point reports stages and honours the cancel file", async t => {
  const { root, resources } = await fixture(t);
  for (const name of PACKAGED) {
    await mkdir(dirname(join(resources, name)), { recursive: true });
    await copyFile(join(electron, name), join(resources, name));
  }
  const { key } = readRuntimePlan(resources);
  const data = join(root, "data");
  const runtimes = process.platform === "darwin" ? join(data, "Library/Application Support/Cleo/runtimes/online")
    : join(data, "Cleo/runtimes/online");
  const env = { ...process.env, HOME: data, LOCALAPPDATA: data, XDG_DATA_HOME: data,
    CLEO_INSTALL_PROGRESS: join(root, "progress.json"), CLEO_INSTALL_PROGRESS_STDOUT: "1" };
  const entry = join(resources, "online-runtime.mjs");
  await readyRuntime(join(runtimes, key), key);
  const { stdout } = await promisify(execFile)(process.execPath, [entry], { env });
  assert.deepEqual(stdout.trim().split(/\r?\n/), ["Cleo installer: Checking the Cleo runtime",
    "Cleo installer: Using prepared runtime", "Cleo installer: Runtime ready"]);
  assert.equal(JSON.parse(await readFile(join(root, "progress.json"), "utf8")).stage, "done");
  await rm(runtimes, { recursive: true, force: true });
  await writeFile(join(root, "cancel"), "cancel");
  await assert.rejects(promisify(execFile)(process.execPath, [entry], { env: { ...env, CLEO_INSTALL_CANCEL: join(root, "cancel") } }),
    error => error.code === 1 && /Installation cancelled/.test(error.stderr));
  assert.deepEqual((await readdir(runtimes)).filter(name => name.startsWith(".install-")), []);
});

/** Purpose: A completed runtime whose "python" is a script that journals every call (POSIX only). */
async function scriptedRuntime(root, key, { layers = null, requirements = null, version = "0.6.0", fail = "",
  installed = [{ name: "anyio" }, { name: "httpx" }, { name: "pip" }, { name: "cleo_ai_agent" }] } = {}) {
  const directory = join(root, key);
  const calls = join(root, `${key}.calls`);
  await mkdir(join(directory, "python", "bin"), { recursive: true });
  await mkdir(join(directory, "python", "lib"), { recursive: true });
  await writeFile(join(directory, "python", "lib", "site.txt"), "third-party packages");
  await writeFile(join(directory, "python", "bin", "python3"), `#!/bin/sh
echo "$*" >> "${join(root, "calls.log")}"
case "$*" in *${fail || "never-matches"}*) exit 3;; esac
case "$*" in *"list --format=json"*) printf '%s' '${JSON.stringify(installed)}';; esac
exit 0
`, { mode: 0o755 });
  await mkdir(join(directory, "browser", "node_modules", "agent-browser"), { recursive: true });
  await writeFile(join(directory, "browser", "node"), "node", { mode: 0o755 });
  await writeFile(join(directory, "ready.json"), JSON.stringify({ key, version, ...(layers ? { layers, requirements: hash(requirements) } : {}) }));
  if (requirements !== null) await writeFile(join(directory, "requirements.txt"), requirements);
  return { directory, calls };
}

const LOCK = "anyio==4.12.0 \\\n    --hash=sha256:aaa\nhttpx==0.28.1 \\\n    --hash=sha256:bbb\n";

async function layeredFixture(t, lock = LOCK) {
  const { root, resources, plan } = await fixture(t);
  await writeFile(join(resources, "runtime", "requirements.txt"), lock);
  plan.files["requirements.txt"] = hash(lock);
  plan.node = { ...plan.node, sha256: hash("node archive") };
  await writeFile(join(resources, "runtime-plan.json"), JSON.stringify(plan));
  await mkdir(join(resources, "defaults"));
  await writeFile(join(resources, "installer-check.py"), "");
  return { root, resources, plan, online: join(root, "online") };
}

test("an unchanged interpreter, lock and browser tools are copied; only Cleo is installed", { skip: process.platform === "win32" }, async t => {
  const { resources, online } = await layeredFixture(t);
  const plan = readRuntimePlan(resources);
  const source = await scriptedRuntime(online, hash("older plan"), { layers: runtimeLayers(plan), requirements: LOCK });
  const timings = {};
  const { events, progress } = recorder();
  // The fixture's download URLs do not resolve: any download would fail the test.
  const directory = await installRuntime({ resources, root: online, progress, timings });
  assert.equal(directory, join(online, plan.key));
  const calls = (await readFile(join(online, "calls.log"), "utf8")).trim().split("\n");
  assert.equal(calls.length, 4);
  // The copy is checked against the whole lock before Cleo is installed into it.
  assert.match(calls[0], /install .*--require-hashes .*--no-deps --dry-run -r .*requirements\.txt$/);
  assert.match(calls[1], /pip --disable-pip-version-check list --format=json$/);
  assert.match(calls[2], /-m pip --disable-pip-version-check install .*--no-deps --force-reinstall .*cleo\.whl$/);
  assert.match(calls[3], /-I -B .*installer-check\.py$/);
  assert.equal(await readFile(join(directory, "python", "lib", "site.txt"), "utf8"), "third-party packages");
  assert.ok((await readdir(join(directory, "browser", "node_modules"))).includes("agent-browser"));
  const ready = JSON.parse(await readFile(join(directory, "ready.json"), "utf8"));
  assert.deepEqual(ready.layers, runtimeLayers(plan));
  assert.deepEqual(ready.reused, { python: basename(source.directory), node: basename(source.directory) });
  assert.equal(await readFile(join(directory, "requirements.txt"), "utf8"), LOCK);
  assert.ok(events.some(event => event.stage === "runtime-reuse"));
  assert.ok(events.some(event => event.stage === "cleo-package"));
  assert.ok(!events.some(event => /download|browser-components/.test(event.stage)));
  assert.equal(timings.reused.python, basename(source.directory));
  assert.ok(Number.isFinite(timings.totalMs) && Number.isFinite(timings.stages["backend-validation"]));
  // The source runtime is untouched.
  assert.equal(JSON.parse(await readFile(join(source.directory, "ready.json"), "utf8")).key, basename(source.directory));
});

test("a changed lock replaces only the changed packages in a copied interpreter", { skip: process.platform === "win32" }, async t => {
  const newer = "anyio==4.12.0 \\\n    --hash=sha256:aaa\nhttpx==0.29.0 \\\n    --hash=sha256:ccc\nidna==3.11 \\\n    --hash=sha256:ddd\n";
  const { resources, online } = await layeredFixture(t, newer);
  const plan = readRuntimePlan(resources);
  const older = { ...plan, files: { ...plan.files, "requirements.txt": hash(LOCK) } };
  const extra = LOCK + "sniffio==1.3.1 \\\n    --hash=sha256:eee\n";
  await scriptedRuntime(online, hash("older"), { layers: runtimeLayers(older), requirements: LOCK,
    installed: [{ name: "anyio" }, { name: "httpx" }, { name: "idna" }, { name: "pip" }] });
  // Another same-interpreter runtime that would need more work is not chosen.
  await scriptedRuntime(online, hash("oldest"), { layers: runtimeLayers({ ...plan, files: { ...plan.files, "requirements.txt": hash(extra) } }), requirements: extra });
  const timings = {};
  const directory = await installRuntime({ resources, root: online, timings });
  const calls = (await readFile(join(online, "calls.log"), "utf8")).trim().split("\n");
  assert.match(calls[0], /pip --disable-pip-version-check uninstall --break-system-packages -y httpx$/);
  assert.match(calls[1], /install --break-system-packages --require-hashes --only-binary=:all: .*--no-deps -r .*changed-requirements\.txt$/);
  assert.match(calls[2], /pip --disable-pip-version-check check$/);
  assert.match(calls[3], /--no-deps --dry-run -r /);
  assert.match(calls[5], /--no-deps --force-reinstall .*cleo\.whl$/);
  assert.deepEqual([timings.reused.python, timings.reused.replacedPackages, timings.reused.reusedPackages], [hash("older"), 2, 1]);
  assert.deepEqual(lockDelta(LOCK, newer).changed, ["httpx", "idna"]);
});

test("a runtime from before layers is a source only when a program's plan proves what it holds", { skip: process.platform === "win32" }, async t => {
  const { root, resources, online } = await layeredFixture(t);
  const plan = readRuntimePlan(resources);
  // An earlier version's program, registered as launched with its runtime.
  const program = join(root, "older-app");
  await mkdir(join(program, "runtime"), { recursive: true });
  await writeFile(join(program, "runtime", "requirements.txt"), LOCK);
  const olderPlan = JSON.stringify({ ...JSON.parse(await readFile(join(resources, "runtime-plan.json"), "utf8")), version: "0.5.0" });
  await writeFile(join(program, "runtime-plan.json"), olderPlan);
  const legacy = await scriptedRuntime(online, hash(olderPlan));
  const unproven = await scriptedRuntime(online, hash("no program describes this"));
  await writeFile(join(online, RUNTIME_REGISTRY), JSON.stringify({ schema: 1, installations: {
    [program]: { key: hash(olderPlan), version: "0.5.0" }, [join(root, "gone")]: { key: basename(unproven.directory) } } }));
  const found = reusableRuntimes(online, plan.key, runtimeLayers(plan), { requirements: LOCK });
  assert.equal(found.packages.key, hash(olderPlan));
  assert.equal(found.node.key, hash(olderPlan));
  // A lock that no longer matches its plan proves nothing.
  await writeFile(join(program, "runtime", "requirements.txt"), LOCK + "\n");
  assert.deepEqual(reusableRuntimes(online, plan.key, runtimeLayers(plan)), { packages: null, python: null, node: null });
  // Neither does a runtime directory that links elsewhere.
  await writeFile(join(program, "runtime", "requirements.txt"), LOCK);
  const elsewhere = join(root, "elsewhere");
  await rename(legacy.directory, elsewhere);
  await symlink(elsewhere, legacy.directory);
  assert.equal(reusableRuntimes(online, plan.key, runtimeLayers(plan)).packages, null);
});

test("a failed reuse falls back to a full installation and never publishes the copy", { skip: process.platform === "win32" }, async t => {
  const newer = "anyio==4.13.0 \\\n    --hash=sha256:fff\n";
  const { resources, online } = await layeredFixture(t, newer);
  const plan = readRuntimePlan(resources);
  await scriptedRuntime(online, hash("older"), { layers: runtimeLayers({ ...plan, files: { ...plan.files, "requirements.txt": hash(LOCK) } }),
    requirements: LOCK, fail: "uninstall" });
  const lines = [];
  // The full installation then needs a download, which the fixture's URL cannot provide.
  await assert.rejects(installRuntime({ resources, root: online, log: text => lines.push(text) }));
  assert.ok(lines.some(line => line.startsWith("Reusing Python failed")));
  assert.ok(lines.some(line => line.startsWith("Downloading python")));
  assert.equal(existsSync(join(online, plan.key)), false);
  assert.deepEqual((await readdir(online)).filter(name => name.startsWith(".install-")), []);
});

test("a universal lock pinning one name under several markers is compared entry by entry", () => {
  const both = (mac, win) => `pkg==${mac} ; sys_platform == 'darwin' \\\n    --hash=sha256:m${mac}\npkg==${win} ; sys_platform == 'win32' \\\n    --hash=sha256:w${win}\n`;
  // Only the macOS pin moves: the name is replaced, with all of its target entries for pip to choose from.
  let delta = lockDelta(both(1, 1), both(2, 1));
  assert.deepEqual([delta.changed, delta.uninstall, delta.reused], [["pkg"], ["pkg"], 0]);
  assert.match(delta.requirements, /pkg==2 ; sys_platform == 'darwin'/);
  assert.match(delta.requirements, /pkg==1 ; sys_platform == 'win32'/);
  // Only the Windows pin moves: still replaced, so the macOS entry is reinstalled rather than lost.
  delta = lockDelta(both(1, 1), both(1, 2));
  assert.deepEqual(delta.changed, ["pkg"]);
  assert.equal(lockDelta(both(1, 1), both(1, 1)).changed.length, 0);
  // Anything the parser cannot pin down makes the locks incomparable.
  for (const odd of ["-e git+https://example.test/x\n", "loose>=1 \\\n    --hash=sha256:aa\n", "nohash==1\n", "--index-url https://x\n"]) {
    assert.equal(lockDelta(both(1, 1), both(1, 1) + odd), null, odd);
  }
});

test("a copied environment that does not match the lock is replaced by a full installation", { skip: process.platform === "win32" }, async t => {
  const { resources, online } = await layeredFixture(t);
  const plan = readRuntimePlan(resources);
  // Same layers, but the copy holds a package the lock does not.
  await scriptedRuntime(online, hash("drifted"), { layers: runtimeLayers(plan), requirements: LOCK,
    installed: [{ name: "anyio" }, { name: "httpx" }, { name: "pip" }, { name: "leftover" }] });
  const lines = [];
  await assert.rejects(installRuntime({ resources, root: online, log: text => lines.push(text) }));
  assert.ok(lines.some(line => /Reusing Python failed \(packages outside the lock remain: leftover\)/.test(line)));
  assert.ok(lines.some(line => line.startsWith("Downloading python")));
  assert.equal(existsSync(join(online, plan.key)), false);
});

test("incomparable locks are never a reuse source for the interpreter", { skip: process.platform === "win32" }, async t => {
  const odd = LOCK + "-e git+https://example.test/x\n";
  const { resources, online } = await layeredFixture(t, odd);
  const plan = readRuntimePlan(resources);
  await scriptedRuntime(online, hash("older"), { layers: runtimeLayers({ ...plan, files: { ...plan.files, "requirements.txt": hash(LOCK) } }), requirements: LOCK });
  assert.equal(reusableRuntimes(online, plan.key, runtimeLayers(plan), { requirements: odd }).python, null);
});

test("an installation waits while storage cleanup holds the root's lock, and goes on once it is released", { skip: process.platform === "win32" }, async t => {
  const { resources, online } = await layeredFixture(t);
  const plan = readRuntimePlan(resources);
  await scriptedRuntime(online, hash("older plan"), { layers: runtimeLayers(plan), requirements: LOCK });
  await writeFile(join(online, CLEANUP_LOCK), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  const lines = [];
  let done = false;
  const installing = installRuntime({ resources, root: online, log: text => lines.push(text) }).finally(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(done, false);
  assert.ok(lines.includes("Waiting for storage cleanup to finish…\n"));
  // Its scratch directory is visible while it waits, which is what makes cleanup back off.
  assert.ok((await readdir(online)).some(name => name.startsWith(".install-")));
  await rm(join(online, CLEANUP_LOCK));
  assert.equal(await installing, join(online, plan.key));
  // A lock whose holder is gone does not stop an installation.
  await writeFile(join(online, CLEANUP_LOCK), JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
  await awaitCleanup(online);
});

test("a ready target is handed out only after a cleanup holding the lock is done and the target is still there", async t => {
  const { root, resources } = await fixture(t);
  const plan = readRuntimePlan(resources);
  const online = join(root, "online");
  const target = join(online, plan.key);
  await readyRuntime(target, plan.key);
  await writeFile(join(online, CLEANUP_LOCK), JSON.stringify({ pid: process.pid, token: "cleaner", at: new Date().toISOString() }));
  // The cleanup removes exactly this target while the installer waits.
  const lines = [];
  let settled = false;
  const pending = installRuntime({ resources, root: online, log: text => lines.push(text) }).finally(() => { settled = true; });
  pending.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(settled, false, "a ready hit waits for the live cleanup");
  assert.ok((await readdir(online)).some(name => name.startsWith(".install-")), "and shows cleanup it is there");
  await rm(target, { recursive: true });
  await rm(join(online, CLEANUP_LOCK));
  // It must not report the removed directory as ready; it installs again (which the fixture cannot download).
  await assert.rejects(pending);
  assert.ok(lines.includes("The prepared runtime was removed meanwhile; installing it again…\n"));
  assert.equal(existsSync(target), false);

  // With the target intact after the cleanup, the ready target is returned.
  await readyRuntime(target, plan.key);
  await writeFile(join(online, CLEANUP_LOCK), JSON.stringify({ pid: process.pid, token: "cleaner", at: new Date().toISOString() }));
  const again = installRuntime({ resources, root: online });
  await new Promise(resolve => setTimeout(resolve, 300));
  await rm(join(online, CLEANUP_LOCK));
  assert.equal(await again, target);
  assert.deepEqual((await readdir(online)).filter(name => name.startsWith(".install-")), []);
});

test("a ready target is not handed out when the installer cannot mark itself for cleanup to see", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const { root, resources } = await fixture(t);
  const plan = readRuntimePlan(resources);
  const online = join(root, "online");
  await readyRuntime(join(online, plan.key), plan.key);
  // The target stays readable; only creating the .install-* marker fails.
  const { events, progress } = recorder();
  await chmod(online, 0o555);
  try {
    await assert.rejects(installRuntime({ resources, root: online, progress }),
      error => error.retryable === true && error.code === "EACCES" && /无法保护已准备的运行环境（EACCES）/.test(error.message));
  } finally { await chmod(online, 0o755); }
  assert.ok(!events.some(event => event.stage === "runtime-ready" || event.stage === "done"));
  assert.equal(await installRuntime({ resources, root: online }), join(online, plan.key));
});

test("macOS first open provisions only the launching profile and subsequent offline starts skip installation", { skip: process.platform === "win32" }, async t => {
  const { resources, root } = await layeredFixture(t);
  const plan = readRuntimePlan(resources);
  const dataHome = join(root, "profile");
  const online = join(dataHome, "runtimes/online");
  const controlRoot = join(dataHome, "evolution");
  await scriptedRuntime(online, hash("earlier install"), { layers: runtimeLayers(plan), requirements: LOCK });
  const show = t.mock.fn(() => () => {});
  const options = { resources, dataHome, controlRoot, onMissing: show };
  const runtime = await prepareUserRuntime(options);
  assert.equal(runtime, join(online, plan.key));
  assert.equal(JSON.parse(await readFile(join(runtime, "ready.json"))).managedUpdateRoot, controlRoot);
  assert.equal(await prepareUserRuntime(options), runtime);
  assert.equal(show.mock.callCount(), 1);
  assert.equal(findInstalledRuntime(resources, dataHome), runtime);
  assert.deepEqual(await readdir(join(online, "pending")), []);
  assert.ok(!(await readdir(online)).some(name => name.startsWith(".install-") || ["pip-cache", "npm-cache", "downloads"].includes(name)));
});
