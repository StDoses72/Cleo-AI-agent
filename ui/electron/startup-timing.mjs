import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { uptime } from "node:os";

// Points of one launch, in ms since the main process started (#183):
// windowCreated, runtimeChecked, backendStarted, backendReady (the backend's first reply),
// workspaceLoaded (the first load_workspace result) and inputReady (the renderer shows the
// workspace and its composer). pageLoaded (the window's page finished loading) and
// interfaceStarted (its loading screen or workspace reported itself) tell a blank window apart
// from one that is still waiting for the backend (#195).
export const STARTUP_MARKS = [
  "windowCreated", "pageLoaded", "interfaceStarted", "runtimeChecked", "backendStarted", "backendReady",
  "workspaceLoaded", "inputReady",
];
// What the loading screen says it waits on, from the marks reached so far.
const STAGES = [
  ["runtimeChecked", "runtime"], ["backendReady", "backend"], ["workspaceLoaded", "workspace"],
  ["inputReady", "interface"],
];
const KEEP = 200;

/**
 * Purpose: Time one launch of Cleo and keep the record beside earlier ones.
 * Input: where the records go (JSON lines) and, for tests, the clocks. Output: `state()` for the
 * loading screen; one record appended when the composer is ready. A launch counts as the first
 * since the system started when no earlier record has the same boot time (within a minute).
 */
export class StartupTimeline {
  constructor({ path, now = () => performance.now(), clock = () => Date.now(), systemUptime = uptime, version = "" } = {}) {
    this.path = path;
    this.now = now;
    this.clock = clock;
    this.version = version;
    // Some sandboxes refuse the uptime query (uv_uptime EPERM): the launch goes on and its
    // first-since-boot class is left unknown.
    try {
      this.bootAt = Math.round(clock() - systemUptime() * 1000);
    } catch {
      this.bootAt = null;
    }
    this.marks = {};
    this.stageSince = now();
    this.stage = "runtime";
    this.attempts = 1;
    this.saved = false;
  }

  mark(name) {
    if (name in this.marks) return;
    this.marks[name] = Math.round(this.now());
    const stage = STAGES.find(([mark]) => !(mark in this.marks))?.[1] ?? "ready";
    if (stage !== this.stage) {
      this.stage = stage;
      this.stageSince = this.now();
    }
    if (name === "inputReady") this.save();
  }

  /** Purpose: Record why the window could not show the workspace (#195).
   * Input: reason ("load-failed", "interface-not-started", "unresponsive", "renderer-gone",
   * "quit-before-ready") and detail. Output: before the composer was ready, the launch's record
   * with that outcome; afterwards a record of its own; null when the launch was already recorded
   * as quit-before-ready or nothing could be written. */
  failed(reason, detail = null) {
    const extra = detail ? { detail: String(detail).slice(0, 500) } : {};
    if (!this.saved) return this.save({ outcome: reason, ...extra });
    if (reason === "quit-before-ready") return null;
    return this.append({ kind: "window", at: new Date(this.clock()).toISOString(), version: this.version,
      bootAt: this.bootAt, sinceStartMs: Math.round(this.now()), outcome: reason, ...extra });
  }

  /** Purpose: Record that Cleo was opened again while it runs (a shortcut, the dock, #195).
   * Input: the window's state then and whether it was shown. Output: the record, or null. */
  activation(window, shown) {
    return this.append({ kind: "activation", at: new Date(this.clock()).toISOString(), version: this.version,
      bootAt: this.bootAt, sinceStartMs: Math.round(this.now()), shown, window, marks: { ...this.marks } });
  }

  /** A retry from the loading screen: the backend restarts and the workspace loads again. */
  retried() {
    this.attempts += 1;
    for (const name of ["backendStarted", "backendReady", "workspaceLoaded"]) delete this.marks[name];
    this.stage = "backend";
    this.stageSince = this.now();
  }

  state() {
    return {
      stage: this.stage,
      stageMs: Math.round(this.now() - this.stageSince),
      elapsedMs: Math.round(this.now()),
      attempts: this.attempts,
      marks: { ...this.marks },
    };
  }

  previous() {
    if (!this.path || !existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8").split("\n").filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }

  /** The launch's one record: "ready" at the composer; otherwise where it stopped (`stalled`, or
   * "quit-before-ready" when Cleo closes first). */
  save({ outcome = "ready", ...extra } = {}) {
    if (this.saved || !this.path) return null;
    this.saved = true;
    const earlier = this.read();
    return this.append({
      at: new Date(this.clock()).toISOString(),
      version: this.version,
      bootAt: this.bootAt,
      firstSinceBoot: this.bootAt === null ? null
        : !earlier.some(entry => typeof entry.bootAt === "number" && Math.abs(entry.bootAt - this.bootAt) < 60_000),
      attempts: this.attempts,
      outcome,
      ...extra,
      marks: { ...this.marks },
    }, earlier);
  }

  read() {
    try { return this.previous(); } catch { return []; }
  }

  append(record, earlier = null) {
    if (!this.path) return null;
    try {
      earlier ??= this.previous();
      mkdirSync(dirname(this.path), { recursive: true });
      if (earlier.length >= KEEP) {
        writeFileSync(this.path, [...earlier.slice(-(KEEP - 1)), record].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      } else {
        appendFileSync(this.path, JSON.stringify(record) + "\n");
      }
      return record;
    } catch {
      // Timing is diagnostic: a read-only or full disk must not affect the launch.
      return null;
    }
  }
}

/**
 * Purpose: The loading screen's "restart backend and retry" (#183, #162).
 * Input: the launch timeline, the backend bridge and the runtime chosen so far (for a packaged
 * app, the one the launch check is still examining). Output: the launch state. While the runtime
 * check is still running the backend starts now with that runtime instead of waiting for the
 * check (which goes on and can still switch runtimes); otherwise the backend process restarts,
 * and the window's next request starts it again. After the composer was shown it does nothing.
 */
export async function retryStartup({ startup, backend, runtime = null }) {
  if (startup.marks.inputReady) return startup.state();
  startup.retried();
  if (backend.preparing) {
    if (runtime) backend.runtime = runtime;
    backend.preparing = null;
    startup.mark("runtimeChecked");
    backend.start();
  } else {
    await backend.restart();
  }
  return startup.state();
}
