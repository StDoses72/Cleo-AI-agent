// A macOS Dock bookmark identifies the .app directory. Keep that directory and
// run the selected release there, including on the first launch after a switch.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { desktopPlatform } from "./platform.mjs";
import { isAlphaVersion } from "./release-channel.mjs";
import { BUILDS_DIRECTORY, readJson } from "./program-store.mjs";
import { overlapsUserData } from "./launcher-refresh.mjs";
import { compareVersions } from "./updater.mjs";

const execute = promisify(execFile);
const physical = process.versions.electron ? createRequire(import.meta.url)("original-fs").promises : fs;

// Darwin's RENAME_SWAP exchanges two existing directories in a single filesystem
// operation. If the volume cannot do it, never unlink the working installation.
export async function exchangeContents(left, right) {
  const script = `ObjC.import("Foundation");
    ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
    function run(argv) {
      if ($.renamex_np(argv[0], argv[1], 2) !== 0) throw Error("Cannot exchange Cleo Contents");
    }`;
  await execute("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, "--", left, right], { timeout: 10000 });
}

async function release(bundle, target) {
  if (await fs.realpath(bundle) !== bundle) return null;
  for (const path of [target.executable, "Contents/Info.plist", "Contents/Resources/release.json"]) {
    const file = join(bundle, path);
    if (await fs.realpath(file) !== file) return null;
  }
  const archive = join(bundle, target.resources, "app.asar");
  if (!(await physical.lstat(archive)).isFile()) return null;
  const meta = await readJson(join(bundle, target.resources, "release.json"));
  if (meta?.app !== "Cleo" || meta.build_kind !== "official" || meta.platform !== target.id
      || ![2, 3].includes(meta.evolution_protocol) || !/^\d+\.\d+\.\d+(-alpha)?$/.test(meta.version)) return null;
  const { stdout } = await execute("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(bundle, "Contents/Info.plist")]);
  const plist = JSON.parse(stdout);
  if (plist.CFBundleIdentifier !== "ai.cleo.desktop" || plist.CFBundleExecutable !== "Cleo"
      || plist.CFBundleShortVersionString !== meta.version.replace(/-alpha$/, "")) return null;
  await fs.access(join(bundle, target.executable), constants.X_OK);
  return meta;
}

async function verify(bundle) {
  await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { timeout: 30000 });
}

async function inUse(path) {
  try {
    await execute("/usr/sbin/lsof", ["-nP", "-F", "p", "-a", "-d", "txt", path], { timeout: 5000 });
    return true;
  } catch (error) {
    return !(error.code === 1 && !error.stdout && !error.stderr);
  }
}

const identity = async path => {
  const entry = await fs.lstat(path, { bigint: true });
  if (!entry.isDirectory()) throw new Error("Expected a real application directory");
  return entry.dev + ":" + entry.ino;
};

/** Called under the activation lock, or once after a legacy controller has
 * launched the new managed build successfully. A failed preparation leaves the
 * normal managed launch available. No Dock preferences are needed for a switch. */
export async function prepareMacEntry({ store, build, platform = process.platform, arch = process.arch,
  applications = ["/Applications", join(homedir(), "Applications")],
  swap = exchangeContents, log = message => console.error("Cleo entry:", message) }) {
  if (platform !== "darwin" || build?.kind !== "official" || !build.version) return null;
  const state = await store.read();
  if (state.active !== build.id || (state.transaction
    ? state.transaction.to !== build.id || state.transaction.phase !== "starting"
    : state.baseline !== build.id)) return null;
  const target = desktopPlatform(platform, arch);
  const source = join(store.root, BUILDS_DIRECTORY, build.id, target.bundle);
  if (!/^(official|baseline)-[a-f0-9-]{36}$/i.test(build.id)
      || build.executable !== join(source, target.executable)) return null;
  const alpha = isAlphaVersion(build.version);
  const registered = state.installedReleases ?? {};
  const name = alpha ? "Cleo Alpha.app" : "Cleo.app";
  const candidates = applications.map(folder => join(folder, name))
    .filter(bundle => Object.hasOwn(registered, join(bundle, target.executable)));
  if (!candidates.length) return null;
  const bundle = candidates.find(dir => join(dir, target.executable) === state.installedLauncher?.path) ?? candidates[0];
  const path = join(bundle, target.executable);
  const contents = join(bundle, "Contents");
  let temporary, staged, originalId, replacementId;
  const discard = async () => {
    if (temporary) await physical.rm(temporary, { recursive: true, force: true }).catch(error => log(error.message));
  };
  const restore = async () => {
    // Never undo an intervening manual installation.
    if (await identity(contents) !== replacementId || await identity(staged) !== originalId)
      throw new Error("Cleo installation changed during activation");
    try { await swap(contents, staged); }
    catch (error) {
      // The OS can complete the exchange before the helper times out.
      if (await identity(contents) !== originalId || await identity(staged) !== replacementId) throw error;
    }
  };
  try {
    const next = await release(source, target);
    // Older bootstraps always redirect to their managed copy on a cold start.
    if (next?.stable_mac_entry !== true || next.version !== build.version) return null;
    const previous = await release(bundle, target);
    if (!previous || isAlphaVersion(previous.version) !== alpha
        || await overlapsUserData(bundle, store, physical)) return null;
    // Some older launchers forwarded without recording an intermediate manual
    // install. Only adopt a signed copy older than the known healthy baseline.
    if (previous.version !== registered[path]) {
      const baseline = state.builds.find(b => b.id === state.baseline);
      if (state.installedLauncher || !registered[path] || isAlphaVersion(registered[path]) !== alpha
          || baseline?.kind !== "official" || !baseline.version || isAlphaVersion(baseline.version) !== alpha
          || compareVersions(previous.version, registered[path]) < 0
          || compareVersions(previous.version, baseline.version) >= 0) return null;
    }
    await verify(bundle);

    if (previous.version === build.version) {
      // A manual installation may already be exactly the selected release.
      const archive = dir => physical.readFile(join(dir, target.resources, "app.asar"));
      if (!(await archive(source)).equals(await archive(bundle))) return null;
    } else {
      if (resolve(process.execPath) === path || await inUse(path)) return null;
      await fs.access(bundle, constants.W_OK);
      originalId = await identity(contents);
      temporary = await physical.mkdtemp(join(store.root, "mac-entry-"));
      const copy = join(temporary, target.bundle);
      await execute("/bin/cp", ["-cR", source, copy], { timeout: 60000 });
      await verify(copy);
      staged = join(copy, "Contents");
      replacementId = await identity(staged);
      if (await inUse(path) || await identity(contents) !== originalId) throw new Error("Cleo launcher is busy");
      await swap(contents, staged);
    }
    const entry = { path, root: bundle, version: build.version, build: build.id };
    await store.update({ installedLauncher: entry, installedReleases: { ...registered, [path]: build.version } });
    return {
      executable: path,
      finish: discard,
      async rollback() {
        if (temporary) await restore();
        await store.update({ installedLauncher: state.installedLauncher ?? null, installedReleases: registered });
        await discard();
      },
    };
  } catch (error) {
    // An interrupted OS call may have succeeded even if the helper failed to report it.
    if (replacementId && await identity(contents) === replacementId) await restore();
    await discard();
    log(error.message);
    return null;
  }
}
