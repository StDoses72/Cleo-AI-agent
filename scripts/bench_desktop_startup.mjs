// Time a launch from the main process's start through the runtime check to a usable workspace,
// then the first message, for one checkout (#183). No window is opened and no model is called.
//
// The checkout's own BackendBridge runs its backend the way its main process orders the launch:
//   wait     the runtime check (two Python processes, as a packaged app runs them) ends before
//            the backend starts: every launch before #183's checked-runtime record
//   checked  a runtime checked by an earlier launch: the backend starts at once and the same
//            check runs alongside
// Points, in ms from the start: runtimeChecked, backendReady (first reply), workspaceLoaded
// (load_workspace and get_runtime_catalog both answered, which is what the loading screen waits
// for before it shows the composer: a proxy for "input ready"), then a new Codex task with the
// window's permissions and its first message (firstHarnessEvent: the first thing Codex sends
// back; with a CODEX_HOME that is not signed in it is the error of the model request, after
// Codex accepted the turn).
//
// Usage: node scripts/bench_desktop_startup.mjs <checkout> <wait|checked> <runtime python> <dir>
//   <runtime python>  a Cleo runtime's python (with cleo installed), used for the check
//   <dir>             a fresh directory for CLEO_HOME, CODEX_HOME and the workspace
// Prints one JSON line.
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const [checkout, mode, runtimePython, dir] = process.argv.slice(2);
const execute = promisify(execFile);
const started = performance.now();
const at = () => Math.round(performance.now() - started);
const points = {};
const home = join(dir, "cleo");
const work = join(dir, "work");
for (const path of [home, work, join(dir, "codex")]) mkdirSync(path, { recursive: true });
process.env.CLEO_HOME = home;
process.env.CLEO_CONFIG_PATH = join(home, "config", "cleo.json");
process.env.CLEO_HARNESSES_CONFIG_PATH = join(home, "config", "harnesses.json");
process.env.CODEX_HOME = join(dir, "codex");
// The backend runs the checkout's code (its root comes first on the path) with this interpreter.
process.env.CLEO_PYTHON = process.env.BENCH_BACKEND_PYTHON || runtimePython;
mkdirSync(join(home, "config"), { recursive: true });
writeFileSync(process.env.CLEO_CONFIG_PATH, JSON.stringify({ active_profiles: { agent: "default" }, profiles: {
  agents: { default: { provider: "openai", model: "test", api_key: "test" } },
  directories: { default: { root_dir: work } } } }));
writeFileSync(process.env.CLEO_HARNESSES_CONFIG_PATH, JSON.stringify({ default_provider: "codex", providers: {
  codex: { type: "codex_sdk", model: "gpt-5.6-luna", options: { approval_mode: "deny_all", sandbox: "read-only" } } } }));

const { BackendBridge } = await import(pathToFileURL(join(checkout, "ui/electron/backend.mjs")).href);
const backend = new BackendBridge({ app: { isPackaged: false }, here: join(checkout, "ui/electron") });
backend.runtimePaths = () => ({ backendRoot: checkout, cleoHome: home });
backend.prepareHome = () => {};
backend.runtimePath = () => process.env.PATH;
let replied = false;
const request = backend.request.bind(backend);

// The same two checks a packaged launch runs before trusting its runtime.
const check = (async () => {
  await execute(runtimePython, ["-I", "-c", "from cleo.desktop.server import main"], { timeout: 60_000 });
  await execute(runtimePython, ["-I", "-c",
    "import json; from cleo.desktop.dependencies import validate_codex_runtime; print(json.dumps(validate_codex_runtime()))"],
  { timeout: 60_000 });
  points.runtimeChecked = at();
})();
if (mode === "wait") backend.preparing = check.finally(() => { backend.preparing = null; });
else void check;
if (mode !== "wait") backend.start();

const first = (promise) => promise.then((value) => {
  if (!replied) { replied = true; points.backendReady = at(); }
  return value;
});
await Promise.all([first(request("load_workspace")), first(request("get_runtime_catalog"))]);
points.workspaceLoaded = at();
await check;

const createdAt = at();
const thread = await request("create_thread", {
  space: "productivity", project_id_value: "productivity:work", project_path: work,
  provider: "codex", access: "workspace-write", approval: "user",
});
points.createThread = at() - createdAt;
let firstHarness = null;
await request("stream_turn", { thread_id: thread.id, prompt: "Reply with the single word OK.", attachments: [] },
  (event) => {
    if (firstHarness === null && ["upsert-item", "error", "approval-request"].includes(event.type)
        && event.item?.role !== "user") firstHarness = at();
  }).catch(() => {});
points.firstHarnessEvent = firstHarness;
points.firstMessageFromWorkspace = firstHarness === null ? null : firstHarness - points.workspaceLoaded;
points.firstMessageFromClick = firstHarness === null ? null : firstHarness - createdAt;
await backend.shutdown();
console.log(JSON.stringify({ mode, ...points }));
