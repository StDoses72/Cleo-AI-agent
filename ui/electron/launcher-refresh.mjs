import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import * as nativeFs from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { desktopPlatform, installationRoot } from "./platform.mjs";
import { BUILDS_DIRECTORY, DATA_ENTRIES, exists, ownedPath, readJson } from "./program-store.mjs";
import { copyProgramBundle } from "./program-bundles.mjs";
import { executableInUse } from "./install-state.mjs";
import { appUserModelId, isAlphaVersion } from "./release-channel.mjs";
import { defaultLauncherPaths as installedLauncherPaths } from "./storage-reclaim.mjs";

/** The Inno Setup AppId from scripts/installers/windows.iss; its uninstall key is `<AppId>_is1`. */
export const WINDOWS_INSTALLER_APP_ID = "{AD929A4D-0594-4D59-A698-5D8B26D72795}";
export const WINDOWS_UNINSTALL_HIVES = [
  "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
];
/** Give up after this many failed attempts for one build; a newer activation starts over. */
export const MAX_REFRESH_ATTEMPTS = 3;
// Inno Setup's uninstaller and the source-checkout installer's receipt live beside Cleo.exe and are not part of a build.
const PRESERVED_ENTRIES = /^(unins\d*\.(exe|dat|msg|dll)|install\.json)$/i;
const SIBLING_PATTERN = /\.(refresh|retired)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A managed Windows program sits at `<builds>/<build id>/<bundle>/<executable>`.
const WINDOWS_TARGET = desktopPlatform("win32", "x64");
const MANAGED_PROGRAM = `${WINDOWS_TARGET.bundle}/${WINDOWS_TARGET.executable}`.toLowerCase();

function nativeFilesystem() {
  return process.versions.electron ? createRequire(import.meta.url)("original-fs").promises : nativeFs;
}

function normalize(path, platform) {
  const absolute = resolve(path);
  return platform === "win32" ? absolute.toLowerCase() : absolute;
}

function outside(parent, path) {
  const child = relative(resolve(parent), resolve(path));
  return !child || child.startsWith("..") || isAbsolute(child);
}

function channelOf(version) {
  return typeof version === "string" ? (isAlphaVersion(version) ? "alpha" : "stable") : null;
}

/** Input: launcher root and store. Output: true when user data or the program registry would travel with the swap.
 * CLEO_HOME is a supported override, so the data home (or a linked data entry) can sit inside Programs\Cleo, and either
 * side may be reached through a junction: both are compared by real path, and a root that cannot be resolved is refused.
 */
export async function overlapsUserData(alias, store, filesystem) {
  let root;
  try { root = await filesystem.realpath(alias); }
  catch { return true; }
  const live = [store.root, store.dataHome, ...DATA_ENTRIES.map((name) => join(store.dataHome, name)), join(store.dataHome, "models")];
  for (const path of live) {
    let actual;
    try { actual = await filesystem.realpath(path); }
    catch (error) {
      if (error.code === "ENOENT") actual = resolve(path);
      else return true;
    }
    if (!outside(root, actual) || !outside(actual, root)) return true;
  }
  return false;
}

function powershellLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** Input: platform. Output: the installer's default launcher when the registry has never recorded one. */
export function defaultLauncherPaths(platform = process.platform, environment = process.env) {
  return platform === "win32" ? installedLauncherPaths(platform, environment) : [];
}

/** Input: recorded launcher path (lowercased on Windows) and target. Output: its bundle root, or a layout error. */
export function launcherRoot(path, target) {
  if (target.platform !== "win32") return installationRoot(path, target);
  if (basename(path).toLowerCase() !== target.executable.toLowerCase()) {
    throw new Error("The executable does not match the expected Cleo package layout.");
  }
  return installationRoot(join(dirname(path), target.executable), target);
}

/** Windows may pin the running managed build. Point ordinary Cleo links at a verified install
 * so retiring that build cannot strand a pin. Leave recovery and custom command lines intact. */
