// The launch-time registry writer exactly as tag v0.15.1 shipped it (ui/electron/online-runtime.mjs): a retained
// 0.15.1 program still starts with this code and rewrites the shared installations.json.
import { t as tr } from "./i18n.mjs";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { desktopPlatform } from "./platform.mjs";
import { ReleaseDownloads } from "./release-downloads.mjs";
import { run as execute } from "./run-command.mjs";

const digest = data => createHash("sha256").update(data).digest("hex");
const pause = milliseconds => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

/** Stages shared with the native installers, in order; labels appear in their English UI. */
export const INSTALL_STAGES = Object.freeze({
  "program-download": "Downloading Cleo",
  extract: "Extracting Cleo",
  "runtime-check": "Checking the Cleo runtime",
  "runtime-ready": "Using prepared runtime",
  "python-download": "Downloading Python",
  "node-download": "Downloading Node.js",
  "python-packages": "Installing Python packages",
  "browser-components": "Installing browser components",
  "backend-validation": "Validating the backend",
  done: "Runtime ready",
});

/** Purpose: Publish installer stages without affecting installation.
 * Input: Optional JSON file path (replaced atomically) and whether to print one line per stage.
 * Output: A `(stage, { done, total, bytes, totalBytes })` reporter that never throws.
 */
export function installProgress(path, { stdout = false, print = text => process.stdout.write(text) } = {}) {
  let current = null;
  let failures = 0;
  return (stage, { done = null, total = null, bytes = null, totalBytes = null } = {}) => {
    const label = INSTALL_STAGES[stage] ?? stage;
    if (stdout && stage !== current) {
      try { print(`Cleo installer: ${label}${totalBytes ? ` (${(totalBytes / 1048576).toFixed(1)} MB)` : ""}\n`); }
      catch { /* Output is informational. */ }
    }
    current = stage;
    // An unwritable location stops further attempts instead of slowing installation.
    if (!path || failures >= 3) return;
    const temporary = `${path}.${process.pid}.tmp`;
    try { writeFileSync(temporary, JSON.stringify({ stage, label, done, total, bytes, totalBytes, updatedAt: Date.now() })); }
    catch { failures++; return; }
    failures = 0;
    // Windows readers briefly lock the destination; a later update replaces a skipped one.
    for (let attempt = 0; attempt < 5; attempt++) {
      try { renameSync(temporary, path); return; } catch { pause(20); }
    }
    try { rmSync(temporary, { force: true }); } catch { /* Best effort. */ }
  };
}

/** Purpose: Abort when a native installer creates its cancel file. Input: path, AbortController. Output: stop function. */
export function watchCancellation(path, controller, interval = 250) {
  if (!path) return () => {};
  const check = () => { if (existsSync(path)) controller.abort(new Error("Installation cancelled.")); };
  check();
  const timer = setInterval(check, interval);
  return () => clearInterval(timer);
}

/** Purpose: Count requirements pip has collected. Input: locked requirements text, reporter. Output: an output callback. */
export function pipProgress(requirements, report) {
  let total = requirements.split(/\r?\n/).filter(line => /^[A-Za-z0-9]/.test(line)).length;
  let done = 0;
  let pending = "";
  let installing = false;
  report("python-packages", { done, total });
  return text => {
    const lines = (pending + text).split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      if (installing) return;
      // Requirements whose environment markers do not match are announced before collection starts.
      if (line.startsWith("Ignoring ")) total = Math.max(done, total - 1);
      else if (/^(Collecting|Requirement already satisfied:) /.test(line)) done = Math.min(done + 1, total);
      else if (line.startsWith("Installing collected packages")) installing = true;
      else continue;
      report("python-packages", installing ? {} : { done, total });
    }
  };
}

