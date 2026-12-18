import { t as tr } from "./i18n.mjs";
import { createHash } from "node:crypto";
import * as nativeFs from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { bundledPython, desktopPlatform, installationRoot } from "./platform.mjs";
import { isAlphaVersion, versionForReleaseTag } from "./release-channel.mjs";
import { compareVersions } from "./updater.mjs";
import { BUILDS_DIRECTORY, readJson } from "./program-store.mjs";
import { MAC_SYSTEM_ROOT, systemTarget, reclaimMacSystem } from "./macos-reclaim.mjs";
import { runtimeInUse } from "./install-state.mjs";
import { CLEANUP_LOCK, parsePendingInstall, parseRuntimeRegistry, PENDING_INSTALL_MS, PENDING_INSTALLS, RUNTIME_REGISTRY } from "./online-runtime.mjs";

/** Rebuildable package caches below this total are kept for faster reinstalls; above it they are reclaimed automatically. */
export const PACKAGE_CACHE_LIMIT = 512 * 1024 * 1024;
/** An installer scratch directory untouched for this long belongs to a crashed installation. */
export const STALE_INSTALL_MS = 24 * 60 * 60 * 1000;

const NAMESPACE = /^[a-f0-9]{24}$/;
const SNAPSHOT = /^[a-f0-9]{32}$/;
const PLAN_KEY = /^[a-f0-9]{64}$/;
const BUILD = /^(baseline|local|official)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BACKUP = /^apply-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CACHE_NAMES = ["pip-cache", "npm-cache", "downloads"];
/** Real session, memory, model and configuration data; never a cleanup candidate. */
export const USER_DATA_ENTRIES = ["memory", "data", "models", "config", "skills", "PERSONA.md", "AGENTS.md", "setup"];

function filesystem() {
  return process.versions.electron ? createRequire(import.meta.url)("original-fs").promises : nativeFs;
}

/** Input: path that may be missing. Output: lstat result or null for ENOENT/ENOTDIR. */
async function probe(fs, path) {
  try { return await fs.lstat(path); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}

async function listDirectory(fs, path) {
  try { return (await fs.readdir(path)).sort(); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return [];
    throw error;
  }
}

/** Purpose: Approximate recursive file size without following links. Input: path. Output: bytes (0 when missing). */
export async function directorySize(path, { fs = filesystem(), signal } = {}) {
  const info = await probe(fs, path);
  if (!info) return 0;
  if (!info.isDirectory()) return info.isFile() ? info.size : 0;
  let total = 0;
  const stack = [path];
  while (stack.length) {
    signal?.throwIfAborted();
    const directory = stack.pop();
    let names;
    try { names = await fs.readdir(directory); }
    catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) continue;
      throw error;
    }
    for (const name of names) {
      const entry = join(directory, name);
      let stat;
      try { stat = await fs.lstat(entry); }
      catch (error) {
        if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) continue;
        throw error;
      }
      if (stat.isDirectory()) stack.push(entry);
      else if (stat.isFile()) total += stat.size;
    }
  }
  return total;
}

/** The dependency updater keys its runtime namespace by the application's resources path. */
export function namespaceKey(resourcesPath) {
  return createHash("sha256").update(resolve(resourcesPath)).digest("hex").slice(0, 24);
}

/** The dependency updater nests snapshots under a digest of the application version. */
export function versionKey(version) {
  return createHash("sha256").update(String(version)).digest("hex").slice(0, 24);
}

/** The online installer keys its shared runtime by the digest of the bundled runtime plan. */
export async function planKey(resourcesPath, fs = filesystem()) {
  try { return createHash("sha256").update(await fs.readFile(join(resourcesPath, "runtime-plan.json"))).digest("hex"); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM"].includes(error.code)) return null;
    throw error;
  }
}

/** Input: a venv's pyvenv.cfg text. Output: its `home` interpreter directory, or null. */
export function venvHome(text) {
  const match = /^\s*home\s*=\s*(.+?)\s*$/m.exec(text);
  return match ? match[1] : null;
}