export async function configureLaunchShortcuts({
  results, root, shell, window, appData, desktop, alpha,
  platform = process.platform, filesystem = nativeFilesystem(),
}) {
  const recorded = Object.entries(results ?? {}).find(([, entry]) =>
    ["current", "recorded", "refreshed"].includes(entry.status))?.[0];
  if (!recorded) return;
  // The registry keys a launcher by its lowercased path; links and the taskbar get the spelling on disk.
  const launcher = platform === "win32" ? await onDiskCase(recorded, filesystem) : recorded;
  const name = alpha ? "Cleo Alpha" : "Cleo";
  if (window && !window.isDestroyed()) window.setAppDetails({
    appId: appUserModelId(alpha), appIconPath: launcher,
    relaunchCommand: `"${launcher}"`, relaunchDisplayName: name,
  });

  const locations = [desktop, join(appData, "Microsoft", "Windows", "Start Menu", "Programs"),
    join(appData, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar")];
  for (const folder of locations) {
    const path = join(folder, `${name}.lnk`);
    if (!await exists(path)) continue;
    try {
      const link = shell.readShortcutLink(path);
      const builds = join(root, BUILDS_DIRECTORY);
      if (link.args || outside(builds, link.target)) continue;
      const parts = relative(builds, link.target).split(/[\\/]/);
      if (parts.length !== 3
          || parts.slice(1).join("/").toLowerCase() !== MANAGED_PROGRAM) continue;
      const options = { target: launcher };
      if (!link.cwd || resolve(link.cwd).toLowerCase() === dirname(link.target).toLowerCase()) {
        options.cwd = dirname(launcher);
      }
      if (link.icon && !outside(builds, link.icon)) {
        options.icon = launcher;
        options.iconIndex = 0;
      }
      if (!shell.writeShortcutLink(path, "update", options)) throw new Error("Windows declined the update");
    } catch (error) {
      console.error(`Cleo shortcut ${path}:`, error.message);
    }
  }
  return launcher;
}

/** Migrate an old per-build recovery link once. Never recreate a removed or custom link. */
export async function configureRecoveryShortcut({ store, desktop, shell, alpha, launcher, executable = process.execPath }) {
  const state = await store.read();
  if (!state.active || state.baseline !== state.active) return;
  const current = await store.build(state.active);
  if (normalize(current.executable, "win32") !== normalize(executable, "win32")) return;
  const path = join(desktop, alpha ? "Cleo Alpha 恢复.lnk" : "Cleo 恢复.lnk");
  if (!await exists(path)) return;
  try {
    const link = shell.readShortcutLink(path);
    const builds = join(store.root, BUILDS_DIRECTORY);
    if (link.args !== "--cleo-recovery" || outside(builds, link.target)) return;
    const parts = relative(builds, link.target).split(/[\\/]/);
    if (parts.length !== 3 || parts.slice(1).join("/").toLowerCase() !== MANAGED_PROGRAM) return;
    const target = launcher || current.executable;
    if (normalize(link.target, "win32") === normalize(target, "win32")) return;
    if (!shell.writeShortcutLink(path, "update", { target })) throw new Error("Windows declined the update");
  } catch (error) {
    console.error(`Cleo recovery shortcut ${path}:`, error.message);
  }
}

/** Input: a Windows path in any letter case. Output: the same path with each segment spelled as it exists on disk.
 * A segment that cannot be listed or is missing keeps the spelling it came with. Links are not resolved.
 */
async function onDiskCase(path, filesystem) {
  const absolute = resolve(path);
  const { root } = parse(absolute);
  let spelled = /^[a-z]:[\\/]$/.test(root) ? root.toUpperCase() : root;
  for (const segment of absolute.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    let actual = segment;
    try {
      const entries = await filesystem.readdir(spelled);
      if (!entries.includes(segment)) actual = entries.find((entry) => entry.toLowerCase() === segment.toLowerCase()) ?? segment;
    } catch { /* An unreadable parent keeps the recorded spelling of its child. */ }
    spelled = join(spelled, actual);
  }
  return spelled;
}

/** Input: installed bundle root and target. Output: its release metadata version, or null when not a Cleo release. */
async function installedVersion(root, target) {
  const metadata = await readJson(join(target.platform === "darwin" ? join(root, target.resources) : root, "release.json"))
    .catch(() => null);
  if (metadata?.app !== "Cleo" || metadata.platform !== target.id || typeof metadata.version !== "string") return null;
  return metadata.version;
}

/** Purpose: Point the Inno Setup uninstall entry at the version now installed under the launcher.
 * Input: installed root and version. Output: updated registry key paths; a missing entry is not an error.
 * The entry is found by its recorded `Inno Setup: App Path`, falling back to the installer's AppId.
 */
export async function updateWindowsUninstallEntry(root, version, { hives = WINDOWS_UNINSTALL_HIVES, appId = WINDOWS_INSTALLER_APP_ID } = {}) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    `$root = ${powershellLiteral(root)}`,
    `$version = ${powershellLiteral(version)}`,
    `$appId = ${powershellLiteral(appId)}`,
    `$hives = @(${hives.map(powershellLiteral).join(", ")})`,
    "function Normalize-Path([string]$path) { return [System.IO.Path]::GetFullPath($path).TrimEnd('\\').ToLowerInvariant() }",
    "$keys = @()",
    "foreach ($hive in $hives) {",
    "  if (-not (Test-Path -LiteralPath $hive)) { continue }",
    "  foreach ($key in @(Get-ChildItem -LiteralPath $hive -ErrorAction SilentlyContinue)) {",
    "    try {",
    "      $properties = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue",
    "      $appPath = $properties.'Inno Setup: App Path'",
    "      if ($appPath) { if ((Normalize-Path $appPath) -eq (Normalize-Path $root)) { $keys += $key.PSPath } }",
    "      elseif ($key.PSChildName -eq ($appId + '_is1')) { $keys += $key.PSPath }",
    "    } catch { continue }",
    "  }",
    "}",
    "$updated = @(); $failed = @()",
    "$parts = @($version -split '[^0-9]+' | Where-Object { $_ -ne '' })",
    "foreach ($key in $keys) {",
    "  try {",
    "    Set-ItemProperty -LiteralPath $key -Name 'DisplayVersion' -Value $version -Type String",
    "    foreach ($pair in @(@('VersionMajor', 0), @('MajorVersion', 0), @('VersionMinor', 1), @('MinorVersion', 1))) {",
    "      $existing = Get-ItemProperty -LiteralPath $key -Name $pair[0] -ErrorAction SilentlyContinue",
    "      if ($existing -and $parts.Count -gt $pair[1]) { Set-ItemProperty -LiteralPath $key -Name $pair[0] -Value ([int]$parts[$pair[1]]) -Type DWord }",
    "    }",
    "    $updated += $key",
    "  } catch { $failed += ($key + ': ' + $_.Exception.Message) }",
    "}",
    "[Console]::Out.Write((ConvertTo-Json -Compress -InputObject @{ updated = @($updated); failed = @($failed) }))",
  ].join("\n");
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await promisify(execFile)(powershell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text",
    "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], { windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout.trim().replace(/^\uFEFF/, ""));
  if (result.failed?.length && !result.updated?.length) throw new Error(result.failed.join("; "));
  return result.updated || [];
}

/** Purpose: Keep the installed entry point (the launcher the Start Menu and taskbar open) at the running official version.
 * Input: program store and the running program; optional seams for tests. Output: per-launcher outcome.
 * Runs after a healthy startup of an official build that lives under the control directory's builds. The launcher has already
 * quit after handing off, so its directory is replaced wholesale by a sibling-rename swap; a Windows file lock
 * leaves a journal in the registry (`launcherRefresh`) that the next healthy startup retries. User data is never touched.
 */
export async function refreshInstalledLauncher({
  store, executable = process.execPath, platform = process.platform, arch = process.arch,
  filesystem = nativeFilesystem(), copyBundle = copyProgramBundle, inUse = executableInUse,
  registry = platform === "win32" ? updateWindowsUninstallEntry : async () => [],
  launchers = defaultLauncherPaths(platform), log = () => {},
} = {}) {
  const target = desktopPlatform(platform, arch);
  const state = await store.read();
  const active = state.builds.find((build) => build.id === state.active);
  if (state.transaction || active?.kind !== "official" || !active.version) return { status: "skipped", reason: "no-official-build" };
  if (outside(ownedPath(store.root, BUILDS_DIRECTORY), executable)) return { status: "skipped", reason: "launcher-running" };
  let build;
  try { build = await store.build(active.id); }
  catch { return { status: "skipped", reason: "build-missing" }; }
  if (normalize(build.executable, platform) !== normalize(executable, platform)) return { status: "skipped", reason: "inactive-program" };
  const source = join(build.directory, target.bundle);

  await cleanLeftovers(store, filesystem);
  const recorded = Object.keys(state.installedReleases || {});
  // The installer default is the stable entry point; an alpha program never adopts it.
  const defaults = channelOf(active.version) === "stable" ? launchers.map((path) => normalize(path, platform)) : [];
  const candidates = [...new Set([...recorded, ...defaults])];
  const results = {};
  for (const path of candidates) {
    let root;
    try { root = launcherRoot(path, target); }
    catch { results[path] = { status: "skipped", reason: "not-a-cleo-layout" }; continue; }
    if (!outside(store.root, path) || normalize(path, platform) === normalize(executable, platform)) {
      results[path] = { status: "skipped", reason: "managed-program" }; continue;
    }
    const previous = state.launcherRefresh?.[path] || null;
    // Keep the directory's own spelling; while it is missing, the journal recorded it before the swap.
    if (platform === "win32") root = await exists(root) ? await onDiskCase(root, filesystem) : previous?.root || root;
    // A missing entry point is restored from the journaled copies before any other bookkeeping.
    const restored = await restoreEntryPoint(previous, root, filesystem, log);
    if (restored) { results[path] = restored; continue; }
    if (!await exists(path)) { results[path] = { status: "skipped", reason: "missing" }; continue; }
    const onDisk = await installedVersion(root, target);
    // A location the registry never recorded is adopted only when it carries Cleo release metadata.
    if (!recorded.includes(path) && !previous && !onDisk) {
      results[path] = { status: "skipped", reason: "unidentified" }; continue;
    }
    const launcherChannel = channelOf(onDisk) || channelOf(state.installedReleases?.[path]);
    if (launcherChannel !== channelOf(active.version)) {
      results[path] = { status: "skipped", reason: "channel-mismatch", launcherChannel }; continue;
    }
    if (await overlapsUserData(root, store, filesystem)) {
      log(`Launcher refresh refused: user data or the program registry lives inside ${root}.`);
      results[path] = { status: "skipped", reason: "contains-user-data" }; continue;
    }
    results[path] = await refreshLauncher({ store, path, root, previous, onDisk, source, build: active, target, filesystem, copyBundle, inUse, registry, log });
  }
  return { status: "done", results };
}

/** Input: journaled leftover directories. Output: removes those that are still siblings of a launcher root; the rest stay journaled. */
async function cleanLeftovers(store, filesystem) {
  const state = await store.read();
  const pending = Array.isArray(state.launcherCleanupPending) ? state.launcherCleanupPending : [];
  if (!pending.length) return;
  const failures = [];
  for (const path of pending) {
    try {
      if (typeof path !== "string" || !SIBLING_PATTERN.test(path)) continue;
      if (!outside(store.root, path) || !outside(store.dataHome, path)) continue;
      if (!await exists(path)) continue;
      if (await overlapsUserData(path, store, filesystem)) { failures.push(path); continue; }
      await filesystem.rm(path, { recursive: true, force: true });
    } catch { failures.push(path); }
  }
  await store.exclusive(() => store.update({ launcherCleanupPending: failures }));
}

/** Input: launcher path and its journal entry (null closes it). Output: the per-launcher refresh journal persisted. */
async function journal(store, path, entry) {
  await store.exclusive(async () => {
    const { [path]: _previous, ...others } = (await store.read()).launcherRefresh || {};
    await store.update({ launcherRefresh: entry ? { ...others, [path]: entry } : others });
  });
}

/** Input: the launcher's journal. Output: null when the entry point is present; otherwise the outcome of putting it back.
 * Whatever phase the journal recorded, a missing install root with a journaled copy beside it is restored first:
 * the staged new program when it exists, else the retired old one. A still-locked rename stays journaled and is retried.
 */
async function restoreEntryPoint(journalEntry, root, filesystem, log) {
  if (!journalEntry || await exists(root)) return null;
  const copies = [journalEntry.staging, journalEntry.retired].filter(Boolean);
  for (const copy of copies) {
    if (!await exists(copy)) continue;
    try { await filesystem.rename(copy, root); return null; }
    catch (error) {
      log(`Launcher restore deferred: ${error.message}`);
      return { status: "deferred", reason: "entry-point-missing", error: error.message };
    }
  }
  return null;
}

async function refreshLauncher({ store, path, root, previous, onDisk, source, build, target, filesystem, copyBundle, inUse, registry, log }) {
  const state = await store.read();
  const leftovers = [previous?.staging, previous?.retired, ...(previous?.leftovers || [])].filter(Boolean);
  const current = onDisk === build.version && state.installedReleases?.[path] === build.version;
  if (current && !previous) return { status: "current", version: build.version };
  if (onDisk === build.version) {
    // Only bookkeeping is missing: a completed swap whose journal was not closed, or an unrecorded launcher.
    const registryKeys = previous ? await registry(root, build.version).catch((error) => { log(`Uninstall entry: ${error.message}`); return []; }) : [];
    await finish({ store, path, root, build, leftovers, registryKeys, filesystem });
    return { status: "recorded", version: build.version };
  }
  const attempts = previous?.build === build.id ? previous.attempts : 0;
  if (attempts >= MAX_REFRESH_ATTEMPTS) return { status: "deferred", reason: "attempts-exhausted", error: previous.error };
  const id = randomUUID();
  const entry = { id, path, root, build: build.id, version: build.version, attempts: attempts + 1,
    staging: `${root}.refresh-${id}`, retired: `${root}.retired-${id}`, phase: "copying",
    startedAt: new Date().toISOString(), error: null, leftovers };
  await journal(store, path, entry);
  try {
    if (await inUse(path)) throw Object.assign(new Error("The installed launcher is still running."), { code: "EBUSY" });
    await copyBundle(source, entry.staging);
    if (!await exists(join(entry.staging, target.executable))) throw new Error("The copied program is incomplete.");
    for (const name of await filesystem.readdir(root)) {
      if (!PRESERVED_ENTRIES.test(name) || await exists(join(entry.staging, name))) continue;
      await filesystem.copyFile(join(root, name), join(entry.staging, name));
    }
    await journal(store, path, { ...entry, phase: "replacing" });
    await filesystem.rename(root, entry.retired);
    try { await filesystem.rename(entry.staging, root); }
    catch (error) {
      try { await filesystem.rename(entry.retired, root); }
      catch (rollback) {
        // Both copies exist beside a missing entry point: keep them and let the next healthy startup restore one.
        await journal(store, path, { ...entry, phase: "replacing", error: `${error.message}; rollback: ${rollback.message}` });
        log(`Launcher refresh left the entry point missing; it will be restored on the next healthy startup: ${rollback.message}`);
        return { status: "deferred", reason: "entry-point-missing", error: rollback.message };
      }
      throw error;
    }
    await journal(store, path, { ...entry, phase: "cleaning" });
    const cleanup = [];
    // The retired copy is only removed when it provably holds no user data (it was checked before the swap, and again here).
    if (await overlapsUserData(entry.retired, store, filesystem)) cleanup.push(entry.retired);
    else {
      try { await filesystem.rm(entry.retired, { recursive: true, force: true, maxRetries: 3 }); }
      catch { cleanup.push(entry.retired); }
    }
    const registryKeys = await registry(root, build.version).catch((error) => { log(`Uninstall entry: ${error.message}`); return []; });
    await finish({ store, path, root, build, leftovers: [...leftovers, ...cleanup], registryKeys, filesystem });
    return { status: "refreshed", version: build.version, registryKeys };
  } catch (error) {
    const cleanup = [...leftovers];
    try { await filesystem.rm(entry.staging, { recursive: true, force: true, maxRetries: 3 }); }
    catch { cleanup.push(entry.staging); }
    await journal(store, path, { ...entry, phase: "failed", error: error.message, leftovers: cleanup });
    log(`Launcher refresh deferred: ${error.message}`);
    return { status: "deferred", error: error.message };
  }
}

/** Input: completed refresh. Output: closed journal, version bookkeeping and leftover cleanup intent. */
async function finish({ store, path, root, build, leftovers, registryKeys, filesystem }) {
  await store.exclusive(async () => {
    const state = await store.read();
    const pending = Array.isArray(state.launcherCleanupPending) ? state.launcherCleanupPending : [];
    const { [path]: _closed, ...journals } = state.launcherRefresh || {};
    await store.update({
      installedReleases: { ...state.installedReleases, [path]: build.version },
      launcherRefresh: journals,
      launcherCleanupPending: [...new Set([...pending, ...leftovers])],
      installedLauncher: { path, root, version: build.version, build: build.id,
        refreshedAt: new Date().toISOString(), registryKeys },
    });
  });
  // Leftovers that were just journaled are removed on the next run; try once now so a healthy install is clean.
  if (leftovers.length) await cleanLeftovers(store, filesystem);
}