export function readRuntimePlan(resources) {
  const path = join(resources, "runtime-plan.json");
  if (!existsSync(path)) return null;
  const data = readFileSync(path);
  const plan = JSON.parse(data);
  if (plan.schema !== 1 || plan.platform !== desktopPlatform().id
      || !/^[\w.-]+\.whl$/.test(plan.wheel?.archive || ""))
    throw new Error("The online runtime plan does not match this platform.");
  for (const name of ["requirements.txt", "package.json", "package-lock.json", plan.wheel.archive]) {
    if (!/^[a-f0-9]{64}$/.test(plan.files?.[name] || "")) throw new Error(`Missing installation checksum: ${name}`);
  }
  for (const artifact of [plan.python, plan.node]) {
    if (new URL(artifact.url).protocol !== "https:") throw new Error("Runtime downloads require HTTPS.");
  }
  return { ...plan, key: digest(data) };
}

export function defaultRuntimeRoot(system = false) {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA, "Cleo", "runtimes", "online");
  if (system) return process.platform === "darwin"
    ? "/Library/Application Support/Cleo/runtimes/online" : "/var/lib/cleo/runtimes/online";
  return join(process.platform === "darwin" ? join(homedir(), "Library/Application Support")
    : process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "Cleo", "runtimes", "online");
}

function ready(directory, key) {
  try {
    return JSON.parse(readFileSync(join(directory, "ready.json"))).key === key
      && existsSync(join(directory, "python", process.platform === "win32" ? "python.exe" : "bin/python3"))
      && existsSync(join(directory, "browser", process.platform === "win32" ? "node.exe" : "node"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return false;
    throw error;
  }
}

/** The per-root journal of which program locations launched with which runtime (storage evidence, #141). */
export const RUNTIME_REGISTRY = "installations.json";

/** Purpose: Normalize a registry file's content; anything malformed counts as an empty registry.
 * Input: file text or null. Output: `{ schema: 1, installations: { [resourcesPath]: { key, version, updatedAt } } }`.
 */
export function parseRuntimeRegistry(text) {
  const empty = { schema: 1, installations: {} };
  if (typeof text !== "string" || !text.trim()) return empty;
  let data;
  try { data = JSON.parse(text); } catch { return empty; }
  if (!data || typeof data !== "object" || data.schema !== 1 || !data.installations || typeof data.installations !== "object") return empty;
  const installations = {};
  for (const [path, entry] of Object.entries(data.installations)) {
    if (!path || !entry || typeof entry !== "object" || !/^[a-f0-9]{64}$/.test(entry.key || "")) continue;
    // Runtimes this location used before switching: the evidence that it left them (#141).
    const history = (Array.isArray(entry.history) ? entry.history : [])
      .filter(item => item && typeof item === "object" && /^[a-f0-9]{64}$/.test(item.key || "") && item.key !== entry.key)
      .map(item => ({ key: item.key, version: typeof item.version === "string" ? item.version : null,
        leftAt: typeof item.leftAt === "string" ? item.leftAt : null }));
    installations[path] = { key: entry.key, version: typeof entry.version === "string" ? entry.version : null,
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : null, history };
  }
  return { schema: 1, installations };
}

export function readRuntimeRegistry(root) {
  try { return parseRuntimeRegistry(readFileSync(join(root, RUNTIME_REGISTRY), "utf8")); }
  catch { return parseRuntimeRegistry(null); }
}

/** Purpose: Journal that the program at `resources` launched with runtime `plan.key` under `root`.
 * Input: runtime root, the program's resources path and its runtime plan. Output: true when written.
 * When the location switches runtimes (an in-place upgrade), the key it leaves is kept in the
 * entry's `history` with the time it left, so the storage inventory can later prove that this
 * installation no longer needs the old runtime. Entries and history items whose runtime
 * directory is gone are dropped on the way. Never throws: a read-only root only loses the
 * evidence, it must not stop Cleo from starting.
 */
export function recordRuntimeOwner(root, resources, plan) {
  try {
    const registry = readRuntimeRegistry(root);
    const present = key => existsSync(join(root, key));
    const installations = {};
    for (const [path, entry] of Object.entries(registry.installations)) {
      const history = entry.history.filter(item => present(item.key));
      if (present(entry.key)) installations[path] = { ...entry, history };
      else if (history.length) installations[path] = { ...entry, history };
    }
    const location = resolve(resources);
    const previous = installations[location];
    const now = new Date().toISOString();
    const history = (previous?.history || []).filter(item => item.key !== plan.key);
    if (previous && previous.key !== plan.key && present(previous.key)
        && !history.some(item => item.key === previous.key)) {
      history.unshift({ key: previous.key, version: previous.version ?? null, leftAt: now });
    }
    installations[location] = { key: plan.key, version: plan.version ?? null, updatedAt: now, history };
    const path = join(root, RUNTIME_REGISTRY);
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ schema: 1, installations }, null, 2) + "\n");
    try { renameSync(temporary, path); }
    catch (error) { try { rmSync(temporary, { force: true }); } catch { /* best effort */ } throw error; }
    return true;
  } catch { return false; }
}

