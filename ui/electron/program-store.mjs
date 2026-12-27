import { t as tr } from "./i18n.mjs";
import { randomUUID, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as nativeFs from "node:fs/promises";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { mkdir, readFile, lstat, open, rm } from "node:fs/promises";
import { join, resolve, relative, isAbsolute, dirname } from "node:path";
import { isAlphaVersion } from "./release-channel.mjs";
import { desktopPlatform, installationRoot } from "./platform.mjs";

const mutationQueues = new Map();
const jsonQueues = new Map();
// Versions up to v0.12.2 kept an editable source workspace and local iterations in the same registry.
// An official switch still journals and resets these fields exactly as those versions do, so a retained
// program of that generation finds a consistent registry after either a switch or a rollback.
const SELECTION_FIELDS = ["selectedBase", "workspaceBase", "baseTag", "prepared", "threadId",
  "iteration", "candidate", "draftDirty", "baseSourceHash", "pendingMerge"];

/** Purpose: Keep our readers from competing with atomic replacements.
 * Input: file and I/O action. Output: ordered completion; failures do not block the queue.
 * Read-modify-write transactions still belong inside ProgramStore.exclusive.
 */
async function withJsonFile(path, action) {
  const absolute = resolve(path);
  const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  const pending = (jsonQueues.get(key) || Promise.resolve()).catch(() => {}).then(action);
  jsonQueues.set(key, pending);
  try { return await pending; }
  finally { if (jsonQueues.get(key) === pending) jsonQueues.delete(key); }
}

export const DATA_ENTRIES = ["config", "data", "memory", "skills", "PERSONA.md", "AGENTS.md"];
/** Everything in the data home that program cleanup must never reach. */
const LIVE_ENTRIES = [...DATA_ENTRIES, "models", "setup", "workspace", "workspaces", "runtimes"];
/** The control directory inside the profile. Its name is an on-disk format shared with every retained program. */
export const CONTROL_DIRECTORY = "evolution";
/** Where the control directory keeps programs: `<control root>/builds/<build id>/<bundle>/<executable>`. */
export const BUILDS_DIRECTORY = "builds";

/** Purpose: Read optional JSON state. Input: file and fallback. Output: parsed state; corruption is not hidden. */
export async function readJson(path, fallback = null) {
  return withJsonFile(path, async () => {
    try { return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")); }
    catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
  });
}

/** Purpose: Persist a complete record atomically. Input: path and JSON value. Output: durable replaced file. */
export async function writeJson(path, value) {
  // Snapshot now: callers may mutate their object while another write is queued.
  const content = `${JSON.stringify(value, null, 2)}\n`;
  return withJsonFile(path, async () => {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(content); await file.sync(); }
      finally { await file.close(); }
      for (let attempt = 0; ; attempt++) {
        try { await fs.rename(temporary, path); break; }
        catch (error) {
          // Windows readers/scanners can briefly deny replacement despite valid ACLs.
          // Never unlink the destination: a failed save must retain the old record.
          if (!["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 7) throw error;
          await delay(Math.min(25 * 2 ** attempt, 500));
        }
      }
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  });
}

/** Purpose: Reject unsafe managed paths. Input: root and relative segments. Output: absolute child path. */
export function ownedPath(root, ...segments) {
  const path = resolve(root, ...segments);
  const child = relative(resolve(root), path);
  if (!child || child.startsWith("..") || isAbsolute(child)) throw new Error("Invalid managed path.");
  return path;
}

/** Purpose: Check existence without masking permission errors. Input: path. Output: boolean. */
export async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

/** Purpose: Identify build inputs and downloads. Input: file. Output: SHA-256 hex digest. */
export async function fileHash(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Purpose: One line per update for diagnosis (#190). Input: registry state. Output: milliseconds per phase,
 * or null when the last application has no timestamps (an earlier program completed it).
 */
export function updateTimings(state) {
  const tx = state?.lastApplication;
  const at = value => (typeof value === "string" ? Date.parse(value) : NaN);
  if (!tx || !Number.isFinite(at(tx.activatedAt)) || !Number.isFinite(at(tx.healthyAt))) return null;
  const preparation = state.lastPreparation?.buildId === tx.to ? state.lastPreparation : null;
  return { to: tx.to, preparation, handoverMs: at(tx.activatedAt) - at(tx.createdAt),
    startupMs: at(tx.healthyAt) - at(tx.activatedAt), switchMs: at(tx.healthyAt) - at(tx.createdAt) };
}

// Only the installation published for this exact selection can stay in its
// own process. An independent install of the same version still follows the registry.
export function isSelectedMacEntry(state, executable, version) {
  const entry = state.installedLauncher;
  return Boolean(entry && entry.path === resolve(executable) && entry.build === state.active
    && entry.version === version && state.installedReleases?.[entry.path] === version
    && state.builds.some(b => b.id === state.active && b.kind === "official" && b.version === version));
}

/** Purpose: Persist retained programs and recoverable activation transactions in the control directory. */
export class ProgramStore {
  constructor(root, dataHome) {
    this.root = resolve(root);
    this.dataHome = resolve(dataHome);
    this.statePath = join(this.root, "state.json");
  }

  /** Purpose: Serialize startup cleanup with UI operations sharing this registry.
   * Input: asynchronous mutation. Output: its result; failures do not block later operations.
   */
  async exclusive(action) {
    const previous = mutationQueues.get(this.root) || Promise.resolve();
    const pending = previous.catch(() => {}).then(action);
    mutationQueues.set(this.root, pending);
    try { return await pending; }
    finally { if (mutationQueues.get(this.root) === pending) mutationQueues.delete(this.root); }
  }

  /** Input: none. Output: saved registry or an empty initial registry. */
  async read() {
    return await readJson(this.statePath, {
      schema: 1, active: null, baseline: null, builds: [], transaction: null,
      baseTag: null, threadId: null, pullRequest: null, prepared: false,
    });
  }

  /** Input: state patch. Output: updated registry; callers serialize mutations. */
  async update(patch) {
    const state = { ...await this.read(), ...patch };
    await writeJson(this.statePath, state);
    return state;
  }

  /** Input: registered build id. Output: validated record and owned executable. */
  async build(id) {
    const state = await this.read();
    const build = state.builds.find((item) => item.id === id);
    if (!build || !/^[a-zA-Z0-9-]+$/.test(id)) throw new Error(tr("evolution_store.selected_build_not_found"));
    const directory = ownedPath(this.root, BUILDS_DIRECTORY, id);
    const executable = ownedPath(directory, build.executable);
    if (!await exists(executable)) throw new Error(tr("evolution_store.selected_build_files_are_missing_recover_using_the_fallback_version"));
    return { ...build, directory, executable };
  }

  /** Finish deleting `apply-*` snapshots whose deletion was already decided: by an earlier program's
   * three-snapshot rule (`backupCleanupPending`, written by programs up to v0.15.1) after a partial failure.
   * This program never adds a snapshot to that queue (#166): old copies go only when the user confirms them
   * in the storage page. Call after a healthy startup, while mutations are serialized. Ids a journal still
   * names, links, relocated parents and anything overlapping live data are never removed.
   */
  async pruneBackups() {
    const state = await this.read();
    const filesystem = process.versions.electron
      ? createRequire(import.meta.url)("original-fs").promises : fs;
    const parent = ownedPath(this.root, "backups");
    let rootPath, parentPath, folders;
    try {
      const info = await filesystem.lstat(parent);
      if (!info.isDirectory() || info.isSymbolicLink()) return [];
      rootPath = await filesystem.realpath(this.root);
      parentPath = await filesystem.realpath(parent);
      if (parentPath !== join(rootPath, "backups")) return [];
      folders = await filesystem.readdir(parent);
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return [];
      throw error;
    }
    const managed = /^apply-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const protectedIds = new Set([state.transaction?.backup,
      state.transaction?.id && `apply-${state.transaction.id}`, state.lastApplication?.backup]);
    const livePaths = await Promise.all([this.dataHome, ...DATA_ENTRIES.map(name => join(this.dataHome, name))]
      .map(async path => {
        try { return await filesystem.realpath(path); }
        catch (error) {
          if (error.code === "ENOENT") return resolve(path);
          if (["EACCES", "EPERM", "EBUSY"].includes(error.code)) return null;
          throw error;
        }
      }));
    if (livePaths.includes(null)) return [];
    const backupPath = async id => {
      const directory = ownedPath(parent, id);
      if (await filesystem.realpath(parent) !== parentPath) throw new Error("Linked backups directory.");
      try {
        const info = await filesystem.lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid backup directory.");
        if (await filesystem.realpath(directory) !== join(parentPath, id)) throw new Error("Linked backup directory.");
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      const actual = join(parentPath, id);
      // macOS can place the control directory's backups inside dataHome, but never inside a live data entry.
      const relations = [relative(actual, livePaths[0]), ...livePaths.slice(1)
        .flatMap(path => [relative(actual, path), relative(path, actual)])];
      if (relations.some(path => !path.startsWith("..") && !isAbsolute(path))) {
        throw new Error("Refusing to clean a user-data path.");
      }
      return directory;
    };
    const previous = Array.isArray(state.backupCleanupPending) ? state.backupCleanupPending : [];
    const pending = [...new Set(previous)]
      .filter(id => typeof id === "string" && managed.test(id) && !protectedIds.has(id));
    if (!pending.length && !previous.length) return [];
    // Persist intent before removing anything: a partial rm may remove snapshot.json first.
    await this.update({ backupCleanupPending: pending });
    const removed = [], failures = [];
    for (const id of pending) {
      try {
        await filesystem.rm(await backupPath(id), { recursive: true, force: true });
        removed.push(id);
      } catch { failures.push(id); }
    }
    await this.update({ backupCleanupPending: failures });
    return removed;
  }

  /** Purpose: Bound retained programs to the fallback, the current program and what a rollback needs,
   * including the base, saved version and candidate an earlier version recorded for local work.
   * Input: none; call after serialized mutations or a successful startup.
   * Output: obsolete owned bundles removed; locked files are queued for a later retry. User data is never touched.
   */
  async pruneBuilds() {
    const state = await this.read();
    // Never collect while a new executable is still unproven.
    if (state.transaction || !state.baseline || !state.active) return [];
    const workspaceBase = state.workspaceBase || state.iteration?.base || state.selectedBase || state.active;
    const saved = state.builds.filter((build) => build.savedAt)
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    const latestSaved = saved.find((build) => build.id === state.latestSaved)?.id || saved[0]?.id || null;
    const keep = new Set([state.baseline, workspaceBase, latestSaved, state.active,
      state.selectedBase, state.iteration?.base, state.candidate, state.downloadedOfficial, state.pendingImport?.from].filter(Boolean));
    const executingPath = relative(ownedPath(this.root, BUILDS_DIRECTORY), resolve(process.execPath));
    if (!executingPath.startsWith("..") && !isAbsolute(executingPath)) keep.add(executingPath.split(/[\\\\/]/)[0]);
    // Missing recovery dependencies must not turn a damaged registry into destructive cleanup.
    try { for (const id of keep) await this.build(id); }
    catch { return []; }

    const retired = state.builds.filter((build) => !keep.has(build.id)).map((build) => build.id);
    const filesystem = process.versions.electron
      ? createRequire(import.meta.url)("original-fs").promises : nativeFs;
    const folders = await filesystem.readdir(ownedPath(this.root, BUILDS_DIRECTORY));
    const abandoned = folders.filter((id) => /^(baseline|local|official)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) && !keep.has(id));
    const pending = [...new Set([...(state.cleanupPending || []), ...retired, ...abandoned])]
      .filter((id) => /^[a-zA-Z0-9-]+$/.test(id) && !keep.has(id));
    const builds = state.builds.filter((build) => keep.has(build.id));
    const lastApplication = state.lastApplication && {
      ...state.lastApplication,
      from: keep.has(state.lastApplication.from) ? state.lastApplication.from : null,
    };
    // Record deletion intent first so crashes and Windows file locks can be retried.
    await this.update({ builds, workspaceBase, latestSaved, cleanupPending: pending, lastApplication });
    const removed = [];
    const failures = [];
    for (const id of pending) {
      try {
        const parent = ownedPath(this.root, BUILDS_DIRECTORY);
        const directory = ownedPath(parent, id);
        // macOS keeps the control directory inside the data home, so being below it is not a reason to refuse;
        // containing the data home, or overlapping a live data entry, is.
        const inside = (child, parent) => { const path = relative(parent, child); return path === "" || (!path.startsWith("..") && !isAbsolute(path)); };
        if (inside(this.dataHome, directory) || LIVE_ENTRIES.map(name => join(this.dataHome, name))
          .some(path => inside(path, directory) || inside(directory, path))) {
          throw new Error("Refusing to clean a user-data path.");
        }
        // Do not traverse a relocated builds directory or an externally linked bundle.
        const rootPath = await filesystem.realpath(this.root);
        if (await filesystem.realpath(parent) !== join(rootPath, BUILDS_DIRECTORY)) throw new Error("Linked builds directory.");
        try {
          if ((await filesystem.lstat(directory)).isSymbolicLink()) throw new Error("Linked build directory.");
        } catch (error) { if (error.code !== "ENOENT") throw error; }
        await filesystem.rm(directory, { recursive: true, force: true });
        removed.push(id);
      } catch { failures.push(id); }
    }
    await this.update({ cleanupPending: failures });
    return removed;
  }

  /** Input: target build id. Output: program-only switch; shared user data and active selection are unchanged. */
  async stage(target, { officialSelection = false, restartError = null, installedRelease = null } = {}) {
    const build = await this.build(target);
    const state = await this.read();
    if (state.transaction) throw new Error(tr("evolution_store.the_previous_application_has_not_finished_open_recovery"));
    if (officialSelection && build.kind !== "official") throw new Error(tr("evolution_store.only_official_versions_can_reset_the_official_source_baseline"));
    const transaction = {
      id: randomUUID(), from: state.active, to: target,
      phase: "staged", backup: null, createdAt: new Date().toISOString(), restartError,
      previousRestartError: state.lastRestartError || null,
    };
    if (officialSelection) transaction.officialSelection = {
      baseTag: build.baseTag || (isAlphaVersion(build.version)
        ? `alpha-${build.version.slice(0, -6)}` : `v${build.version}`),
      sourceArchive: `source-history-${transaction.id}`,
      originalSelection: Object.fromEntries(SELECTION_FIELDS.map((name) => [name, state[name] ?? null])),
    };
    await this.update({ transaction, ...(installedRelease ? {
      installedReleases: { ...state.installedReleases, [installedRelease.path]: installedRelease.version },
    } : {}) });
    return transaction;
  }

  /** Input: none. Output: the selected program, journaled as starting; restart can resume safely.
   * No user data is copied (#166): every program reads the same data and a rollback never restores it.
   * A `backup` an earlier controller journaled is kept as it is, so that program still finds its record.
   */
  async activate() {
    const state = await this.read();
    const tx = state.transaction;
    if (!tx) throw new Error(tr("evolution_recovery.there_are_no_changes_to_apply"));
    await this.build(tx.to);
    // Ignore legacy restore requests: switching programs must never replace current user data.
    delete tx.restore;
    const patch = {};
    if (tx.officialSelection) {
      const selection = tx.officialSelection;
      const source = ownedPath(this.root, "source");
      const archived = ownedPath(this.root, selection.sourceArchive);
      if (await exists(source)) {
        if (await exists(archived)) throw new Error(tr("evolution_store.the_source_archive_already_exists_and_cannot_be_overwritten_use_recovery"));
        await fs.rename(source, archived);
      }
      Object.assign(patch, { selectedBase: tx.to, workspaceBase: tx.to, baseTag: selection.baseTag,
        prepared: false, threadId: null, iteration: null, candidate: null, draftDirty: false, baseSourceHash: null, pendingMerge: null });
    }
    // Prepare while the old app is stopped and the controller holds the instance lock.
    // Older protocol-2 targets can complete this journal without knowing selection fields.
    // activatedAt..healthyAt is the target's startup; createdAt..activatedAt covers the handover (#190).
    await this.update({ ...patch, active: tx.to, transaction: { ...tx, phase: "starting", activatedAt: new Date().toISOString() },
      lastRestartError: tx.restartError || null });
    return this.build(tx.to);
  }

  /** Purpose: Select a retained program after a failed launch without touching shared user data.
   * Input: registered build id, with application writers stopped. Output: selected build and cleared transaction.
   */
  async recover(target) {
    const build = await this.build(target);
    const { transaction } = await this.read();
    const patch = {};
    if (transaction?.officialSelection) {
      const source = ownedPath(this.root, "source");
      const archived = ownedPath(this.root, transaction.officialSelection.sourceArchive);
      if (await exists(archived)) {
        if (await exists(source)) throw new Error(tr("evolution_store.both_the_original_and_recovery_source_directories_exist_check_them_before_recovery_ex"));
        await fs.rename(archived, source);
      }
      Object.assign(patch, transaction.officialSelection.originalSelection);
    }
    if (transaction && Object.hasOwn(transaction, "previousRestartError")) patch.lastRestartError = transaction.previousRestartError;
    await this.update({ ...patch, active: target, transaction: null });
    return build;
  }

  /** Acknowledge startup and make the healthy official build the sole persistent recovery entry.
   * The baseline pointer is still read by older versions and by an update in progress.
   */
  async healthy(transactionId, { executable = process.execPath, installedVersion, beforePrune } = {}) {
    const state = await this.read();
    let patch = {};
    if (transactionId) {
      if (!state.transaction || state.transaction.id !== transactionId || state.transaction.phase !== "starting") return;
      patch = { lastApplication: { ...state.transaction, healthyAt: new Date().toISOString() }, transaction: null,
        ...(state.transaction.officialSelection || state.transaction.restartError ? { downloadedOfficial: null } : {}) };
    } else if (state.transaction) return;
    const current = state.builds.find(build => build.id === state.active);
    if (current?.kind === "official" && state.baseline !== current.id) {
      const build = await this.build(current.id).catch(() => null);
      if (build && (!relative(build.executable, executable) || (process.platform === "darwin"
          && installedVersion && isSelectedMacEntry(state, executable, installedVersion)))) {
        const oldBaseline = state.builds.find(item => item.id === state.baseline && item.baseline);
        if (oldBaseline) {
          // The original backup may never have launched and registered its runtime. Record its plan before removing the bundle.
          const oldBuild = await this.build(oldBaseline.id).catch(() => null);
          if (oldBuild) {
            const target = desktopPlatform();
            try {
              const resources = join(installationRoot(oldBuild.executable, target), target.resources);
              const key = await fileHash(join(resources, "runtime-plan.json"));
              const launchers = Object.entries(state.installedReleases || {})
                .filter(([, version]) => version === oldBuild.version).map(([path]) => path);
              patch.retiredBaselineRuntime = { key, launchers };
            } catch { /* An offline bundle has no plan, and an unreadable plan cannot establish ownership. */ }
          }
        }
        patch.baseline = current.id;
      }
    }
    if (state.pendingImport?.to === state.active) patch.pendingImport = null;
    if (Object.keys(patch).length) await this.update(patch);
    if (beforePrune) await beforePrune();
    await this.pruneBuilds();
    await this.pruneBackups();
  }
}
