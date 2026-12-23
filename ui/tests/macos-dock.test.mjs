import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { dockRepair, repairMacDock } from "../electron/macos-dock.mjs";
import { exists, ProgramStore, writeJson } from "../electron/program-store.mjs";

const suffix = "Contents/MacOS/Cleo";
async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cleo dock-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ProgramStore(join(home, "Cleo", "evolution"), home);
  const current = { id: "official-" + randomUUID(), kind: "official", version: "1.0.1", executable: "Cleo.app/" + suffix };
  const builds = join(store.root, "builds");
  const executable = join(builds, current.id, current.executable);
  const apps = join(home, "Applications");
  const launcher = join(apps, "Cleo.app");
  const path = join(launcher, suffix);
  for (const file of [executable, path]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "", { mode: 0o755 });
  }
  await writeFile(join(launcher, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
    <plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.cleo.desktop</string>
    <key>CFBundleExecutable</key><string>Cleo</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  const metadata = join(launcher, "Contents/Resources/release.json");
  const release = { app: "Cleo", build_kind: "official", evolution_protocol: 3, platform: "macos-arm64", version: "0.16.0" };
  await writeJson(metadata, release);
  await store.update({ builds: [current], active: current.id, baseline: current.id, installedReleases: { [path]: release.version } });
  const calls = [];
  const check = overrides => repairMacDock({
    platform: "darwin", arch: "arm64", executable, store, applications: [apps],
    repair: async (...args) => { calls.push(args); return "updated"; }, ...overrides,
  });
  return { home, store, builds, executable, current, apps, path, launcher, metadata, release, calls, check };
}

test("only a healthy, active official Mac build repairs a pin to an installed launcher", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  assert.equal(await f.check({ platform: "linux" }), "skipped");
  assert.equal(await f.check({ executable: f.path }), "skipped");
  await f.store.update({ transaction: { phase: "starting" } });
  assert.equal(await f.check(), "skipped");
  await f.store.update({ transaction: null, builds: [{ ...f.current, kind: "local" }] });
  assert.equal(await f.check(), "skipped");
  await f.store.update({ builds: [f.current] });
  for (const update of [{ app: "Other" }, { version: "1.0.0-alpha" }, { platform: "macos-x64" }, { build_kind: "local" }]) {
    await writeJson(f.metadata, { ...f.release, ...update });
    assert.equal(await f.check(), "no-launcher");
  }
  await writeJson(f.metadata, f.release);
  const linked = join(f.home, "linked.app");
  await symlink(f.launcher, linked);
  await f.store.update({ installedReleases: { [f.executable]: "1.0.1", [join(linked, suffix)]: "0.16.0" } });
  assert.equal(await f.check({ applications: [] }), "no-launcher");
  assert.deepEqual(f.calls, []);
  assert.equal(await f.check(), "updated");
  assert.deepEqual(f.calls, [[f.builds, f.launcher]]);
});

test("a successful switch repairs the pin before deleting the previous build", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const old = { ...f.current, id: "official-" + randomUUID(), version: "1.0.0" };
  const previous = join(f.builds, old.id, old.executable);
  await mkdir(dirname(previous), { recursive: true });
  await writeFile(previous, "previous");
  await f.store.update({ builds: [old, f.current], baseline: old.id,
    transaction: { id: "switch", phase: "starting", from: old.id, to: f.current.id } });
  const beforePrune = async () => {
    assert.ok(await exists(previous));
    assert.equal(await f.check(), "updated");
  };
  await f.store.healthy("wrong-id", { executable: f.executable, beforePrune });
  assert.deepEqual(f.calls, []);
  await f.store.healthy("switch", { executable: f.executable, beforePrune });
  assert.deepEqual(f.calls, [[f.builds, f.launcher]]);
  assert.equal(await exists(previous), false);
  assert.ok(await exists(f.path));
  assert.ok(await exists(f.executable));
});

test("Foundation replaces the obsolete URL and bookmark in place without touching the real Dock",
  { skip: process.platform !== "darwin" }, async t => {
    const f = await fixture(t);
    const old = join(f.builds, "official-" + randomUUID(), "Cleo.app");
    const tile = (path, id = "ai.cleo.desktop") => ({
      "tile-type": "file-tile", "tile-data": { "bundle-identifier": id, "file-label": "Keep this name",
        "file-data": { _CFURLString: pathToFileURL(path).href + "/", _CFURLStringType: 15 } },
    });
    const tiles = [tile(old, "other.app"), tile(old), tile(join(f.home, "Other", "Cleo.app")),
      tile(join(f.builds, "custom", "Cleo.app")), tile(old.replace("/Cleo/", "/Cleo Alpha/")), { "tile-type": "spacer-tile" }];
    const script = dockRepair + `
      function run(argv) {
        const original = $(JSON.parse(argv[2]));
        let apps = original, writes = 0;
        const prefs = { arrayForKey: () => apps, synchronize: true,
          setObjectForKey: (value, key) => {
            if (key !== "persistent-apps") throw Error("unexpected key");
            writes++;
            apps = value;
          } };
        const first = repair(prefs, argv[0], argv[1]);
        const again = repair(prefs, argv[0], argv[1]);
        const data = apps.objectAtIndex(1).objectForKey("tile-data");
        const resolved = $.NSURL.URLByResolvingBookmarkDataOptionsRelativeToURLBookmarkDataIsStaleError(
          data.objectForKey("book"), 0, $(), $(), $());
        const unchanged = [0, 2, 3, 4, 5].every(i => apps.objectAtIndex(i).isEqual(original.objectAtIndex(i)));
        return JSON.stringify([first, again, writes, unchanged, Number(apps.count), data.objectForKey("file-label").js,
          data.objectForKey("file-data").objectForKey("_CFURLString").js, resolved.path.js]);
      }`;
    const { stdout } = await promisify(execFile)("/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script, "--", f.builds, f.launcher, JSON.stringify(tiles)]);
    assert.deepEqual(JSON.parse(stdout), ["updated", "unchanged", 1, true, tiles.length, "Keep this name",
      pathToFileURL(f.launcher).href + "/", f.launcher]);
  });