export function findInstalledRuntime(resources, dataHome) {
  const plan = readRuntimePlan(resources);
  if (!plan) return resources;
  const roots = [...new Set([join(dataHome, "runtimes/online"), defaultRuntimeRoot(), defaultRuntimeRoot(true)])];
  for (const root of roots) {
    const directory = join(root, plan.key);
    if (ready(directory, plan.key)) {
      // The launch itself is the evidence that this location still uses this runtime.
      recordRuntimeOwner(root, resources, plan);
      return directory;
    }
  }
  throw new Error(tr("online_runtime.cleo_s_runtime_is_not_installed_run_the_installer_for_your_operating_system_again_fin"));
}

/** Install immutable runtimes outside the application bundle, then atomically mark them ready. */
export async function installRuntime({ resources, root = defaultRuntimeRoot(), signal, log = () => {}, progress = () => {} }) {
  const plan = readRuntimePlan(resources);
  if (!plan) return resources;
  const report = (stage, detail) => { try { progress(stage, detail); } catch { /* Progress is informational. */ } };
  report("runtime-check");
  root = resolve(root);
  const destination = join(root, plan.key);
  if (ready(destination, plan.key)) {
    report("runtime-ready");
    report("done");
    return destination;
  }
  for (const [name, hash] of Object.entries(plan.files)) {
    if (!/^[\w.-]+$/.test(name) || digest(await readFile(join(resources, "runtime", name))) !== hash)
      throw new Error(`Invalid installation file: ${name}`);
  }
  await mkdir(root, { recursive: true });
  const scratch = await mkdtemp(join(root, ".install-"));
  const candidate = join(scratch, "runtime");
  const downloads = new ReleaseDownloads({ root: join(root, "downloads") });
  const cancel = () => { void downloads.close(); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    await mkdir(candidate);
    const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32/tar.exe") : "/usr/bin/tar";
    const env = { ...process.env, HOME: scratch, USERPROFILE: scratch, APPDATA: scratch,
      LOCALAPPDATA: scratch, XDG_CONFIG_HOME: scratch,
      PIP_CONFIG_FILE: process.platform === "win32" ? "NUL" : "/dev/null",
      PIP_CACHE_DIR: join(root, "pip-cache"), npm_config_cache: join(root, "npm-cache"),
      PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" };
    delete env.PYTHONHOME; delete env.PYTHONPATH; delete env.ELECTRON_RUN_AS_NODE;
    const run = (command, args, cwd = scratch, output = log) => execute(command, args,
      { cwd, env, signal, log: output, timeout: 900000, outputMode: "tail" });
    for (const name of ["python", "node"]) {
      log(`Downloading ${name} ${plan[name].version}…\n`);
      const artifact = { ...plan[name], platform: plan.platform };
      const archive = await downloads.get(artifact, { url: artifact.url,
        onProgress: (bytes, totalBytes) => report(`${name}-download`, { bytes, totalBytes }) });
      const extracted = join(scratch, name);
      await mkdir(extracted);
      await run(tar, ["-xf", archive, "-C", extracted]);
      if (name === "python") await rename(join(extracted, "python"), join(candidate, "python"));
      else {
        const [folder] = await readdir(extracted);
        const distribution = join(extracted, folder);
        await mkdir(join(candidate, "browser"));
        await cp(join(distribution, process.platform === "win32" ? "node.exe" : "bin/node"),
          join(candidate, "browser", process.platform === "win32" ? "node.exe" : "node"));
        await rename(distribution, join(scratch, "node-tools"));
      }
    }
    const python = join(candidate, "python", process.platform === "win32" ? "python.exe" : "bin/python3");
    const browser = join(candidate, "browser");
    const node = join(browser, process.platform === "win32" ? "node.exe" : "node");
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    env.PATH = [dirname(python), browser, process.env.PATH].join(process.platform === "win32" ? ";" : ":");
    log("Installing locked Python dependencies…\n");
    report("python-packages");
    await run(python, ["-I", "-m", "ensurepip"]);
    const requirements = join(resources, "runtime/requirements.txt");
    const collected = pipProgress(await readFile(requirements, "utf8"), report);
    await run(python, ["-I", "-m", "pip", "install", "--break-system-packages", "--disable-pip-version-check", "--require-hashes",
      "--only-binary=:all:", "--index-url", "https://pypi.org/simple", "-r", requirements], scratch,
    text => { log(text); collected(text); });
    report("python-packages");
    await run(python, ["-I", "-m", "pip", "install", "--break-system-packages", "--disable-pip-version-check", "--no-deps",
      join(resources, "runtime", plan.wheel.archive)]);
    for (const name of ["package.json", "package-lock.json"])
      await cp(join(resources, "runtime", name), join(browser, name));
    const npm = join(scratch, "node-tools", process.platform === "win32" ? "node_modules/npm/bin/npm-cli.js" : "lib/node_modules/npm/bin/npm-cli.js");
    log("Installing locked Node dependencies…\n");
    report("browser-components");
    await run(node, [npm, "ci", "--no-audit", "--no-fund", "--omit=dev"], browser);
    await cp(join(resources, "defaults"), join(candidate, "defaults"), { recursive: true });
    await cp(join(resources, "installer-check.py"), join(candidate, "installer-check.py"));
    log("Verifying the installed backend…\n");
    report("backend-validation");
    await run(python, ["-I", "-B", join(candidate, "installer-check.py")]);
    await writeFile(join(candidate, "ready.json"), JSON.stringify({ key: plan.key, version: plan.version }));
    signal?.throwIfAborted();
    for (let attempt = 0; ; attempt++) {
      try { await rename(candidate, destination); break; }
      catch (error) {
        if (["EEXIST", "ENOTEMPTY", "EPERM"].includes(error.code) && ready(destination, plan.key)) break;
        // Windows may briefly retain handles after runtime probes and antivirus scans.
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 40) throw error;
        await delay(250, undefined, { signal });
      }
    }
    log("Cleo runtime installation complete.\n");
    report("done");
    return destination;
  } finally {
    signal?.removeEventListener("abort", cancel);
    await downloads.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Installation cancelled."));
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  // Hidden Windows processes receive no signals, so the installer requests cancellation with a file.
  const unwatch = watchCancellation(process.env.CLEO_INSTALL_CANCEL, controller);
  installRuntime({ resources: dirname(fileURLToPath(import.meta.url)),
    root: defaultRuntimeRoot(process.argv.includes("--system")), signal: controller.signal,
    log: text => process.stdout.write(text),
    progress: installProgress(process.env.CLEO_INSTALL_PROGRESS,
      { stdout: process.env.CLEO_INSTALL_PROGRESS_STDOUT === "1" }) }).catch(error => {
    console.error(`Cleo installation failed: ${error.message}`); process.exitCode = 1;
  }).finally(unwatch);
}
