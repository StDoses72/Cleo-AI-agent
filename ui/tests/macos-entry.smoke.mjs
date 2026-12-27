// Exercise a previous controller's managed launch, a cold launch and a complete
// switch using signed throwaway Electron bundles and a private Applications folder.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPackage } from "@electron/asar";
import { ProgramStore, writeJson } from "../electron/program-store.mjs";
import { desktopPlatform } from "../electron/platform.mjs";
import { run } from "../electron/run-command.mjs";

if (process.platform !== "darwin") {
  console.log("Mac entry smoke skipped on this platform");
  process.exit(0);
}
const ui = resolve(import.meta.dirname, "..");
const home = await realpath(await mkdtemp(join(tmpdir(), "cleo-mac-handoff-")));
const profile = join(home, "profile");
const store = new ProgramStore(join(profile, "evolution"), join(home, "data"));
const installed = join(home, "Applications", "Cleo.app");
const source = join(home, "src");
const log = join(home, "launched.jsonl");
const target = desktopPlatform();
const entry = join(installed, target.executable);
const env = { ...process.env, HOME: home, CLEO_HOME: store.dataHome, CLEO_SMOKE_LOG: log };
for (const key of ["ELECTRON_RUN_AS_NODE", "CLEO_DESKTOP_MOCK", "CLEO_EVOLUTION_CHILD", "CLEO_EVOLUTION_TRANSACTION"]) delete env[key];

async function pack(dir, version, stable = true) {
  await mkdir(dirname(dir), { recursive: true });
  await run("/bin/cp", ["-cR", join(ui, "node_modules/electron/dist/Electron.app"), dir]);
  const resources = join(dir, target.resources);
  await rm(join(resources, "default_app.asar"));
  await rename(join(dir, "Contents/MacOS/Electron"), join(dir, target.executable));
  const info = join(dir, "Contents/Info.plist");
  for (const [key, value] of Object.entries({ CFBundleExecutable: "Cleo", CFBundleIdentifier: "ai.cleo.desktop",
    CFBundleName: "Cleo", CFBundleShortVersionString: version, CFBundleVersion: version })) {
    await run("/usr/bin/plutil", ["-replace", key, "-string", value, info]);
  }
  await run("/usr/bin/plutil", ["-replace", "LSUIElement", "-bool", "true", info]);
  await writeJson(join(source, "package.json"), { name: "cleo-desktop", productName: "Cleo", version, type: "module", main: "electron/bootstrap.mjs" });
  await createPackage(source, join(resources, "app.asar"));
  await writeJson(join(resources, "release.json"), { app: "Cleo", platform: target.id, version,
    build_kind: "official", evolution_protocol: 3, stable_mac_entry: stable });
  await run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", dir]);
}
async function add(version) {
  const id = "official-" + randomUUID();
  await pack(join(store.root, "builds", id, target.bundle), version);
  const state = await store.read();
  await store.update({ builds: [...state.builds, { id, kind: "official", version, executable: "Cleo.app/" + target.executable }] });
  return store.build(id);
}
async function checkLaunch(path, version, expected, args = [], extra = {}) {
  const records = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const count = (await records()).length;
  await run(path, ["--user-data-dir=" + profile, ...args], { env: { ...env, ...extra }, timeout: 45000 });
  for (let i = 0; (await records()).length === count && i < 140; i++) await delay(100);
  const launches = (await records()).slice(count);
  assert.deepEqual(launches, [{ version, path: expected }]);
  await delay(400);
}

try {
  await writeFile(log, "");
  await cp(join(ui, "electron"), join(source, "electron"), { recursive: true });
  // The test must not access real Dock preferences or request user input.
  await writeFile(join(source, "electron/macos-dock.mjs"), "export async function repairMacDock() {}");
  const bootstrap = join(source, "electron/bootstrap.mjs");
  await writeFile(bootstrap, 'import { dialog as testDialog } from "electron";\ntestDialog.showMessageBox = async value => {console.error(value);process.exit(1)};\n' + await readFile(bootstrap, "utf8"));
  await writeFile(join(source, "electron/main.mjs"), `import { app, BrowserWindow } from "electron";
import { appendFile } from "node:fs/promises";
void app.whenReady().then(async () => {
  if (!app.requestSingleInstanceLock()) throw new Error("lock held");
  const win = new BrowserWindow({ show:false, webPreferences:{nodeIntegration:true, sandbox:false, contextIsolation:false} });
  await win.loadURL("data:text/html,<p>test</p>");
  await win.webContents.executeJavaScript('require("electron").ipcRenderer.invoke("cleo:program:healthy")');
  await appendFile(process.env.CLEO_SMOKE_LOG, JSON.stringify({version:app.getVersion(),path:process.execPath})+"\\n");
  app.quit();
}).catch(e=>{ console.error(e); app.exit(1); });`);
  // A legacy forwarding launcher may be newer than its registration.
  await pack(installed, "0.16.0", false);
  const inode = (await stat(installed)).ino;
  const first = await add("1.1.1");
  await store.update({ active: first.id, baseline: first.id, workspaceBase: first.id, installedReleases: { [entry]: "0.14.3" } });
  const tx = await store.stage(first.id);
  await store.activate();
  await checkLaunch(first.executable, first.version, first.executable, [], { CLEO_EVOLUTION_CHILD: "1", CLEO_EVOLUTION_TRANSACTION: tx.id });
  assert.equal((await store.read()).installedLauncher?.path, entry);
  await checkLaunch(entry, first.version, entry);
  const second = await add("1.1.2");
  await store.stage(second.id, { officialSelection: true });
  const exitedPid = await run(process.execPath, ["-p", "process.pid"]);
  await checkLaunch(first.executable, second.version, entry, ["--cleo-apply-parent=" + exitedPid]);
  assert.equal((await store.read()).baseline, second.id);
  await checkLaunch(entry, second.version, entry);
  assert.equal((await stat(installed)).ino, inode);
  console.log("PASS: legacy adoption, two direct cold starts and in-place macOS handoff with the same application identity");
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
