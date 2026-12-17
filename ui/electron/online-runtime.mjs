import { t as tr } from "./i18n.mjs";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
  "runtime-reuse": "Reusing unchanged runtime parts",
  "python-download": "Downloading Python",
  "node-download": "Downloading Node.js",
  "python-packages": "Installing Python packages",
  "cleo-package": "Installing Cleo",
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

/** Purpose: Name what each part of a runtime is built from, so an unchanged part can be reused (#190).
 * Input: a validated plan. Output: `{ python, packages, node }` digests. `python` is the interpreter
 * distribution; `packages` adds the locked third-party set on top of it; `node` is the Node binary with
 * the locked browser tools. The Cleo wheel is not a layer: every version installs its own.
 * The runtime directory keeps the whole-plan key; layers only decide what a new runtime may copy.
 */
export function runtimeLayers(plan) {
  const id = (...parts) => digest(JSON.stringify([plan.platform, ...parts]));
  return {
    python: id("python", plan.python.sha256),
    packages: id("packages", plan.python.sha256, plan.files["requirements.txt"]),
    node: id("node", plan.node.sha256, plan.files["package.json"], plan.files["package-lock.json"]),
  };
}

const normalizedName = name => name.toLowerCase().replace(/[-_.]+/g, "-");

/** Input: a hashed lock as `uv pip compile --generate-hashes --universal` writes it.
 * Output: Map of normalized name to the entry texts for that name, sorted, or null when any line is not a
 * pinned, hashed requirement this parser understands. A universal lock can pin one name several times
 * under different environment markers, so a name maps to all of its entries, never to the last one.
 */
export function lockEntries(text) {
  const entries = [];
  let current = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/\\\s*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    if (/^[A-Za-z0-9]/.test(line)) {
      const [spec, ...inline] = line.split(/\s+--hash=/);
      const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*==\s*[^\s;@,]+\s*(;.*)?$/.exec(spec.trim());
      if (!match) return null;
      current = { name: normalizedName(match[1]), spec: spec.trim().replace(/\s+/g, " "), hashes: inline };
      entries.push(current);
    } else if (current && line.startsWith("--hash=")) current.hashes.push(...line.split(/\s+/).map(part => part.replace(/^--hash=/, "")));
    else return null;
  }
  const names = new Map();
  for (const entry of entries) {
    if (!entry.hashes.length) return null;
    entry.hashes.sort();
    const text = [entry.spec, ...entry.hashes.map(hash => `    --hash=${hash}`)].join(" \\\n");
    names.set(entry.name, [...(names.get(entry.name) || []), text].sort());
  }
  return names;
}

/** Purpose: What changes when a copied environment built from `source` must match `target` exactly.
 * Input: both lock texts. Output: names to uninstall first and the requirements text to install, or null
 * when either lock cannot be compared reliably (the caller then installs the full lock from scratch).
 * A name is reused only when all of its entries (pins, environment markers and allowed hashes) are
 * identical. For a changed name, every target entry is installed and pip picks the one whose marker
 * matches this interpreter, exactly as a fresh installation would.
 */
export function lockDelta(source, target) {
  const before = lockEntries(source), after = lockEntries(target);
  if (!before || !after) return null;
  const same = name => before.has(name) && before.get(name).join("\n") === after.get(name).join("\n");
  const changed = [...after.keys()].filter(name => !same(name));
  const removed = [...before.keys()].filter(name => !after.has(name));
  return { changed, removed, reused: after.size - changed.length,
    uninstall: [...removed, ...changed.filter(name => before.has(name))],
    requirements: changed.flatMap(name => after.get(name)).join("\n") + (changed.length ? "\n" : "") };
}