function within(child, parent) {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

/** Input: path. Output: its real location, or null when it is missing or unreadable. */
async function realLocation(fs, path) {
  try { return await fs.realpath(path); }
  catch { return null; }
}

/** Input: directory. Output: true when it is a symbolic link or junction, or does not exist as a directory. */
async function linkedDirectory(fs, path) {
  const info = await probe(fs, path);
  return !info || !info.isDirectory() || info.isSymbolicLink();
}

/** Input: a program location and runtime key. Output: "match", "absent" (nothing there), "other" (plans another
 * runtime) or "unknown" (cannot be read now); only the first three are facts about the program (#141). */
async function planState(fs, location, key) {
  try { return createHash("sha256").update(await fs.readFile(join(location, "runtime-plan.json"))).digest("hex") === key ? "match" : "other"; }
  catch (error) { return ["ENOENT", "ENOTDIR"].includes(error.code) ? "absent" : "unknown"; }
}

/** Input: a runtimes root. Output: existing pyvenv homes of every snapshot under it (links skipped). */
async function snapshotHomes(fs, runtimesRoot) {
  const homes = [];
  if (await linkedDirectory(fs, runtimesRoot)) return homes;
  for (const name of await listDirectory(fs, runtimesRoot)) {
    const namespace = join(runtimesRoot, name);
    if (!NAMESPACE.test(name) || await linkedDirectory(fs, namespace)) continue;
    for (const version of await listDirectory(fs, namespace)) {
      if (!NAMESPACE.test(version)) continue;
      for (const snapshot of await listDirectory(fs, join(namespace, version))) {
        if (!SNAPSHOT.test(snapshot)) continue;
        try {
          const home = venvHome(await fs.readFile(join(namespace, version, snapshot, "python", "pyvenv.cfg"), "utf8"));
          if (home && await probe(fs, home)) homes.push(home);
        } catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
      }
    }
  }
  return homes;
}

/** Purpose: Where the installers place a launcher, for either release channel, whether or not that
 * installation ever opened the program registry (a chat-only install has no builds or journal).
 * Input: platform and environment. Output: candidate executables; missing ones are ignored by the inventory.
 */
export function defaultLauncherPaths(platform = process.platform, environment = process.env) {
  if (platform === "win32") {
    // Both channels use the same Inno Setup AppId and directory.
    return environment.LOCALAPPDATA ? [win32.join(environment.LOCALAPPDATA, "Programs", "Cleo", "Cleo.exe")] : [];
  }
  const names = ["Cleo", "Cleo Alpha"];
  if (platform === "darwin") {
    const roots = ["/Applications", environment.HOME && posix.join(environment.HOME, "Applications")].filter(Boolean);
    return roots.flatMap(root => names.map(name => posix.join(root, `${name}.app`, "Contents", "MacOS", "Cleo")));
  }
  return names.flatMap(name => [posix.join("/opt", name, "Cleo"), posix.join("/usr/lib", name, "Cleo")]);
}

/** Purpose: Run inventory and reclaim requests one at a time, each resolving to its own result.
 * Input: none. Output: a function that queues an action behind the previous one.
 */
export function createStorageQueue() {
  let tail = Promise.resolve();
  return action => {
    const run = tail.then(action, action);
    tail = run.catch(() => {});
    return run;
  };
}

/** Purpose: Gather every program location whose runtimes must survive.
 * Input: registry state, builds directory, current process, installed launchers. Output: resources paths with labels.
 */
async function liveResources({ fs, state, buildsRoot, target, currentResources, currentVersion, installedExecutables, siblings = [] }) {
  const references = new Map();
  /** A reference with no known version keeps every version of its namespace; `evidence` names how it was found. */
  const add = (path, label, version = null, evidence = "program-directory") => {
    if (!path) return;
    const key = process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
    const entry = references.get(key) || { path: resolve(path), label, evidence, versions: new Set(), unknownVersion: false };
    if (version) entry.versions.add(String(version)); else entry.unknownVersion = true;
    references.set(key, entry);
  };
  if (currentResources) add(currentResources, tr("storage_reclaim.currently_running_cleo"), currentVersion, "current-program");
  const registered = new Map((state.builds || []).map(build => [build.id, build]));
  for (const id of await listDirectory(fs, buildsRoot)) {
    if (!BUILD.test(id)) continue;
    const build = registered.get(id);
    const pending = (state.cleanupPending || []).includes(id);
    const label = build ? `${build.kind === "official" ? tr("storage_reclaim.program") : tr("storage_reclaim.local_version")} ${build.version || build.name || id}`
      : tr("storage_reclaim.unregistered_program_directory_value", { p0: id });
    const resources = join(buildsRoot, id, target.bundle, target.resources);
    add(resources, pending ? tr("storage_reclaim.value_awaiting_retirement", { p0: label }) : label, build?.version || await bundleVersion(fs, resources, target),
      build ? "registered-build" : "program-directory");
  }
  for (const [executable, version] of Object.entries(state.installedReleases || {})) {
    try {
      const resources = join(installationRoot(executable, target), target.resources);
      // The launcher may have been upgraded in place since it was journaled; its bundle says which version runs now.
      const installed = await bundleVersion(fs, resources, target) || version;
      add(resources, tr("storage_reclaim.installed_cleo_value", { p0: installed }), installed, "installed-launcher");
    } catch { /* A foreign layout is not a runtime owner. */ }
  }
  for (const executable of installedExecutables || []) {
    try {
      // A launcher that never opened the program registry is still a program with a runtime.
      if (!await probe(fs, executable)) continue;
      const resources = join(installationRoot(executable, target), target.resources);
      const version = await bundleVersion(fs, resources, target);
      add(resources, version ? tr("storage_reclaim.installed_cleo_value", { p0: version }) : tr("storage_reclaim.installed_cleo"), version
        || (resolve(executable) === resolve(process.execPath) ? currentVersion : null), "installed-launcher");
    } catch { /* ignore */ }
  }
  // Another release channel (Cleo / Cleo Alpha) shares the online runtime root; its programs count too.
  for (const sibling of siblings) {
    const label = sibling.label || tr("storage_reclaim.cleo_from_another_channel");
    const siblingState = await readJson(join(sibling.controlRoot, "state.json"), {});
    const siblingBuilds = join(sibling.controlRoot, BUILDS_DIRECTORY);
    const registered = new Map((siblingState.builds || []).map(build => [build.id, build]));
    for (const id of await listDirectory(fs, siblingBuilds)) {
      if (!BUILD.test(id)) continue;
      const resources = join(siblingBuilds, id, target.bundle, target.resources);
      add(resources, tr("storage_reclaim.value_program_value", { p0: label, p1: registered.get(id)?.version || id }),
        registered.get(id)?.version || await bundleVersion(fs, resources, target), "sibling-channel");
    }
    for (const [executable, version] of Object.entries(siblingState.installedReleases || {})) {
      try {
        const resources = join(installationRoot(executable, target), target.resources);
        add(resources, tr("storage_reclaim.value_installed_value", { p0: label, p1: version }), await bundleVersion(fs, resources, target) || version, "sibling-channel");
      } catch { /* ignore */ }
    }
  }
  return [...references.values()];
}

/** Input: a bundle's resources path. Output: the version its release.json declares, or null. */
async function bundleVersion(fs, resources, target) {
  const path = join(target.platform === "darwin" ? resources : dirname(resources), "release.json");
  try {
    const version = JSON.parse(await fs.readFile(path, "utf8"))?.version;
    return typeof version === "string" && version ? version : null;
  } catch { return null; }
}

/** Input: a directory. Output: an identity of this instance (inode and creation time), or null when it is gone.
 * A directory rebuilt under the same name is a different instance; other read errors propagate. */
function directoryInstance(info) {
  return `${info.ino}:${Math.round(info.birthtimeMs || 0)}`;
}

async function instanceOf(fs, path) {
  try { return directoryInstance(await fs.lstat(path)); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return null; throw error; }
}

/** Without a creation time an inode number alone may be reused by a rebuilt directory: such a confirmation
 * is good for the pass the user asked for, never journaled for a later one. */
const reliableInstance = instance => typeof instance === "string" && !instance.endsWith(":0");

/** Input: registry state. Output: the user's journaled confirmations, each bound to the instance it confirmed. */
function confirmationRecords(state) {
  return (Array.isArray(state?.storageConfirmed) ? state.storageConfirmed : []).filter(item => item && typeof item === "object"
    && typeof item.id === "string" && typeof item.path === "string" && typeof item.instance === "string");
}

/** Purpose: Drop confirmations whose instance is gone or was replaced; keep them through transient read errors,
 * so a deletion that failed on a lock is still retried, but a rebuilt directory never inherits consent. */
async function liveConfirmations(fs, records, removed = []) {
  const kept = [];
  for (const record of records) {
    if (removed.includes(record.id)) continue;
    let instance;
    try { instance = await instanceOf(fs, record.path); } catch { kept.push(record); continue; }
    if (instance === record.instance) kept.push(record);
  }
  return kept;
}

/** Input: a directory Cleo owns below `anchor`. Output: true when it and its parent are real directories (not
 * links) and, inside the data home, nothing between the data home and it is a link (#141). */
async function trustedDirectory(fs, path, dataHome) {
  for (const item of [path, dirname(path)]) {
    const info = await probe(fs, item);
    if (!info?.isDirectory() || info.isSymbolicLink()) return false;
  }
  if (within(path, dataHome)) {
    const [home, real] = await Promise.all([realLocation(fs, dataHome), realLocation(fs, path)]);
    if (!home || real !== join(home, relative(dataHome, path))) return false;
  }
  return true;
}

/** Input: control root. Output: true when its backups directory is a real directory where it belongs, not a link. */
async function ownedBackups(fs, controlRoot) {
  const path = join(controlRoot, "backups");
  const info = await probe(fs, path);
  if (!info?.isDirectory() || info.isSymbolicLink()) return false;
  const [root, real] = await Promise.all([realLocation(fs, controlRoot), realLocation(fs, path)]);
  return Boolean(root && real && real === join(root, "backups"));
}

/** Input: an `apply-*` directory. Output: whether its snapshot.json says the copy finished. */
async function completeSnapshot(fs, path) {
  try {
    const marker = join(path, "snapshot.json");
    if (!(await probe(fs, marker))?.isFile()) return false;
    const snapshot = JSON.parse(await fs.readFile(marker, "utf8"));
    return typeof snapshot?.createdAt === "string" && Array.isArray(snapshot.entries);
  } catch { return false; }
}

/** Determine which registered launchers dispatch to this healthy program before
 * starting their own backend. Independent and newer installations remain owners. */
async function launcherPlans({ fs, target, state, buildsRoot, currentResources, currentVersion, pruneOnlineRuntimes }) {
  const retiredBaseline = state.active && state.baseline === state.active ? state.retiredBaselineRuntime : null;
  const forwardingLaunchers = new Map();
  const installed = new Set([currentResources]);
  for (const executable of retiredBaseline?.launchers || []) {
    if (!Object.hasOwn(state.installedReleases || {}, executable)) continue;
    try { forwardingLaunchers.set(join(installationRoot(executable, target), target.resources), retiredBaseline.key); }
    catch { /* A foreign path is not a managed launcher. */ }
  }
  // A package installer may have replaced the original launcher in place. Its plan no
  // longer matches retiredBaseline.key, but bootstrap still goes straight to the newer
  // active build. Only a registered, published official launcher in this channel qualifies.
  const active = state.builds?.find(build => build.id === state.active);
  const runningOfficial = pruneOnlineRuntimes && !state.transaction && active?.kind === "official"
    && active.id === state.baseline && active.version === currentVersion && BUILD.test(active.id)
    && currentResources === join(buildsRoot, active.id, target.bundle, target.resources);
  if (runningOfficial) {
    for (const executable of Object.keys(state.installedReleases || {})) {
      try {
        const bundle = installationRoot(executable, target);
        const resources = join(bundle, target.resources);
        installed.add(resources);
        const release = JSON.parse(await fs.readFile(join(target.platform === "darwin" ? resources : bundle, "release.json"), "utf8"));
        if (release.app !== "Cleo" || release.platform !== target.id || release.build_kind !== "official"
            || release.evolution_protocol !== 3 || isAlphaVersion(release.version) !== isAlphaVersion(currentVersion)
            || compareVersions(release.version, currentVersion) >= 0) continue;
        const raw = await fs.readFile(join(resources, "runtime-plan.json"));
        const plan = JSON.parse(raw);
        if (plan.schema === 1 && plan.version === release.version && plan.platform === target.id) {
          forwardingLaunchers.set(resources, createHash("sha256").update(raw).digest("hex"));
        }
      } catch { /* No proof of forwarding. Keep the launcher's ordinary references. */ }
    }
  }
  return { retiredBaseline, installed, forwardingLaunchers };
}

/** Purpose: Build an auditable inventory of Cleo-owned storage with a keep-or-reclaim decision per entry.
 * Input: data home, program store, current process locations and policy. Output: entries, totals and the reasons.
 * Unknown content is always kept; user data is listed for size only.
 */
export async function storageInventory({
  dataHome, store, currentResources = null, currentRuntimeNamespace = null, currentBaseResources = null,
  onlineRoots = [], installedExecutables = [], protectedVersions = [], currentVersion = null,
  siblings = [], downloadsBusy = () => false, cacheLimit = PACKAGE_CACHE_LIMIT, measure = "all",
  pruneOnlineRuntimes = false, autoRequestAdmin = false, confirmed = [],
  target = desktopPlatform(), fs = filesystem(), signal, now = Date.now(),
} = {}) {
  dataHome = resolve(dataHome);
  const state = await store.read();
  const buildsRoot = join(store.root, BUILDS_DIRECTORY);
  const { retiredBaseline, installed, forwardingLaunchers } = await launcherPlans({
    fs, target, state, buildsRoot, currentResources, currentVersion, pruneOnlineRuntimes,
  });
  const forwardsToCurrent = (path, key) => forwardingLaunchers.get(path) === key;
  const entries = [];
  const size = path => directorySize(path, { fs, signal });
  // Startup passes measure only what they remove; walking retained programs and user data is for the UI.
  const push = async entry => { entries.push({ ...entry, bytes: measure === "all"
    || (measure === "reclaim" && entry.action === "reclaim" && entry.policy === "automatic") ? await size(entry.path) : 0 }); };
  const references = await liveResources({ fs, state, buildsRoot, target, currentResources, currentVersion, installedExecutables, siblings });
  const liveNamespaces = new Map();
  const owner = (key, item) => {
    const entry = liveNamespaces.get(key) || { label: item.label, versions: new Set(), unknownVersion: false };
    for (const version of item.versions) entry.versions.add(versionKey(version));
    entry.unknownVersion ||= item.unknownVersion;
    liveNamespaces.set(key, entry);
  };
  for (const item of references) owner(namespaceKey(item.path), item);
  if (currentRuntimeNamespace) {
    owner(basename(resolve(currentRuntimeNamespace)), { label: tr("storage_reclaim.currently_running_cleo"),
      versions: new Set(currentVersion ? [currentVersion] : []), unknownVersion: !currentVersion });
  }
  // Every program that provably still uses an online runtime, with the kind of evidence that found it.
  const forwardedPlans = new Set(forwardingLaunchers.values());
  const livePlans = new Map();
  const planOwners = new Map();
  let unreadableOwnership = false;
  const claim = (key, label, evidence) => {
    if (!livePlans.has(key)) livePlans.set(key, label);
    const owners = planOwners.get(key) || [];
    if (!owners.some(owner => owner.label === label && owner.evidence === evidence)) owners.push({ label, evidence });
    planOwners.set(key, owners);
  };
  for (const item of references) {
    const key = await planKey(item.path, fs);
    if (key) {
      // The registered original launcher opens the active build before loading its own backend.
      if (item.evidence !== "installed-launcher" || !forwardsToCurrent(item.path, key)) claim(key, item.label, item.evidence);
    } else if (await planState(fs, item.path, "") === "unknown") unreadableOwnership = true;
  }
  if (currentBaseResources && PLAN_KEY.test(basename(resolve(currentBaseResources)))) {
    claim(basename(resolve(currentBaseResources)), tr("storage_reclaim.currently_running_cleo"), "current-program");
  }
  const userData = new Set(USER_DATA_ENTRIES.map(name => resolve(dataHome, name)));
  for (const path of [...userData]) {
    const real = await realLocation(fs, path);
    if (real) userData.add(real);
  }
  const runtimesRoot = join(dataHome, "runtimes");
  const managedRoot = join(runtimesRoot, "online");
  const candidateRoots = [...new Set([managedRoot, ...onlineRoots.map(root => resolve(root))])];
  // A root reached through a link (itself, its runtimes parent, or anything between it and the data home) could
  // be any directory: it is neither scanned, nor read for evidence, nor cleaned.
  const onlineRootSet = [], untrustedRoots = [];
  for (const root of candidateRoots) {
    if (await trustedDirectory(fs, root, dataHome)) onlineRootSet.push(root);
    else if (await probe(fs, root) || await probe(fs, dirname(root))) untrustedRoots.push(root);
  }
  const protectHomes = (homes, reason) => {
    for (const home of homes) {
      for (const root of onlineRootSet) {
        if (!within(home, root)) continue;
        const key = relative(root, home).split(/[\\/]/)[0];
        if (PLAN_KEY.test(key)) claim(key, reason, "dependency-snapshot");
      }
    }
  };
  // The launch registry (#141): which program locations started with which runtime. A registered
  // location that still exists and still plans the same runtime is an owner; one that moved on to
  // another runtime or disappeared is evidence of retirement. A missing, unreadable or foreign
  // registry is no evidence either way.
  const retirementEvidence = new Map();
  const retiredUpdatePaths = new Set();
  let ownershipIncomplete = false;
  for (const root of onlineRootSet) {
    if (await linkedDirectory(fs, root)) continue;
    // Pending installations (#141): an installer handed this runtime to a program it will publish at a location.
    // Fresh, or published there as planned (however long ago, until that program's start registers it), the
    // record is an owner. Records are evidence: when any cannot be read, or their directory is not a real one
    // here, nothing in this root is deleted automatically until they can.
    const pendingDirectory = join(root, PENDING_INSTALLS);
    const pendingInfo = await probe(fs, pendingDirectory);
    if (pendingInfo) {
      const real = await realLocation(fs, pendingDirectory);
      if (!pendingInfo.isDirectory() || pendingInfo.isSymbolicLink() || real !== join(await realLocation(fs, root) || "", PENDING_INSTALLS)) {
        ownershipIncomplete = true;
      } else {
        for (const name of await listDirectory(fs, pendingDirectory)) {
          if (!name.endsWith(".json")) continue;
          let intent = null;
          try { intent = parsePendingInstall(await fs.readFile(join(pendingDirectory, name), "utf8")); }
          catch (error) { if (error.code !== "ENOENT") ownershipIncomplete = true; continue; }
          if (!intent) { ownershipIncomplete = true; continue; }
          const fresh = now - Date.parse(intent.createdAt) < PENDING_INSTALL_MS;
          const published = await planState(fs, intent.location, intent.key);
          // A forwarding launcher never loads its own backend to settle this record.
          const preActivation = state.lastApplication?.to === state.active
            && Date.parse(intent.createdAt) < Date.parse(state.lastApplication?.healthyAt);
          if (!fresh || preActivation) {
            const forwarding = published === "match" && forwardsToCurrent(intent.location, intent.key);
            // A PKG may instead have replaced the old launcher with the current
            // program. Only a receipt pointing at that published plan proves this.
            const replaced = root === MAC_SYSTEM_ROOT && published === "other" && installed.has(intent.location)
              && currentBaseResources && await planKey(intent.location, fs) === basename(currentBaseResources);
            if (forwarding || replaced) {
              if (root === MAC_SYSTEM_ROOT) retiredUpdatePaths.add(join(root, intent.key));
              continue;
            }
          }
          if (fresh || published === "match" || published === "unknown") {
            claim(intent.key, tr("storage_reclaim.cleo_value_being_installed_at_value", { p0: intent.version || "", p1: intent.location }), "installation-pending");
          }
        }
      }
    }
    let registry;
    try {
      const text = await fs.readFile(join(root, RUNTIME_REGISTRY), "utf8");
      registry = parseRuntimeRegistry(text, { strict: true });
      if (!registry) {
        unreadableOwnership = true;
        registry = parseRuntimeRegistry(text);
      }
    } catch (error) {
      if (error.code !== "ENOENT") unreadableOwnership = true;
      continue;
    }
    const evidence = (key, kind, detail) => retirementEvidence.set(key, [...(retirementEvidence.get(key) || []), { kind, detail }]);
    for (const [installation, entry] of Object.entries(registry.installations)) {
      const exists = (await probe(fs, installation))?.isDirectory();
      // Runtimes this location already left (journaled at the launch that switched away).
      for (const item of entry.history || []) {
        evidence(item.key, exists ? "installation-upgraded" : "installation-removed", exists
          ? tr("storage_reclaim.installation_now_uses_another_runtime_value", { p0: installation })
          : tr("storage_reclaim.installation_no_longer_exists_value", { p0: installation }));
      }
      if (!exists) {
        evidence(entry.key, "installation-removed", tr("storage_reclaim.installation_no_longer_exists_value", { p0: installation }));
        // Releases prepared before ready.json recorded provenance still have launch records under our builds directory.
        const [id] = relative(buildsRoot, installation).split(sep);
        if (id.startsWith("official-") && BUILD.test(id)
            && !relative(join(buildsRoot, id, target.bundle, target.resources), installation)) {
          retiredUpdatePaths.add(join(root, entry.key));
        }
        continue;
      }
      const planned = await planKey(installation, fs);
      if (planned === null || planned === entry.key) {
        if (planned === null || !forwardsToCurrent(installation, entry.key)) {
          claim(entry.key, tr("storage_reclaim.cleo_value_launched_from_value", { p0: entry.version || "", p1: installation }), "launch-registry");
        }
      } else {
        evidence(entry.key, "installation-upgraded", tr("storage_reclaim.installation_now_uses_another_runtime_value", { p0: installation }));
        // Upgraded in place but not started since: its next (possibly offline) start needs the runtime it now plans.
        if (!forwardsToCurrent(installation, planned)) {
          claim(planned, tr("storage_reclaim.cleo_at_value_upgraded_not_yet_started", { p0: installation }), "installation-plan");
        }
      }
    }
  }
  for (const sibling of siblings) {
    if (sibling.dataHome) protectHomes(await snapshotHomes(fs, join(sibling.dataHome, "runtimes")), tr("storage_reclaim.dependency_snapshot_for_value", { p0: sibling.label || tr("storage_reclaim.cleo_from_another_channel") }));
  }
  // A linked runtimes directory could point anywhere, including at user data: never inventory through it.
  const runtimesLinked = Boolean(await probe(fs, runtimesRoot)) && !await trustedDirectory(fs, runtimesRoot, dataHome);
  if (runtimesLinked) {
    entries.push({ id: "unknown:runtimes", kind: "unknown", path: runtimesRoot, bytes: 0, action: "keep", reason: tr("storage_reclaim.the_runtimes_directory_is_a_link_and_will_not_be_cleaned") });
  }

  // Dependency snapshots: one namespace per program location, each holding validated runtime copies.
  for (const name of runtimesLinked ? [] : await listDirectory(fs, runtimesRoot)) {
    const path = join(runtimesRoot, name);
    if (name === "online" || onlineRootSet.includes(path)) continue;
    const info = await probe(fs, path);
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    if (!NAMESPACE.test(name)) { await push({ id: `unknown:${name}`, kind: "unknown", path, action: "keep", reason: tr("storage_reclaim.directory_origin_is_unknown_retaining_it_conservatively") }); continue; }
    const versions = [];
    for (const version of await listDirectory(fs, path)) {
      if (!NAMESPACE.test(version) || !(await probe(fs, join(path, version)))?.isDirectory()) continue;
      const homes = [];
      for (const snapshot of await listDirectory(fs, join(path, version))) {
        if (!SNAPSHOT.test(snapshot)) continue;
        try { homes.push(venvHome(await fs.readFile(join(path, version, snapshot, "python", "pyvenv.cfg"), "utf8"))); }
        catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; homes.push(null); }
      }
      const presentHomes = [];
      for (const home of homes) if (home && await probe(fs, home)) presentHomes.push(home);
      versions.push({ version, snapshots: homes.length, presentHomes });
    }
    // A kept snapshot keeps the online runtime it was derived from.
    const protectPlans = protectHomes;
    const owned = liveNamespaces.get(name);
    if (owned) {
      // One install location upgraded in place leaves the previous versions' snapshots behind.
      for (const item of versions) {
        const current = owned.unknownVersion || owned.versions.has(item.version);
        const reason = current ? tr("storage_reclaim.dependency_snapshot_for_value", { p0: owned.label }) : tr("storage_reclaim.dependency_snapshot_left_by_value_before_an_in_place_upgrade", { p0: owned.label });
        if (current) protectPlans(item.presentHomes, reason);
        await push({ id: `runtime-namespace:${name}/${item.version}`, kind: "runtime-namespace", path: join(path, item.version),
          snapshots: item.snapshots, policy: "automatic", action: current ? "keep" : "reclaim", reason });
      }
      continue;
    }
    const snapshots = versions.reduce((sum, item) => sum + item.snapshots, 0);
    const presentHomes = versions.flatMap(item => item.presentHomes);
    const entry = { id: `runtime-namespace:${name}`, kind: "runtime-namespace", path, snapshots, policy: "automatic" };
    if (presentHomes.length) Object.assign(entry, { action: "keep", reason: tr("storage_reclaim.the_associated_program_still_exists_at_value_but_is_not_registered_as_retained", { p0: dirname(presentHomes[0]) }) });
    else Object.assign(entry, { action: "reclaim", reason: snapshots ? tr("storage_reclaim.the_associated_program_was_deleted_and_no_one_uses_this_snapshot") : tr("storage_reclaim.empty_dependency_namespace") });
    if (entry.action === "keep") protectPlans(presentHomes, entry.reason);
    await push(entry);
  }

  // Ids are fixed by a root's own path, never by which roots exist: only the data home's own root has no tag.
  const rootTagOf = root => root === managedRoot ? "" : `${createHash("sha256").update(root).digest("hex").slice(0, 12)}/`;
  // Shared online runtimes plus the installer's rebuildable caches.
  let installing = false;
  const caches = [];
  const onlineRuntimes = [];
  for (const root of untrustedRoots) {
    if (await probe(fs, root)) entries.push({ id: `unknown:online/${basename(root)}`, kind: "unknown", path: root, bytes: 0, action: "keep", reason: tr("storage_reclaim.the_runtime_directory_is_a_link_and_will_not_be_cleaned") });
  }
  for (const root of onlineRootSet) {
    for (const name of await listDirectory(fs, root)) {
      // The launch registry (and its in-flight temporary) is bookkeeping, not storage to classify.
      if (name === RUNTIME_REGISTRY || name.startsWith(`${RUNTIME_REGISTRY}.`) || name === CLEANUP_LOCK || name === PENDING_INSTALLS) continue;
      const path = join(root, name);
      const info = await probe(fs, path);
      if (!info) continue;
      if (name.startsWith(".install-")) {
        const stale = now - info.mtimeMs > STALE_INSTALL_MS;
        if (!stale) installing = true;
        await push({ id: `install-scratch:${name}`, kind: "install-scratch", path, policy: "automatic",
          action: stale ? "reclaim" : "keep", reason: stale ? tr("storage_reclaim.temporary_directory_left_by_an_interrupted_installation") : tr("storage_reclaim.installation_in_progress") });
        continue;
      }
      // Every root has its own caches: one entry, and one id, per directory (#141).
      if (CACHE_NAMES.includes(name)) { caches.push({ id: `package-cache:${rootTagOf(root)}${name}`, kind: "package-cache", path }); continue; }
      if (!info.isDirectory() || info.isSymbolicLink() || !PLAN_KEY.test(name)) {
        await push({ id: `unknown:online/${name}`, kind: "unknown", path, action: "keep", reason: tr("storage_reclaim.directory_origin_is_unknown_retaining_it_conservatively") });
        continue;
      }
      let version = null;
      let completed = false;
      let managedUpdate = false;
      try {
        const ready = JSON.parse(await fs.readFile(join(path, "ready.json"), "utf8"));
        version = ready.version ?? null;
        completed = ready.key === name;
        managedUpdate = (root === managedRoot && (ready.managedUpdateRoot === store.root
          || (!ready.managedUpdateRoot && forwardedPlans.has(name))))
          || retiredUpdatePaths.has(path) || retiredBaseline?.key === name;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes(error.code) && !(error instanceof SyntaxError)) throw error;
      }
      const owner = livePlans.get(name);
      // Until an update is healthy, preserve completed legacy installs even without discoverable owners.
      // The same plan key can be installed in more than one root (the user's and the system's): each copy is its own
      // entry. Copies outside the data home's root carry their root in the id, so every step acts on one of them.
      // Fixed by the root's own path, not by which roots happen to exist: an id never changes between passes.
      const rootTag = rootTagOf(root);
      onlineRuntimes.push({ id: `online-runtime:${rootTag}${name}`, kind: "online-runtime", path, version, completed, managedUpdate, policy: "automatic",
        ownership: owner ? "in-use" : completed ? "unknown" : "retired",
        owners: planOwners.get(name) || [], evidence: retirementEvidence.get(name) || [],
        action: owner || completed ? "keep" : "reclaim",
        reason: owner ? tr("storage_reclaim.runtime_used_by_value", { p0: owner }) : completed ? tr("storage_reclaim.completed_runtime_legacy_installers_allow_custom_program_locations_so_it_cannot_be_co")
          : tr("storage_reclaim.incomplete_runtime_with_no_program_using_it") });
    }
  }
  const currentOnline = currentBaseResources && onlineRuntimes.find(entry =>
    resolve(entry.path) === resolve(currentBaseResources) && entry.completed && entry.version === currentVersion);
  // python3 is a relative link to python3.x on macOS and Linux: follow it, but only within the runtime.
  const runnable = async (root, path) => {
    try {
      const real = await fs.realpath(path);
      return within(real, await fs.realpath(root)) && (await fs.stat(real)).isFile();
    } catch { return false; }
  };
  const hasRuntimeExecutables = async root => await runnable(root, bundledPython(root, target.platform))
    && await runnable(root, join(root, "browser", target.platform === "win32" ? "node.exe" : "node"));
  // Another channel shares this root; while it switches programs its runtimes are in motion too.
  let siblingSwitching = false;
  for (const sibling of siblings) {
    try { if ((await readJson(join(sibling.controlRoot, "state.json"), {}))?.transaction) siblingSwitching = true; }
    catch { siblingSwitching = true; }
  }
  const pruneOnline = pruneOnlineRuntimes && currentOnline && !state.transaction && !installing && !downloadsBusy() && !siblingSwitching
    && !ownershipIncomplete
    && currentResources && await planKey(currentResources, fs) === basename(currentOnline.path)
    && await hasRuntimeExecutables(currentOnline.path);
  // The user may reclaim a runtime whose ownership is unknown after seeing why it is kept (#141); a confirmed
  // deletion that failed stays confirmed for the retry. Nothing is ever confirmed on the user's behalf.
  // Only the user's own confirmations count: this call's and the ones journaled when the user confirmed earlier.
  // storageCleanupPending is a deletion journal, written by automatic passes too, and never a confirmation.
  // A confirmation is bound to the instance the user saw: a directory rebuilt under the same name needs a new one.
  const journaled = confirmationRecords(state);
  // Output: the identity the user confirmed when it is still the one on disk, otherwise null. The identity read
  // here is only compared, never recorded as consent.
  const confirmedInstance = async entry => {
    const instance = await instanceOf(fs, entry.path);
    if (!instance) return null;
    const asked = confirmed.some(item => item?.id === entry.id && item.instance === instance)
      // A journaled confirmation follows the exact directory and instance the user confirmed, whatever its id now.
      || journaled.some(item => item.path === entry.path && item.instance === instance);
    return asked ? instance : null;
  };
  for (const { completed, managedUpdate, ...entry } of onlineRuntimes) {
    // The current build has finished activation. Live references and independent installs still protect their runtimes.
    if (pruneOnline && !unreadableOwnership && managedUpdate && entry.ownership === "unknown") {
      await push({ ...entry, ownership: "retired", action: "reclaim", reason: tr("storage_reclaim.superseded_update_runtime") });
      continue;
    }
    if (pruneOnline && completed && entry.ownership === "unknown" && entry.evidence.length) {
      entry.reason = tr("storage_reclaim.registered_users_retired_value_unregistered_installs_may_still_use_it",
        { p0: entry.evidence.map(item => item.detail).join("; ") });
    }
    // Only a Cleo running from that root can check and reclaim it; the page says where, beside the basis.
    if (pruneOnline && completed && entry.ownership === "unknown" && dirname(entry.path) !== dirname(currentOnline.path)) {
      entry.elsewhere = true;
    }
    if (pruneOnline && completed && entry.ownership === "unknown" && entry.path !== currentOnline.path
        && dirname(entry.path) === dirname(currentOnline.path)) {
      Object.assign(entry, { confirmable: true, instance: await instanceOf(fs, entry.path) });
      const consent = await confirmedInstance(entry);
      if (consent) Object.assign(entry, { action: "reclaim", confirmedInstance: consent,
        reason: tr("storage_reclaim.ownership_unknown_reclaimed_on_your_confirmation") });
    }
    await push(entry);
  }
  for (const cache of caches) {
    entries.push({ ...cache, bytes: await size(cache.path) });
  }
  // The size policy applies to the caches' actual total, each counted once.
  const cacheBytes = entries.filter(entry => entry.kind === "package-cache").reduce((sum, entry) => sum + entry.bytes, 0);
  for (const entry of entries) {
    if (entry.kind !== "package-cache") continue;
    if (installing) Object.assign(entry, { action: "keep", policy: "manual", reason: tr("storage_reclaim.installation_in_progress_download_cache_will_not_be_cleaned_yet") });
    else Object.assign(entry, { action: "reclaim", policy: cacheBytes > cacheLimit ? "automatic" : "manual",
      reason: cacheBytes > cacheLimit ? tr("storage_reclaim.rebuildable_download_cache_exceeds_its_retention_limit") : tr("storage_reclaim.rebuildable_download_cache_reclaimed_during_manual_cleanup") });
  }

  // A verified, running release no longer needs its ZIP. Keep downloads awaiting activation.
  const downloadsRoot = join(store.root, "downloads");
  const busy = Boolean(downloadsBusy());
  const archives = [];
  for (const platform of await listDirectory(fs, downloadsRoot)) {
    const platformPath = join(downloadsRoot, platform);
    const info = await probe(fs, platformPath);
    if (!info) continue;
    if (info.isFile()) {
      const match = /^v(\d+\.\d+\.\d+(?:-alpha)?)-/.exec(platform);
      archives.push({ id: `release-download:legacy/${platform}`, path: platformPath, version: match?.[1] || null, legacy: true, partial: platform.endsWith(".partial") });
      continue;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    for (const version of await listDirectory(fs, platformPath)) {
      const versionPath = join(platformPath, version);
      const versionInfo = await probe(fs, versionPath);
      if (!versionInfo?.isDirectory() || versionInfo.isSymbolicLink()) continue;
      for (const checksum of await listDirectory(fs, versionPath)) {
        const path = join(versionPath, checksum);
        const files = await listDirectory(fs, path);
        archives.push({ id: `release-download:${platform}/${version}/${checksum}`, path, version,
          partial: files.some(file => file.endsWith(".partial")) });
      }
    }
  }
  // A stray directory with an invalid version must not block startup cleanup.
  for (const archive of archives) archive.version = versionForReleaseTag(archive.version);
  const versions = archives.map(item => item.version).filter(Boolean).sort(compareVersions);
  const newest = versions.at(-1) || null;
  const protectedSet = new Set([...protectedVersions, currentVersion, newest].filter(Boolean));
  for (const archive of archives) {
    const entry = { ...archive, kind: "release-download", policy: "automatic" };
    if (busy) Object.assign(entry, { action: "keep", reason: tr("storage_reclaim.an_update_is_downloading_cleanup_is_deferred") });
    else if (archive.partial) Object.assign(entry, { action: "keep", reason: tr("storage_reclaim.download_incomplete") });
    else if (pruneOnline && archive.version && compareVersions(archive.version, currentVersion) <= 0 && !protectedVersions.includes(archive.version)) {
      Object.assign(entry, { action: "reclaim", reason: tr("storage_reclaim.installed_archive") });
    } else if (archive.version && protectedSet.has(archive.version)) {
      Object.assign(entry, { action: "keep", reason: archive.version === newest && !protectedVersions.includes(archive.version)
        ? tr("storage_reclaim.most_recently_downloaded_installer") : tr("storage_reclaim.installer_for_the_current_version_or_pending_update") });
    } else if (!archive.version) Object.assign(entry, { action: "keep", reason: tr("storage_reclaim.unrecognized_version_retaining_it_conservatively") });
    else Object.assign(entry, { action: "reclaim", reason: tr("storage_reclaim.the_cleo_value_installer_was_superseded_by_a_newer_version", { p0: archive.version }) });
    await push(entry);
  }

  // Retained programs and data backups are governed by the program store; list them with their reasons.
  const keepRoles = new Map();
  const role = (id, label) => { if (id) keepRoles.set(id, [...(keepRoles.get(id) || []), label]); };
  role(state.active, tr("storage_reclaim.current_program"));
  if (state.baseline !== state.active) role(state.baseline, tr("storage_reclaim.initial_working_version"));
  role(state.workspaceBase, tr("storage_reclaim.base_of_earlier_local_changes"));
  role(state.latestSaved, tr("storage_reclaim.most_recently_saved_version")); role(state.candidate, tr("storage_reclaim.candidate_build")); role(state.downloadedOfficial, tr("storage_reclaim.downloaded_update"));
  for (const id of await listDirectory(fs, buildsRoot)) {
    const path = join(buildsRoot, id);
    if (!(await probe(fs, path))?.isDirectory()) continue;
    const build = (state.builds || []).find(item => item.id === id);
    const pending = (state.cleanupPending || []).includes(id);
    await push({ id: `build:${id}`, kind: "build", path, version: build?.version || null, action: "keep",
      reason: pending ? tr("storage_reclaim.retired_awaiting_deletion_retry_after_previously_being_in_use") : build
        ? `${build.kind === "official" ? tr("storage_reclaim.program") : tr("storage_reclaim.local_version")} ${build.version || build.name || ""}${keepRoles.has(id) ? ` · ${keepRoles.get(id).join("、")}` : ""}`.trim()
        : tr("storage_reclaim.unregistered_program_directory_handled_by_startup_checks") });
  }
  // Data copies that programs up to v0.15.1 made before each switch (#166). Nothing reads them back:
  // a rollback selects a program and keeps the current data. Only a switch still in flight keeps its copy;
  // the rest go when the user asks, or on the next pass once a confirmed deletion failed part way.
  const backupsRoot = join(store.root, "backups");
  const inFlight = new Set([state.transaction?.backup, state.transaction?.id && `apply-${state.transaction.id}`].filter(Boolean));
  const queuedCopies = new Set(Array.isArray(state.backupCleanupPending) ? state.backupCleanupPending.map(id => `backup:${id}`) : []);
  const backupsOwned = await ownedBackups(fs, store.root);
  if (!backupsOwned && await probe(fs, backupsRoot)) {
    entries.push({ id: "unknown:backups", kind: "unknown", path: backupsRoot, bytes: 0, action: "keep", reason: tr("storage_reclaim.the_backups_directory_is_a_link_and_will_not_be_cleaned") });
  }
  for (const id of backupsOwned ? await listDirectory(fs, backupsRoot) : []) {
    const path = join(backupsRoot, id);
    const info = await probe(fs, path);
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    const entry = { id: `backup:${id}`, kind: "backup", path, instance: await instanceOf(fs, path) };
    const consent = await confirmedInstance(entry);
    if (consent) entry.confirmedInstance = consent;
    entry.policy = queuedCopies.has(entry.id) || consent ? "automatic" : "manual";
    if (!BACKUP.test(id)) Object.assign(entry, { action: "keep", reason: tr("storage_reclaim.unknown_backup_directory_retaining_it_conservatively") });
    else if (inFlight.has(id)) Object.assign(entry, { action: "keep", reason: tr("storage_reclaim.a_version_switch_is_in_progress") });
    else Object.assign(entry, { action: "reclaim", reason: await completeSnapshot(fs, path)
      ? tr("storage_reclaim.data_copy_from_an_earlier_switch_not_needed_for_rollback")
      : tr("storage_reclaim.incomplete_data_copy_from_an_earlier_switch") });
    await push(entry);
  }
  for (const name of USER_DATA_ENTRIES) {
    const path = join(dataHome, name);
    if (!await probe(fs, path)) continue;
    await push({ id: `user-data:${name}`, kind: "user-data", path, action: "keep", reason: tr("storage_reclaim.user_data_never_cleaned") });
  }
  for (const entry of entries) {
    // Nothing that overlaps protected user data may ever be reclaimed, whatever its category,
    // whichever path (logical or real) reaches it.
    if (entry.action !== "reclaim") continue;
    if (target.platform === "darwin" && dirname(entry.path) === MAC_SYSTEM_ROOT) {
      // Ask once per root-owned instance on a healthy start. A refusal is sticky
      // until the user chooses Reclaim or a different instance replaces this one.
      entry.policy = "manual";
      const info = await probe(fs, entry.path);
      entry.instance = info ? directoryInstance(info) : null;
      if (!pruneOnline || !info || !systemTarget(entry, info)
          || (entry.kind === "online-runtime" && !onlineRuntimes.some(item => item.id === entry.id && item.completed))) {
        entry.action = "keep";
        entry.reason = tr("storage_reclaim.mac_keep");
        continue;
      }
      entry.requiresAdmin = true;
      if (autoRequestAdmin && !confirmed.length && reliableInstance(entry.instance)
          && state.storageAdminAttempts?.[entry.id] !== entry.instance) entry.policy = "automatic";
      entry.reason = tr("storage_reclaim.mac_manual");
    }
    const locations = [entry.path, await realLocation(fs, entry.path)].filter(Boolean);
    if (locations.some(location => [...userData].some(path => within(location, path) || within(path, location)))) {
      Object.assign(entry, { action: "keep", reason: tr("storage_reclaim.overlaps_user_data_cleanup_refused") });
    }
  }
  const total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const reclaim = entries.filter(entry => entry.action === "reclaim");
  return {
    computedAt: now, dataHome, controlRoot: store.root, entries, totalBytes: total,
    reclaimableBytes: reclaim.reduce((sum, entry) => sum + entry.bytes, 0),
    automaticBytes: reclaim.filter(entry => entry.policy === "automatic").reduce((sum, entry) => sum + entry.bytes, 0),
    pending: Array.isArray(state.storageCleanupPending) ? state.storageCleanupPending : [],
    lastCleanup: state.lastStorageCleanup || null,
  };
}

