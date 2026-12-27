import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { exchangeContents, prepareMacEntry } from "../electron/macos-entry.mjs";
import { isSelectedMacEntry, ProgramStore, writeJson } from "../electron/program-store.mjs";
import { runHandoff } from "../electron/program-handoff.mjs";
import { desktopPlatform } from "../electron/platform.mjs";

const execute = promisify(execFile);
const mac = { skip: process.platform !== "darwin" };

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cleo entry 测试-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new ProgramStore(join(home, "control"), join(home, "data"));
  const apps = join(home, "Applications");
  const installed = join(apps, "Cleo.app");
  const target = desktopPlatform();
  const exe = join(installed, target.executable);
  async function pack(bundle, version, stable = true) {
    await mkdir(join(bundle, "Contents/MacOS"), { recursive: true });
    await copyFile("/usr/bin/true", join(bundle, target.executable));
    await writeFile(join(bundle, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
      <plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.cleo.desktop</string>
      <key>CFBundleExecutable</key><string>Cleo</string><key>CFBundlePackageType</key><string>APPL</string>
      <key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
    await writeJson(join(bundle, target.resources, "release.json"), {
      app: "Cleo", build_kind: "official", evolution_protocol: 3, platform: target.id,
      version, stable_mac_entry: stable,
    });
    await writeFile(join(bundle, target.resources, "app.asar"), version);
    await execute("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", bundle]);
  }
  const make = async (version, stable = true) => {
    const id = "official-" + randomUUID();
    await pack(join(store.root, "builds", id, "Cleo.app"), version, stable);
    return { id, kind: "official", version, executable: "Cleo.app/" + target.executable };
  };
  const original = await make("1.1.0", false);
  await pack(installed, "1.1.0", false);
  const inode = (await stat(installed)).ino;
  const entry = { path: exe, root: installed, build: original.id, version: original.version };
  await store.update({ active: original.id, baseline: original.id, builds: [original],
    installedReleases: { [exe]: original.version }, installedLauncher: entry });
  const version = () => readFile(join(installed, target.resources, "app.asar"), "utf8");
  const add = async (v, stable = true) => {
    const record = await make(v, stable);
    await store.update({ builds: [...(await store.read()).builds, record] });
    await store.stage(record.id, { officialSelection: true });
    return record;
  };
  const prepare = (build, options = {}) => prepareMacEntry({ store, build, applications: [apps], ...options });
  return { home, store, installed, exe, inode, original, version, add, prepare };
}

test("two upgrades and a rollback launch the same Mac bundle and preserve the original bookmark", mac, async t => {
  const f = await fixture(t);
  const script = `ObjC.import("Foundation");
    function run(argv) {
      const url = $.NSURL.fileURLWithPathIsDirectory(argv[0], true);
      if (!argv[1]) return url.bookmarkDataWithOptionsIncludingResourceValuesForKeysRelativeToURLError(0,$(),$(),$()).base64EncodedStringWithOptions(0).js;
      const data = $.NSData.alloc.initWithBase64EncodedStringOptions(argv[1], 0);
      return $.NSURL.URLByResolvingBookmarkDataOptionsRelativeToURLBookmarkDataIsStaleError(data,0,$(),$(),$()).path.js;
    }`;
  const bookmark = async (...args) => (await execute("/usr/bin/osascript",
    ["-l", "JavaScript", "-e", script, "--", f.installed, ...args])).stdout.trim();
  const saved = await bookmark();
  for (const version of ["1.1.1", "1.1.2", "1.1.1"]) {
    const record = await f.add(version);
    const handoff = await runHandoff(f.store, {
      withLock: action => action(), prepareEntry: f.prepare, progress: async () => {},
      launch: async build => {
        assert.equal(build.executable, f.exe);
        assert.equal(await f.version(), version);
        await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", f.installed]);
        return build;
      },
      waitHealthy: async (build, id) => {
        await f.store.healthy(id, { executable: build.executable, installedVersion: build.version });
        return true;
      },
      stop: async () => {},
    });
    assert.equal(handoff.ok, true, JSON.stringify(handoff));
    const state = await f.store.read();
    assert.equal(state.baseline, record.id);
    assert.equal(isSelectedMacEntry(state, f.exe, version), true);
    assert.equal(isSelectedMacEntry(state, f.exe, "9.9.9"), false);
    assert.equal((await stat(f.installed)).ino, f.inode);
    assert.equal(await bookmark(saved), f.installed);
    assert.deepEqual((await readdir(f.store.root)).filter(n => n.startsWith("mac-entry-")), []);
  }
});

test("a failed Mac launch restores the previous contents before starting fallback", mac, async t => {
  const f = await fixture(t);
  const broken = await f.add("1.1.1");
  const launches = [];
  const outcome = await runHandoff(f.store, {
    withLock: action => action(), progress: async () => {}, prepareEntry: f.prepare,
    launch: async build => { launches.push([build.executable, await f.version()]); return build; },
    waitHealthy: async (build, id) => {
      if (build.id === broken.id) return false;
      await f.store.healthy(id, { executable: build.executable });
      return true;
    },
    stop: async () => {},
  });
  assert.equal(outcome.recovered, true);
  assert.equal(launches[0][0], f.exe);
  assert.deepEqual(launches.map(x => x[1]), ["1.1.1", "1.1.0"]);
  assert.equal((await f.store.read()).installedReleases[f.exe], "1.1.0");
  assert.equal((await stat(f.installed)).ino, f.inode);
});

test("a legacy controller can adopt a healthy build; a refused or interrupted exchange keeps the old app", mac, async t => {
  const f = await fixture(t);
  await f.add("1.1.1");
  const build = await f.store.activate();
  const log = () => {};
  for (const interrupted of [false, true]) {
    const result = await f.prepare(build, { log, swap: async (a, b) => {
      if (interrupted) await exchangeContents(a, b);
      throw new Error("No acknowledgement");
    } });
    assert.equal(result, null);
    assert.equal(await f.version(), "1.1.0");
  }
  await f.store.healthy((await f.store.read()).transaction.id, { executable: build.executable });
  const entry = await f.prepare(build);
  assert.equal(entry.executable, f.exe);
  await entry.finish();
  assert.equal(await f.version(), build.version);
  assert.equal((await stat(f.installed)).ino, f.inode);
});

test("other channels, unregistered, newer, linked and modified Mac installations stay intact", mac, async t => {
  const f = await fixture(t);
  await f.add("1.1.1");
  const build = await f.store.activate();
  assert.equal(await f.prepare({ ...build, kind: "local" }), null);
  assert.equal(await f.prepare({ ...build, version: "1.1.1-alpha" }), null);
  await f.store.update({ installedReleases: {} });
  assert.equal(await f.prepare(build), null);
  await f.store.update({ installedReleases: { [f.exe]: "0.5.0" } });
  assert.equal(await f.prepare(build), null);
  await f.store.update({ installedReleases: { [f.exe]: "1.1.0" } });
  const other = join(f.home, "other.app");
  await rename(f.installed, other);
  await symlink(other, f.installed);
  assert.equal(await f.prepare(build), null);
  await rm(f.installed);
  await rename(other, f.installed);
  await writeFile(join(f.installed, "Contents/Resources/app.asar"), "modified");
  assert.equal(await f.prepare(build, { log: () => {} }), null);
  assert.equal(await f.version(), "modified");
});