/** Purpose: Completed runtimes under `root` whose parts match `layers`, each with the facts that prove it.
 * Input: root, target key and layers, program locations whose plans may describe older runtimes, and the target lock.
 * Output: `{ packages, python, node }`, each `{ directory, key, requirements }` or null.
 * A runtime this program wrote records its layers and lock in ready.json and `requirements.txt`. An older
 * one is described by a program whose runtime-plan.json digests to the runtime's key, and whose lock
 * matches that plan; the launch registry names those programs. Anything unproven is not a source.
 */
export function reusableRuntimes(root, key, layers, { programs = [], requirements = "" } = {}) {
  const found = { packages: null, python: null, node: null };
  let names;
  try { names = readdirSync(root).filter(name => /^[a-f0-9]{64}$/.test(name) && name !== key).sort(); }
  catch { return found; }
  const locations = [...new Set([...programs, ...Object.entries(readRuntimeRegistry(root).installations)
    .filter(([, entry]) => names.includes(entry.key)).map(([path]) => path)].map(path => resolve(path)))];
  const described = new Map();
  for (const resources of locations) {
    try {
      const data = readFileSync(join(resources, "runtime-plan.json"));
      const plan = JSON.parse(data);
      const lock = readFileSync(join(resources, "runtime", "requirements.txt"));
      if (digest(lock) !== plan.files?.["requirements.txt"]) continue;
      described.set(digest(data), { layers: runtimeLayers(plan), requirements: lock.toString("utf8") });
    } catch { /* Not a program with an online plan. */ }
  }
  for (const name of names) {
    const directory = join(root, name);
    let facts = described.get(name);
    try {
      if (lstatSync(directory).isSymbolicLink() || !ready(directory, name)) continue;
      const marker = JSON.parse(readFileSync(join(directory, "ready.json"), "utf8"));
      if (marker.layers && typeof marker.layers === "object") {
        const lock = readFileSync(join(directory, "requirements.txt"));
        if (digest(lock) === marker.requirements) facts = { layers: marker.layers, requirements: lock.toString("utf8") };
      }
    } catch { continue; }
    if (!facts) continue;
    const candidate = { directory, key: name, requirements: facts.requirements };
    if (!found.packages && facts.layers.packages === layers.packages) found.packages = candidate;
    // Among same-interpreter environments, prefer the one with the fewest packages to replace.
    const work = lock => lockDelta(lock, requirements)?.changed.length ?? Infinity;
    if (facts.layers.python === layers.python && work(facts.requirements) < Infinity
        && (!found.python || work(facts.requirements) < work(found.python.requirements))) found.python = candidate;
    if (!found.node && facts.layers.node === layers.node) found.node = candidate;
  }
  return found;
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

/** Held by storage cleanup in an online root while it removes one runtime (#141). */
export const CLEANUP_LOCK = ".cleanup.lock";

/** Purpose: Wait while storage cleanup removes a runtime from this root. Call after creating the scratch
 * directory: cleanup takes its lock before it looks for scratch directories, so either it sees this
 * installation and keeps everything, or this installation sees its lock and waits until it is done.
 * Input: root, abort signal, log. Output: resolves once no live, recent cleanup holds the lock.
 */
export async function awaitCleanup(root, { signal, log = () => {}, maxAge = 30 * 60 * 1000, poll = 250 } = {}) {
  let announced = false;
  for (;;) {
    const path = join(root, CLEANUP_LOCK);
    let holder = null, age;
    try {
      age = Date.now() - (await stat(path)).mtimeMs;
      try { holder = JSON.parse(await readFile(path, "utf8")); } catch { /* still being written */ }
    } catch (error) { if (error.code === "ENOENT") return; throw error; }
    let alive = true;
    if (Number.isInteger(holder?.pid)) {
      try { process.kill(holder.pid, 0); } catch (error) { alive = error.code === "EPERM"; }
    }
    // A live holder is waited for however long it takes; a lock never finished being written expires.
    if (!alive || (!holder && age > maxAge)) return;
    if (!announced) { log("Waiting for storage cleanup to finish…\n"); announced = true; }
    await delay(poll, undefined, { signal });
  }
}

/** Per-root directory of installers' pending installations: one file per installation, never shared (#141). */
export const PENDING_INSTALLS = "pending";
/** How long a pending installation protects its runtime before the program must have been published or started. */
export const PENDING_INSTALL_MS = 24 * 60 * 60 * 1000;

/** Purpose: Record that an installer handed runtime `plan.key` to a program it will publish at `location`.
 * Kept apart from the launch registry, so neither a normal start at that location (which records the runtime
 * it actually used) nor a registry writer of an earlier version (which drops fields it does not know) can
 * erase it. One file per installation: concurrent installers never overwrite each other.
 * Input: root, final resources path, plan. Output: the intent file path; throws when it cannot be written.
 */
export function recordPendingInstall(root, location, plan) {
  const directory = trustedPendingDirectory(root, { create: true });
  if (!directory) throw Object.assign(new Error("The pending-install directory is not a real directory in the runtime root."), { code: "ELINK" });
  const path = join(directory, `${randomUUID()}.json`);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ schema: 1, location: resolve(location), key: plan.key,
    version: plan.version ?? null, createdAt: new Date().toISOString() }) + "\n");
  renameSync(temporary, path);
  return path;
}