/** Purpose: Hold an online root's cleanup lock while one runtime is removed. Input: root. Output: lock path.
 * A lock left by a process that no longer runs, or older than half an hour, is taken over; a live one refuses. */
async function takeCleanupLock(fs, root) {
  const path = join(root, CLEANUP_LOCK);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(path, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), { flag: "wx" });
      return { path, token };
    } catch (error) {
      if (error.code !== "EEXIST" || attempt) throw error.code === "EEXIST" ? new Error("另一项清理正在进行，稍后重试。") : error;
      let holder = null;
      try { holder = JSON.parse(await fs.readFile(path, "utf8")); } catch { /* being written */ }
      const age = Date.now() - (await fs.stat(path)).mtimeMs;
      let alive = !holder;
      try { if (Number.isInteger(holder?.pid)) { process.kill(holder.pid, 0); alive = true; } }
      catch (probeError) { alive = probeError.code === "EPERM"; }
      // A live holder keeps its lock however long it takes; only a dead holder's lock, or one never finished
      // being written for half an hour, is taken over.
      if (alive && (holder || age < 30 * 60 * 1000)) throw new Error("另一项清理正在进行，稍后重试。");
      await fs.unlink(path).catch(() => {});
    }
  }
  throw new Error("另一项清理正在进行，稍后重试。");
}

