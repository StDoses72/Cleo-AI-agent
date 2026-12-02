import { t as tr } from "./i18n.mjs";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { bundledPython } from "./platform.mjs";
import { findInstalledRuntime } from "./online-runtime.mjs";

const execute = promisify(execFile);

export function readDependencyState(root) {
  try {
    const value = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return {};
    throw error;
  }
}

export function selectRuntime(root, resourcesPath) {
  const state = readDependencyState(root);
  const candidate = typeof state.active === "string" && /^[a-f0-9]{32}$/.test(state.active)
    ? join(root, state.active) : null;
  const valid = candidate && existsSync(candidate)
    && dirname(realpathSync(candidate)) === realpathSync(root)
    && existsSync(managedPython(candidate))
    && existsSync(join(candidate, "browser", "package.json"));
  const resources = valid ? candidate : resourcesPath;
  const browserRoot = join(resources, "browser");
  return {
    python: valid ? managedPython(resources) : bundledPython(resources), browserRoot,
    current: valid ? state.active : null,
  };
}

export function managedPython(snapshot) {
  return join(snapshot, "python", process.platform === "win32" ? "Scripts/python.exe" : "bin/python3");
}

export class DependencyUpdater {
  constructor({ app, resourcesPath, cleoHome, onState = () => {} }) {
    this.app = app;
    this.resourcesPath = resourcesPath;
    this.cleoHome = cleoHome;
    this.baseResources = resourcesPath;
    const key = createHash("sha256").update(resolve(resourcesPath || ".")).digest("hex").slice(0, 24);
    const version = createHash("sha256").update(app.getVersion()).digest("hex").slice(0, 24);
    this.installationRoot = join(cleoHome, "runtimes", key);
    this.root = join(this.installationRoot, version);
    this.onState = onState;
    this.child = null;
    this.runtime = null;
    this.checking = null;
    this.closed = false;
    this.checkTimer = null;
  }

  /**
   * Purpose: The runtime a previous launch checked, so this launch need not wait for the check
   * (two Python processes before the backend may start, #183). Output: the runtime, with its Codex
   * binary, when the same runtime is selected and its files are still there; otherwise null.
   */
  checkedRuntime() {
    if (!this.app.isPackaged || process.env.CLEO_PYTHON || process.env.CLEO_DESKTOP_MOCK === "1") return null;
    try {
      const saved = JSON.parse(readFileSync(join(this.root, "checked-runtime.json"), "utf8"));
      const runtime = selectRuntime(this.root, findInstalledRuntime(this.resourcesPath, this.cleoHome));
      if (saved.current !== runtime.current || saved.python !== runtime.python
          || typeof saved.codexBin !== "string" || !existsSync(saved.codexBin) || !existsSync(runtime.python)) return null;
      return { ...runtime, codexBin: saved.codexBin };
    } catch {
      return null;
    }
  }

  async prepare() {
    if (!this.app.isPackaged || process.env.CLEO_PYTHON || process.env.CLEO_DESKTOP_MOCK === "1") return null;
    this.baseResources = findInstalledRuntime(this.resourcesPath, this.cleoHome);
    this.runtime = selectRuntime(this.root, this.baseResources);
    const record = join(this.root, "checked-runtime.json");
    if (this.runtime.current) {
      try {
        await execute(this.runtime.python, ["-I", "-c", "from cleo.desktop.server import main"], {
          timeout: 60_000, windowsHide: true,
        });
        await this.resolveCodexBinary();
      } catch (error) {
        await rm(record, { force: true });
        const state = { ...readDependencyState(this.root), active: null, phase: "error", error: tr("dependencies.dependency_startup_checks_failed_restored_the_version_bundled_with_the_application_va", { p0: error.message }) };
        await writeFile(join(this.root, "state.json"), JSON.stringify(state));
        this.runtime = selectRuntime(this.root, this.baseResources);
      }
    }
    if (!this.runtime.codexBin) await this.resolveCodexBinary();
    await mkdir(this.root, { recursive: true });
    await writeFile(record, JSON.stringify({
      current: this.runtime.current, python: this.runtime.python, codexBin: this.runtime.codexBin,
    }));
    this.publish();
    return this.runtime;
  }

  async resolveCodexBinary() {
    const { stdout } = await execute(this.runtime.python, ["-I", "-c",
      "import json; from cleo.desktop.dependencies import validate_codex_runtime; print(json.dumps(validate_codex_runtime()))"],
    { timeout: 60_000, windowsHide: true });
    this.runtime.codexBin = JSON.parse(stdout);
  }

  startAutomaticChecks() {
    if (this.closed || this.checkTimer !== null) return;
    void this.check();
    this.checkTimer = setInterval(() => void this.check(), 24 * 60 * 60 * 1000);
  }

  publish() {
    try {
      const state = readDependencyState(this.root);
      this.onState({
        phase: state.phase === "ready" && state.active === this.runtime?.current ? "up-to-date" : state.phase || "idle",
        error: state.error || null,
      });
    } catch (error) {
      this.onState({ phase: "error", error: error.message });
    }
  }

  check() {
    if (!this.runtime || this.closed) return Promise.resolve();
    if (!this.checking) {
      this.checking = this.checkInternal()
        .catch((error) => this.onState({ phase: "error", error: error.message }))
        .finally(() => { this.checking = null; });
    }
    return this.checking;
  }

  async checkInternal() {
    await mkdir(this.root, { recursive: true });
    // Other versions retain their runtime snapshots so explicit rollback remains reproducible.
    if (this.closed) return;
    const args = ["-I", "-m", "cleo.desktop.dependencies", "--root", this.root,
      "--python-root", join(this.baseResources, "python"),
      "--browser-root", join(this.baseResources, "browser")];
    if (this.runtime.current) args.push("--current", this.runtime.current);
    this.onState({ phase: "checking", error: null });
    await new Promise((done) => {
      const child = spawn(bundledPython(this.baseResources), args, {
        windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"],
      });
      this.child = child;
      let detail = "";
      child.stderr.on("data", (chunk) => { detail = `${detail}${chunk}`.slice(-3000); });
      const timer = setInterval(() => this.publish(), 1000);
      child.once("error", (error) => { detail = error.message; });
      child.once("close", (code) => {
        clearInterval(timer);
        this.child = null;
        this.publish();
        if (code !== 0) this.onState({ phase: "error", error: detail || tr("dependencies.dependency_update_interrupted_the_running_version_is_unaffected") });
        done();
      });
    });
  }

  async close() {
    this.closed = true;
    clearInterval(this.checkTimer);
    this.checkTimer = null;
    const child = this.child;
    if (!child) return;
    if (process.platform === "win32") {
      try {
        await execute("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
      } catch (error) {
        if (this.child === child) throw error;
      }
    } else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }
}