/** Input: runtime root. Output: its pending-install directory when it is a real directory inside the root (not a link,
 * not relocated), else null; with `create`, makes it first. Records are never read, written or removed elsewhere. */
export function trustedPendingDirectory(root, { create = false } = {}) {
  const directory = join(root, PENDING_INSTALLS);
  try {
    if (create) mkdirSync(directory, { recursive: true });
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return null;
    return realpathSync(directory) === join(realpathSync(root), PENDING_INSTALLS) ? directory : null;
  } catch { return null; }
}

/** Input: a program location and runtime key. Output: "match" when the program published there plans that runtime,
 * "absent" when no program is there, "other" when it plans another runtime, and "unknown" when it cannot be read
 * now (permissions, I/O): only the first three are facts; "unknown" never ends a protection (#141). */
export function publishedState(location, key) {
  try { return digest(readFileSync(join(location, "runtime-plan.json"))) === key ? "match" : "other"; }
  catch (error) { return ["ENOENT", "ENOTDIR"].includes(error.code) ? "absent" : "unknown"; }
}

/** Input: a pending-install file's text. Output: `{ location, key, version, createdAt }` or null when malformed. */
export function parsePendingInstall(text) {
  try {
    const data = JSON.parse(text);
    if (data?.schema !== 1 || typeof data.location !== "string" || !data.location || !/^[a-f0-9]{64}$/.test(data.key || "")
        || !Number.isFinite(Date.parse(data.createdAt))) return null;
    return { location: data.location, key: data.key, version: typeof data.version === "string" ? data.version : null, createdAt: data.createdAt };
  } catch { return null; }
}

/** Purpose: End pending installations a start has fulfilled (same location and runtime), and expired ones whose
 * program was never published. Call only after the start's own registration was written: until then the record
 * is that runtime's only protection. A program published as planned keeps its record however old, until it starts.
 * Never throws: bookkeeping must not stop Cleo from starting. */
export function settlePendingInstalls(root, location, key, now = Date.now()) {
  try {
    const directory = trustedPendingDirectory(root);
    if (!directory) return;
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".json")) continue;
      const path = join(directory, name);
      const intent = parsePendingInstall(readFileSync(path, "utf8"));
      if (!intent) continue;
      const fulfilled = resolve(intent.location) === resolve(location) && intent.key === key;
      // Expired and provably not (or no longer) published as planned; an unreadable plan proves nothing.
      const abandoned = now - Date.parse(intent.createdAt) > PENDING_INSTALL_MS
        && ["absent", "other"].includes(publishedState(intent.location, intent.key));
      if (fulfilled || abandoned) rmSync(path, { force: true });
    }
  } catch { /* nothing pending, or not writable */ }
}

