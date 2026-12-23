import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { desktopPlatform, installationRoot } from "./platform.mjs";
import { BUILDS_DIRECTORY, readJson } from "./program-store.mjs";
import { isAlphaVersion } from "./release-channel.mjs";

const execute = promisify(execFile);

// Use Foundation for the bookmark and property-list types. Keep the original tile,
// its position and the rest of persistent-apps intact. Never create a pin.
export const dockRepair = String.raw`
ObjC.import("Foundation");

function repair(prefs, builds, launcher) {
  const key = "persistent-apps";
  const apps = prefs.arrayForKey(key);
  if (!apps || !apps.count) return "unchanged";
  const target = $.NSURL.fileURLWithPathIsDirectory(launcher, true);
  const bundle = $.NSBundle.bundleWithURL(target);
  if (ObjC.unwrap(bundle.bundleIdentifier) !== "ai.cleo.desktop"
      || ObjC.unwrap(bundle.objectForInfoDictionaryKey("CFBundleExecutable")) !== "Cleo") return "invalid";
  const prefix = builds + "/";
  const managed = /^(official|baseline|local)-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}\/Cleo\.app$/i;
  const updated = apps.mutableCopy;
  let changed = false;
  for (let i = 0; i < apps.count; i++) {
    const tile = apps.objectAtIndex(i);
    if (ObjC.unwrap(tile.objectForKey("tile-type")) !== "file-tile") continue;
    const data = tile.objectForKey("tile-data");
    if (ObjC.unwrap(data.objectForKey("bundle-identifier")) !== "ai.cleo.desktop") continue;
    const file = data.objectForKey("file-data");
    const value = ObjC.unwrap(file.objectForKey("_CFURLString"));
    if (typeof value !== "string" || !value.startsWith("file:///")) continue;
    const path = ObjC.unwrap($.NSURL.URLWithString(value).path);
    if (!path || !path.startsWith(prefix) || !managed.test(path.slice(prefix.length))) continue;

    const book = target.bookmarkDataWithOptionsIncludingResourceValuesForKeysRelativeToURLError(0, $(), $(), $());
    if (!book.length) throw Error("Cannot bookmark the Cleo launcher");
    const nextFile = file.mutableCopy, nextData = data.mutableCopy, nextTile = tile.mutableCopy;
    nextFile.setObjectForKey(target.absoluteString, "_CFURLString");
    nextFile.setObjectForKey($(15), "_CFURLStringType");
    nextData.setObjectForKey(nextFile, "file-data");
    nextData.setObjectForKey(book, "book");
    nextTile.setObjectForKey(nextData, "tile-data");
    updated.replaceObjectAtIndexWithObject(i, nextTile);
    changed = true;
  }
  if (!changed) return "unchanged";
  // Do not overwrite a concurrent Dock rearrangement.
  prefs.synchronize;
  if (!apps.isEqualToArray(prefs.arrayForKey(key))) return "busy";
  prefs.setObjectForKey(updated, key);
  if (!prefs.synchronize || !updated.isEqualToArray(prefs.arrayForKey(key))) throw Error("Dock update failed");
  return "updated";
}`;

const dockScript = dockRepair + `
function run(argv) {
  const domain = "com.apple.dock";
  const prefs = $.NSUserDefaults.alloc.initWithSuiteName(domain);
  if (prefs.objectIsForcedForKeyInDomain("persistent-apps", domain)) return "managed";
  const result = repair(prefs, argv[0], argv[1]);
  if (result === "updated") {
    // Only refresh the current login session's system Dock after a real change.
    ObjC.import("AppKit");
    const agents = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(domain);
    if (Number(agents.count) === 1) {
      const dock = agents.objectAtIndex(0);
      if (dock.executableURL.path.js === "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock") {
        dock.terminate;
      }
    }
  }
  return result;
}
`;

async function updatePin(builds, launcher) {
  const { stdout } = await execute("/usr/bin/osascript",
    ["-l", "JavaScript", "-e", dockScript, "--", builds, launcher], { timeout: 5000 });
  return stdout.trim();
}

/** After a healthy handoff, move pins off the disposable build tree before pruning it. */
export async function repairMacDock({ store, platform = process.platform, arch = process.arch,
  executable = process.execPath, applications = ["/Applications", join(homedir(), "Applications")],
  repair = updatePin }) {
  if (platform !== "darwin") return "skipped";
  const state = await store.read();
  const current = state.builds.find(build => build.id === state.active);
  if (state.transaction || current?.kind !== "official" || !current.version
      || !/^[a-zA-Z0-9-]+$/.test(current.id)) return "skipped";
  const target = desktopPlatform(platform, arch);
  const builds = join(store.root, BUILDS_DIRECTORY);
  if (resolve(executable) !== join(builds, current.id, target.bundle, target.executable)) return "skipped";

  const alpha = isAlphaVersion(current.version);
  const name = alpha ? "Cleo Alpha.app" : "Cleo.app";
  const candidates = new Set([...Object.keys(state.installedReleases ?? {}),
    ...applications.map(folder => join(folder, name, target.executable))]);
  for (const path of candidates) {
    if (!isAbsolute(path) || !path.endsWith(`.app/${target.executable}`)) continue;
    const launcher = installationRoot(path, target);
    if (launcher === store.root || launcher.startsWith(store.root + sep)) continue;
    try {
      if (await realpath(path) !== path) continue;
      await access(path, constants.X_OK);
      const metadata = await readJson(join(launcher, target.resources, "release.json"));
      if (metadata?.app !== "Cleo" || metadata.platform !== target.id
          || ![2, 3].includes(metadata.evolution_protocol) || (metadata.build_kind && metadata.build_kind !== "official")
          || !/^\d+\.\d+\.\d+(-alpha)?$/.test(metadata.version) || isAlphaVersion(metadata.version) !== alpha) continue;
    } catch (error) {
      if (error instanceof SyntaxError || ["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) continue;
      throw error;
    }
    const result = await repair(builds, launcher);
    if (result !== "invalid") return result;
  }
  return "no-launcher";
}