/** Remove the lock only while it is still ours: a holder that lost it must not release someone else's. */
async function releaseCleanupLock(fs, { path, token }) {
  try {
    if (JSON.parse(await fs.readFile(path, "utf8"))?.token === token) await fs.unlink(path);
  } catch { /* already gone or replaced */ }
}

/** Purpose: Remove reclaimable entries with deletion intent journaled first so Windows locks and crashes retry later.
 * Input: inventory options plus `manual` (also reclaim caches kept for convenience) and `confirmed`: ids of
 * runtimes of unknown ownership the user chose to reclaim; each is rechecked against every gate before deletion.
 * Output: removed/failed ids and bytes.
 */
export async function reclaimStorage(options, { manual = false, confirmed = [], copies } = {}) {
  const { store, fs = filesystem() } = options;
  const inUse = options.runtimeInUse || runtimeInUse;
  return store.exclusive(async () => {
    // A pass the user asked for returns the inventory the storage page shows: measure all of it.
    const inventory = await storageInventory({ measure: manual || confirmed.length ? "all" : "reclaim", ...options, confirmed, fs });
    const state0 = await store.read();
    // `copies`: backups and system entries the user saw when confirming a manual pass, with their
    // instances. A copy not among them, or replaced since, is not part of that confirmation.
    const seen = entry => Array.isArray(copies)
      && copies.some(item => item?.id === entry.id && item.instance && item.instance === entry.instance);
    const targets = inventory.entries.filter(entry => entry.action === "reclaim" && (manual || entry.policy === "automatic")
      && (!entry.requiresAdmin || !manual || seen(entry))
      && !(entry.kind === "backup" && entry.policy === "manual" && Array.isArray(copies) && !seen(entry)));
    const previous = inventory.pending.filter(id => !targets.some(entry => entry.id === id));
    if (!targets.length) {
      // A full scan that found nothing to do still retires confirmations whose instance is gone or replaced.
      const records = confirmationRecords(state0);
      const live = await liveConfirmations(fs, records);
      if (previous.length || live.length !== records.length) await store.update({ storageCleanupPending: [], storageConfirmed: live });
      return { removed: [], failed: [], freedBytes: 0, estimatedBytes: 0, diskFreedBytes: null, inventory };
    }
    // Entries that exist only because the user confirmed them (a manual pass over old data copies, or a
    // runtime of unknown ownership confirmed in the storage page) keep that confirmation until they are gone.
    // Journal exactly what the user confirmed: the identity they saw and the scan matched, never one read now.
    const expected = new Map();
    for (const entry of targets) {
      const instance = entry.confirmedInstance ?? (entry.kind === "backup" && entry.policy === "manual" ? entry.instance : null);
      if (instance) expected.set(entry.id, instance);
    }
    const confirmedNow = targets.filter(entry => expected.has(entry.id) && reliableInstance(expected.get(entry.id)))
      .map(entry => ({ id: entry.id, path: entry.path, instance: expected.get(entry.id) }));
    const confirmations = [...await liveConfirmations(fs, confirmationRecords(state0)), ...confirmedNow]
      .filter((item, index, all) => all.findIndex(other => other.id === item.id && other.instance === item.instance) === index);
    await store.update({ storageCleanupPending: targets.filter(entry => !entry.requiresAdmin).map(entry => entry.id), storageConfirmed: confirmations });
    // Deletion is allowed only below roots that are real directories where they belong, never through a link.
    const dataHome = resolve(options.dataHome);
    const ownedRoots = [];
    for (const root of [join(dataHome, "runtimes"), join(dataHome, "runtimes", "online"), ...(options.onlineRoots || []).map(root => resolve(root))]) {
      if (await trustedDirectory(fs, root, dataHome)) ownedRoots.push(await fs.realpath(root));
    }
    const downloadsRoot = join(store.root, "downloads");
    if (await trustedDirectory(fs, downloadsRoot, dataHome)
        && await realLocation(fs, downloadsRoot) === join(await realLocation(fs, store.root) || "", "downloads")) {
      ownedRoots.push(await fs.realpath(downloadsRoot));
    }
    // Only a backups directory that is not itself a link may hold anything to delete.
    if (await ownedBackups(fs, store.root)) ownedRoots.push(await fs.realpath(join(store.root, "backups")));
    const protectedData = (await Promise.all(USER_DATA_ENTRIES.map(name => realLocation(fs, join(resolve(options.dataHome), name))))).filter(Boolean);
    const removed = [], failed = [], system = [];
    const attempts = { ...state0.storageAdminAttempts };
    let adminError;
    // Sizes come from the scan (sums of file sizes); what the disk gained is measured separately, when the
    // filesystem can say, and both are reported as such.
    let estimatedBytes = 0;
    const available = async () => {
      try { const info = await fs.statfs(resolve(options.dataHome)); return Number(info.bavail) * Number(info.bsize); }
      catch { return null; }
    };
    const before = await available();
    for (const entry of targets) {
      try {
        const parent = dirname(entry.path);
        const realParent = await fs.realpath(parent);
        const info = await fs.lstat(entry.path);
        if (info.isSymbolicLink()) throw new Error("Linked storage entry.");
        const real = await fs.realpath(entry.path);
        if (real !== join(realParent, basename(entry.path))) throw new Error("Relocated storage entry.");
        if (!ownedRoots.some(root => within(real, root))) throw new Error("Storage entry outside Cleo-owned roots.");
        if (protectedData.some(path => within(real, path) || within(path, real))) throw new Error("Storage entry overlaps user data.");
        if (entry.kind === "backup" && (await store.read()).transaction) throw new Error("版本切换尚未完成，稍后重试。");
        if (entry.requiresAdmin) {
          const target = systemTarget(entry, info);
          if (!target || real !== entry.path) throw new Error("System storage entry changed.");
          system.push({ entry, target });
          continue;
        }
        let lock = null;
        try {
          if (entry.kind === "online-runtime") {
            // Coordinate with installers (#141): take the root's cleanup lock first, then look for their scratch
            // directories last. An installer of this version creates its scratch first and then waits while the
            // lock is held, so one of the two always sees the other. Installers of earlier versions do not wait.
            lock = await takeCleanupLock(fs, parent);
            // Recheck after measuring/journaling: another channel or a process may have started meanwhile, or a
            // program may have registered this runtime. A fresh inventory must still reclaim it.
            if (await inUse(real, fs)) throw new Error("旧运行环境仍有进程使用，退出后重试。");
            if (options.downloadsBusy?.() || (await store.read()).transaction) throw new Error("安装或更新尚未完成，稍后重试。");
            const again = (await storageInventory({ ...options, confirmed, fs, measure: "none" })).entries.find(item => item.id === entry.id);
            if (again?.action !== "reclaim" || again.ownership === "in-use") throw new Error("运行环境的归属已变化，已保留。");
            for (const name of await listDirectory(fs, parent)) {
              if (name.startsWith(".install-")
                  && Date.now() - (await fs.stat(join(parent, name))).mtimeMs <= STALE_INSTALL_MS) {
                throw new Error("运行环境正在安装，稍后重试。");
              }
            }
          }
          // Under the lock, at the exact path: the instance the user confirmed must still be the one there.
          if (expected.has(entry.id) && await instanceOf(fs, entry.path) !== expected.get(entry.id)) {
            throw new Error("条目已被替换，已保留；如需删除请重新确认。");
          }
          await fs.rm(entry.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        } finally { if (lock) await releaseCleanupLock(fs, lock); }
        removed.push(entry.id);
        estimatedBytes += entry.bytes;
      } catch (error) {
        // Already gone (for example removed by another program): nothing was freed by this pass.
        if (error.code === "ENOENT" && !await probe(fs, entry.path)) { removed.push(entry.id); continue; }
        if (entry.requiresAdmin) adminError = tr("storage_reclaim.mac_failed");
        else failed.push({ id: entry.id, error: error.message });
      }
    }
    if (system.length && (options.tasksBusy?.() || options.downloadsBusy?.())) {
      if (manual) adminError = tr("storage_reclaim.mac_failed");
    } else if (system.length) {
      // Persist before opening the dialog, even if the application exits while it is open.
      // An attempt suppresses prompts only. It never grants permission to delete.
      for (const { entry } of system) attempts[entry.id] = entry.instance;
      await store.update({ storageAdminAttempts: attempts });
      // Ownership may change while macOS waits for a decision. Re-scan after authorization,
      // under the system lock, and let the helper act only on the exact approved instances.
      const recheck = async () => {
        if (options.downloadsBusy?.() || options.tasksBusy?.() || (await store.read()).transaction) return false;
        const again = await storageInventory({ ...options, fs, measure: "none" });
        return system.every(({ entry }) => again.entries.some(item => item.requiresAdmin && item.action === "reclaim"
          && item.id === entry.id && item.path === entry.path && item.instance === entry.instance));
      };
      try {
        const done = await (options.reclaimMacSystem ?? reclaimMacSystem)(system.map(item => item.target), recheck);
        for (const { entry, target } of system) {
          if (done.includes(target.name) && !await probe(fs, entry.path)) {
            removed.push(entry.id);
            estimatedBytes += entry.bytes;
          } else adminError = tr(done.includes("cancelled") ? "storage_reclaim.mac_cancelled" : "storage_reclaim.mac_failed");
        }
      } catch { adminError = tr("storage_reclaim.mac_failed"); }
    }
    const after = await available();
    const diskFreedBytes = before === null || after === null ? null : Math.max(0, after - before);
    // `freedBytes` keeps its name for programs up to v0.15.1 that read lastStorageCleanup; it is the estimate.
    const result = { at: Date.now(), removed: removed.length, failed: failed.length, freedBytes: estimatedBytes,
      estimatedBytes, diskFreedBytes, manual };
    for (const id of removed) delete attempts[id];
    await store.update({ storageCleanupPending: failed.map(item => item.id), lastStorageCleanup: result,
      storageAdminAttempts: attempts,
      storageConfirmed: await liveConfirmations(fs, confirmations, removed) });
    const gone = inventory.entries.filter(entry => removed.includes(entry.id)).reduce((sum, entry) => sum + entry.bytes, 0);
    return { removed, failed, adminError, freedBytes: estimatedBytes, estimatedBytes, diskFreedBytes, inventory: { ...inventory,
      entries: inventory.entries.filter(entry => !removed.includes(entry.id)),
      totalBytes: inventory.totalBytes - gone,
      reclaimableBytes: Math.max(0, inventory.reclaimableBytes - gone),
      automaticBytes: Math.max(0, inventory.automaticBytes - targets.filter(e => e.policy === "automatic" && removed.includes(e.id)).reduce((s, e) => s + e.bytes, 0)),
      pending: failed.map(item => item.id), lastCleanup: result } };
  });
}