/** The per-root journal of which program locations launched with which runtime (storage evidence, #141). */
export const RUNTIME_REGISTRY = "installations.json";

/** Normalize the launch registry. Strict readers get null for an invalid registry or installation record.
 * Other readers keep valid records so older journals can still be read and updated.
 */
export function parseRuntimeRegistry(text, { strict = false } = {}) {
  const empty = strict ? null : { schema: 1, installations: {} };
  if (typeof text !== "string" || !text.trim()) return empty;
  let data;
  try { data = JSON.parse(text); } catch { return empty; }
  if (data?.schema !== 1 || !data.installations || typeof data.installations !== "object" || Array.isArray(data.installations)) return empty;
  const installations = {};
  for (const [path, entry] of Object.entries(data.installations)) {
    if (!path || !entry || typeof entry !== "object" || !/^[a-f0-9]{64}$/.test(entry.key || "")) {
      if (strict) return null;
      continue;
    }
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

function runtimeRoots(dataHome) {
  return new Set([join(dataHome, "runtimes/online"), defaultRuntimeRoot(), defaultRuntimeRoot(true)]);
}

/** macOS installs the signed program machine-wide, but each account prepares its own
 * runtime before starting the backend. Do not fetch anything on an ordinary offline start. */
export async function prepareUserRuntime({ resources, dataHome, controlRoot, signal, onMissing }) {
  const plan = readRuntimePlan(resources);
  if (!plan) return resources;
  const root = join(dataHome, "runtimes/online");
  for (const base of runtimeRoots(dataHome)) {
    const directory = join(base, plan.key);
    if (ready(directory, plan.key)) return directory;
  }
  const progress = await onMissing?.();
  return installRuntime({ resources, root, managedUpdateRoot: controlRoot, signal, progress });
}

export function findInstalledRuntime(resources, dataHome) {
  const plan = readRuntimePlan(resources);
  if (!plan) return resources;
  for (const root of runtimeRoots(dataHome)) {
    const directory = join(root, plan.key);
    if (ready(directory, plan.key)) {
      // The launch itself is the evidence that this location still uses this runtime.
      // The pending record goes only once the ordinary registration that replaces it is on disk.
      if (recordRuntimeOwner(root, resources, plan)) settlePendingInstalls(root, resources, plan.key);
      return directory;
    }
  }
  throw new Error(tr("online_runtime.cleo_s_runtime_is_not_installed_run_the_installer_for_your_operating_system_again_fin"));
}

/** Purpose: Copy a completed runtime part into a new one. Links stay links, pointing where they did.
 * macOS clones files on APFS, so the copy costs neither time nor space until one side changes.
 */
async function copyPart(source, destination) {
  if (process.platform === "darwin") {
    try { await execute("/bin/cp", ["-c", "-R", source, destination], { outputMode: "tail", timeout: 900000 }); return; }
    catch { await rm(destination, { recursive: true, force: true }); }
  }
  await cp(source, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
}

/** Install immutable runtimes outside the application bundle, then atomically mark them ready.
 * Parts whose inputs did not change are copied from a completed runtime under the same root (#190):
 * the interpreter with its third-party packages when the lock is the same, otherwise the interpreter
 * with only the changed packages replaced; Node with the browser tools when their binary and locks are
 * the same. The Cleo wheel is always installed. A failed reuse falls back to a full installation, and
 * the result passes the same backend validation either way. `timings` receives per-stage milliseconds.
 */
export async function installRuntime({ resources, root = defaultRuntimeRoot(), signal, log = () => {}, progress = () => {},
  programs = [], timings = {}, location = resources, managedUpdateRoot = null }) {
  const plan = readRuntimePlan(resources);
  if (!plan) return resources;
  const started = Date.now();
  let stage = null, stageStarted = started;
  timings.stages = {};
  const report = (next, detail) => {
    if (next !== stage) {
      const now = Date.now();
      if (stage) timings.stages[stage] = (timings.stages[stage] || 0) + now - stageStarted;
      stage = next; stageStarted = now;
    }
    try { progress(next, detail); } catch { /* Progress is informational. */ }
  };
  const finish = () => {
    if (stage) timings.stages[stage] = (timings.stages[stage] || 0) + Date.now() - stageStarted;
    timings.totalMs = Date.now() - started;
  };
  report("runtime-check");
  root = resolve(root);
  const destination = join(root, plan.key);
  // The marker only lasts while this call runs; the program is published at `location` afterwards. Before the
  // marker goes, a pending-install record names that location and runtime, so cleanup keeps the runtime until a
  // start there with this runtime ends it, even if it is published later or first started offline (#141).
  const claim = () => {
    try { recordPendingInstall(root, location, plan); }
    catch (error) {
      throw Object.assign(new Error(tr("online_runtime.could_not_protect_the_prepared_runtime_value_try_again",
        { p0: error.code || PENDING_INSTALLS })), { code: error.code, retryable: true });
    }
  };
  if (ready(destination, plan.key)) {
    // A ready target is coordinated like an installation (#141): show a scratch directory to cleanup, wait out a
    // cleanup already holding the root's lock, and only then confirm the target is still there and complete.
    // Without the marker cleanup cannot see this installation, so the target is not handed out: the failure is
    // reported for a retry. Only a read-only filesystem, where nobody can delete anything, needs no marker.
    let marker = null;
    try { marker = await mkdtemp(join(root, ".install-")); }
    catch (error) {
      if (error.code !== "EROFS") {
        throw Object.assign(new Error(tr("online_runtime.could_not_protect_the_prepared_runtime_value_try_again",
          { p0: error.code || error.message })), { code: error.code, retryable: true });
      }
    }
    try {
      await awaitCleanup(root, { signal, log });
      if (ready(destination, plan.key)) {
        if (marker) claim();
        timings.reused = { runtime: plan.key };
        report("runtime-ready");
        report("done");
        finish();
        return destination;
      }
      log("The prepared runtime was removed meanwhile; installing it again…\n");
    } finally { if (marker) await rm(marker, { recursive: true, force: true }); }
  }
  for (const [name, hash] of Object.entries(plan.files)) {
    if (!/^[\w.-]+$/.test(name) || digest(await readFile(join(resources, "runtime", name))) !== hash)
      throw new Error(`Invalid installation file: ${name}`);
  }
  const requirements = join(resources, "runtime/requirements.txt");
  const lock = await readFile(requirements, "utf8");
  const layers = runtimeLayers(plan);
  await mkdir(root, { recursive: true });
  // The scratch directory also holds storage cleanup off while parts are copied out of another runtime.
  const scratch = await mkdtemp(join(root, ".install-"));
  const candidate = join(scratch, "runtime");
  // The validated runtime is the cache for the next update. Installer artifacts
  // must disappear with this attempt, including when a system installer runs as root.
  const downloads = new ReleaseDownloads({ root: join(scratch, "downloads") });
  const cancel = () => { void downloads.close(); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    // The scratch directory exists now; a cleanup that started before it must finish before anything is reused.
    await awaitCleanup(root, { signal, log });
    await mkdir(candidate);
    const sources = reusableRuntimes(root, plan.key, layers, { programs, requirements: lock });
    const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32/tar.exe") : "/usr/bin/tar";
    const env = { ...process.env, HOME: scratch, USERPROFILE: scratch, APPDATA: scratch,
      LOCALAPPDATA: scratch, XDG_CONFIG_HOME: scratch,
      PIP_CONFIG_FILE: process.platform === "win32" ? "NUL" : "/dev/null",
      PIP_CACHE_DIR: join(scratch, "pip-cache"), npm_config_cache: join(scratch, "npm-cache"),
      PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" };
    delete env.PYTHONHOME; delete env.PYTHONPATH; delete env.ELECTRON_RUN_AS_NODE;
    const run = (command, args, cwd = scratch, output = log) => execute(command, args,
      { cwd, env, signal, log: output, timeout: 900000, outputMode: "tail" });
    const python = join(candidate, "python", process.platform === "win32" ? "python.exe" : "bin/python3");
    const browser = join(candidate, "browser");
    const node = join(browser, process.platform === "win32" ? "node.exe" : "node");
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    env.PATH = [dirname(python), browser, process.env.PATH].join(process.platform === "win32" ? ";" : ":");
    const pip = ["-I", "-m", "pip", "--disable-pip-version-check"];
    const locked = ["install", "--break-system-packages", "--require-hashes", "--only-binary=:all:",
      "--index-url", "https://pypi.org/simple"];
    const fetchPart = async name => {
      log(`Downloading ${name} ${plan[name].version}…\n`);
      const artifact = { ...plan[name], platform: plan.platform };
      const archive = await downloads.get(artifact, { url: artifact.url,
        onProgress: (bytes, totalBytes) => report(`${name}-download`, { bytes, totalBytes }) });
      const extracted = join(scratch, name);
      await mkdir(extracted);
      await run(tar, ["-xf", archive, "-C", extracted]);
      return extracted;
    };
    const freshPython = async () => {
      await rename(join(await fetchPart("python"), "python"), join(candidate, "python"));
      log("Installing locked Python dependencies…\n");
      report("python-packages");
      await run(python, ["-I", "-m", "ensurepip"]);
      const collected = pipProgress(lock, report);
      await run(python, [...pip, ...locked, "-r", requirements], scratch, text => { log(text); collected(text); });
      timings.reused = { ...timings.reused, python: null };
    };
    // The copied environment must hold exactly the target lock: every pin installed at its version
    // (pip would install nothing) and nothing beyond the lock, pip and the Cleo wheel it replaces.
    const verifyLocked = async () => {
      let planned = "";
      await run(python, [...pip, ...locked, "--no-deps", "--dry-run", "-r", requirements], scratch, text => { planned += text; });
      if (/^Would install /m.test(planned)) throw new Error(`the copied packages differ from the lock (${/^Would install (.*)$/m.exec(planned)[1]})`);
      let listed = "";
      await run(python, [...pip, "list", "--format=json"], scratch, text => { listed += text; });
      const pinned = lockEntries(lock);
      const extra = JSON.parse(listed).map(item => normalizedName(item.name))
        .filter(name => !pinned.has(name) && !["pip", "cleo-ai-agent"].includes(name));
      if (extra.length) throw new Error(`packages outside the lock remain: ${extra.join(", ")}`);
    };
    const reusedPython = async source => {
      const delta = lockDelta(source.requirements, lock);
      if (!delta) throw new Error("the locks cannot be compared");
      report("runtime-reuse");
      log(`Reusing Python from runtime ${source.key.slice(0, 12)}…\n`);
      await copyPart(join(source.directory, "python"), join(candidate, "python"));
      if (delta.changed.length || delta.removed.length) {
        log(`Replacing ${delta.changed.length} of ${delta.changed.length + delta.reused} locked Python packages…\n`);
        report("python-packages", { done: 0, total: delta.changed.length });
        if (delta.uninstall.length) await run(python, [...pip, "uninstall", "--break-system-packages", "-y", ...delta.uninstall]);
        if (delta.changed.length) {
          await writeFile(join(scratch, "changed-requirements.txt"), delta.requirements);
          // The full lock pins every dependency, so the changed entries need no resolution of their own.
          await run(python, [...pip, ...locked, "--no-deps", "-r", join(scratch, "changed-requirements.txt")]);
        }
        report("python-packages", { done: delta.changed.length, total: delta.changed.length });
        await run(python, [...pip, "check"]);
      }
      await verifyLocked();
      timings.reused = { ...timings.reused, python: source.key, replacedPackages: delta.changed.length,
        removedPackages: delta.removed.length, reusedPackages: delta.reused };
    };
    const pythonSource = sources.packages || sources.python;
    try {
      if (pythonSource) await reusedPython(pythonSource);
      else await freshPython();
    } catch (error) {
      if (!pythonSource || signal?.aborted) throw error;
      log(`Reusing Python failed (${error.message}); installing it from scratch…\n`);
      await rm(join(candidate, "python"), { recursive: true, force: true });
      await freshPython();
    }
    log("Installing Cleo…\n");
    report("cleo-package");
    // A copied interpreter still holds the earlier Cleo; replace it whatever its version.
    await run(python, [...pip, "install", "--break-system-packages", "--no-deps", "--force-reinstall",
      join(resources, "runtime", plan.wheel.archive)]);
    const freshNode = async () => {
      const distribution = join(await fetchPart("node"), (await readdir(join(scratch, "node")))[0]);
      await mkdir(browser);
      await cp(join(distribution, process.platform === "win32" ? "node.exe" : "bin/node"), node);
      for (const name of ["package.json", "package-lock.json"])
        await cp(join(resources, "runtime", name), join(browser, name));
      const npm = join(distribution, process.platform === "win32" ? "node_modules/npm/bin/npm-cli.js" : "lib/node_modules/npm/bin/npm-cli.js");
      log("Installing locked Node dependencies…\n");
      report("browser-components");
      await run(node, [npm, "ci", "--no-audit", "--no-fund", "--omit=dev"], browser);
      timings.reused = { ...timings.reused, node: null };
    };
    try {
      if (sources.node) {
        report("runtime-reuse");
        log(`Reusing Node.js and browser components from runtime ${sources.node.key.slice(0, 12)}…\n`);
        await copyPart(join(sources.node.directory, "browser"), browser);
        timings.reused = { ...timings.reused, node: sources.node.key };
      } else await freshNode();
    } catch (error) {
      if (!sources.node || signal?.aborted) throw error;
      log(`Reusing Node.js failed (${error.message}); installing it from scratch…\n`);
      await rm(browser, { recursive: true, force: true });
      await freshNode();
    }
    await cp(join(resources, "defaults"), join(candidate, "defaults"), { recursive: true });
    await cp(join(resources, "installer-check.py"), join(candidate, "installer-check.py"));
    await cp(requirements, join(candidate, "requirements.txt"));
    log("Verifying the installed backend…\n");
    report("backend-validation");
    await run(python, ["-I", "-B", join(candidate, "installer-check.py")]);
    // Layers and the lock let a later version prove which parts it may copy from this runtime.
    await writeFile(join(candidate, "ready.json"), JSON.stringify({ key: plan.key, version: plan.version,
      ...(managedUpdateRoot ? { managedUpdateRoot } : {}),
      layers, requirements: plan.files["requirements.txt"], reused: { python: timings.reused?.python ?? null, node: timings.reused?.node ?? null } }));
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
    claim();
    log("Cleo runtime installation complete.\n");
    report("done");
    finish();
    log(`Runtime timings: ${JSON.stringify(timings)}\n`);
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
    // Installers name where the program will be published; without it the staging location is recorded.
    ...(process.env.CLEO_INSTALL_LOCATION ? { location: process.env.CLEO_INSTALL_LOCATION } : {}),
    root: defaultRuntimeRoot(process.argv.includes("--system")), signal: controller.signal,
    log: text => process.stdout.write(text),
    progress: installProgress(process.env.CLEO_INSTALL_PROGRESS,
      { stdout: process.env.CLEO_INSTALL_PROGRESS_STDOUT === "1" }) }).catch(error => {
    console.error(`Cleo installation failed: ${error.message}`); process.exitCode = 1;
  }).finally(unwatch);
}
