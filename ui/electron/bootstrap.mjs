import { t as tr } from "./i18n.mjs";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from "electron";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CONTROL_DIRECTORY, ProgramStore, isSelectedMacEntry, readJson } from "./program-store.mjs";
import { desktopDataHome } from "./platform.mjs";
import { configureReleaseChannel } from "./release-channel.mjs";
import { setLanguage } from "./i18n.mjs";
import { readUiLanguage } from "./language.mjs";

const alphaChannel = configureReleaseChannel(app);
const root = join(app.getPath("userData"), CONTROL_DIRECTORY);
const dataHome = desktopDataHome({ platform: process.platform, environment: process.env,
  home: app.getPath("home"), userData: app.getPath("userData") });
const store = new ProgramStore(root, dataHome);
const recovery = process.argv.includes("--cleo-recovery");
const parentArgument = process.argv.find((argument) => argument.startsWith("--cleo-apply-parent="));
// The restart controller has a progress window, not another Dock item.
if (process.platform === "darwin" && parentArgument && app.isPackaged) app.setActivationPolicy("accessory");
// The restart and recovery windows wear the theme the main window handed over.
const themeArgument = process.argv.find((argument) => argument.startsWith("--cleo-theme="))?.slice("--cleo-theme=".length);
if (themeArgument === "light" || themeArgument === "dark") nativeTheme.themeSource = themeArgument;

/** Let the controller finish the handoff before retiring its bundle. */
async function waitForRestartController(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); }
    catch { return; }
    await delay(50);
  }
}

/** Purpose: Select a version ahead of mutable UI/backend imports. Input: flags. Output: selected app. */
async function boot() {
  setLanguage(await readUiLanguage(dataHome));
  if (!app.isPackaged || process.env.CLEO_DESKTOP_MOCK === "1") { await import("./main.mjs"); return; }
  if (recovery || parentArgument) {
    await app.whenReady();
    const controller = await import("./program-recovery.mjs");
    try {
      if (parentArgument) await controller.applyFromController(store, Number(parentArgument.split("=")[1]));
      else await controller.showRecovery(store);
    } catch (error) {
      await dialog.showMessageBox({ type: "error", title: tr("bootstrap.cleo_recovery"), message: tr("bootstrap.operation_incomplete"), detail: error.message });
    }
    app.quit(); return;
  }
  const state = await store.read();
  // CLEO_EVOLUTION_CHILD and CLEO_EVOLUTION_TRANSACTION are the launch protocol shared with every
  // retained program, including ones older than this one; their names are part of that protocol.
  if (state.active && process.env.CLEO_EVOLUTION_CHILD !== "1") {
    if (state.transaction) {
      await app.whenReady();
      const { showRecovery } = await import("./program-recovery.mjs");
      await showRecovery(store); app.quit(); return;
    }
    const { ProgramVersions } = await import("./program-versions.mjs");
    const manager = new ProgramVersions({ app, root, dataHome });
    const installed = await manager.installedRelease();
    if (installed) {
      await app.whenReady();
      if (!app.requestSingleInstanceLock()) throw new Error(tr("bootstrap.close_the_current_cleo_instance_before_opening_the_new_version"));
      let progress;
      let transaction;
      try {
        const { createRestartWindow, runtimeProgress } = await import("./restart-window.mjs");
        progress = await createRestartWindow();
        await progress.progress(tr("bootstrap.opening_cleo_value", { p0: installed.version }), tr("bootstrap.preparing_the_new_program"));
        transaction = await manager.stageInstalledRelease({ onMissing: () => runtimeProgress(progress) });
      } catch (error) {
        progress?.finish();
        throw error;
      } finally {
        await manager.close();
        app.releaseSingleInstanceLock();
      }
      if (transaction) {
        const { applyFromController } = await import("./program-recovery.mjs");
        try { await applyFromController(store, null, { progress }); }
        finally { progress.finish(); }
        app.quit(); return;
      }
      progress.finish();
    }
    const selection = await store.read();
    const selected = await store.build(selection.active);
    const installedHere = process.platform === "darwin" && isSelectedMacEntry(selection, process.execPath, app.getVersion());
    if (!installedHere && resolve(selected.executable) !== resolve(process.execPath)) {
      const { launchBuild } = await import("./program-recovery.mjs");
      await launchBuild(selected, store); app.quit(); return;
    }
  }
  const transactionId = process.env.CLEO_EVOLUTION_TRANSACTION;
  ipcMain.handle("cleo:program:healthy", async (event) => {
    const handoff = ["darwin", "win32"].includes(process.platform) && /^[a-f0-9-]{36}$/i.test(transactionId || "")
      ? await readJson(join(root, "handoffs", `${transactionId}.json`)).catch(() => null) : null;
    await store.exclusive(() => store.healthy(transactionId, { installedVersion: app.getVersion(), beforePrune: async () => {
      await waitForRestartController(handoff?.pid);
      if (process.platform === "darwin") {
        // A previous release's controller knows only the per-build executable.
        // After its first successful launch, publish the same release for the
        // next Dock launch. Never replace the running installed application.
        if (transactionId) {
          try {
            const ready = await store.read();
            const build = await store.build(ready.active);
            if (build.executable === process.execPath && ready.lastApplication?.id === transactionId) {
              const { prepareMacEntry } = await import("./macos-entry.mjs");
              const entry = await prepareMacEntry({ store, build });
              await entry?.finish();
            }
          } catch (error) { console.error("Cleo installation:", error.message); }
        }
        // Migrate legacy pins only if they point to a disposable bundle.
        try {
          const { repairMacDock } = await import("./macos-dock.mjs");
          await repairMacDock({ store });
        } catch (error) {
          console.error("Cleo Dock shortcut:", error.message);
        }
      }
    } }));
    if (process.platform === "win32") {
      // The Start Menu entry (Programs\Cleo) must carry the icon and version of the program that actually runs.
      const window = BrowserWindow.fromWebContents(event.sender);
      void import("./launcher-refresh.mjs")
        .then(async ({ refreshInstalledLauncher, configureLaunchShortcuts, configureRecoveryShortcut }) => {
          const { results } = await refreshInstalledLauncher({ store, log: (text) => console.error(text) });
          const launcher = await configureLaunchShortcuts({ results, root, shell, window,
            appData: app.getPath("appData"), desktop: app.getPath("desktop"), alpha: alphaChannel });
          await configureRecoveryShortcut({ store, shell, launcher, desktop: app.getPath("desktop"), alpha: alphaChannel });
        })
        .catch((error) => console.error("Launcher refresh:", error.message))
        .finally(() => app.emit("cleo:healthy", transactionId));
    } else app.emit("cleo:healthy", transactionId);
  });
  await import("./main.mjs");
}

// Electron emits ready after evaluating its ESM entry point. Do not await a path that waits for ready here.
void boot().catch(async (error) => {
  await app.whenReady();
  await dialog.showMessageBox({ type: "error", title: tr("bootstrap.cleo_could_not_start"),
    message: tr("bootstrap.use_the_independent_recovery_entry_point_to_switch_back_to_a_working_program"), detail: error.message });
  app.quit();
});
