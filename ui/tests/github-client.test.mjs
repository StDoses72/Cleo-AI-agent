import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { after } from "node:test";
import { createServer } from "vite";

const server = await createServer({ root: resolve(import.meta.dirname, ".."), configFile: false,
  server: { middlewareMode: true, hmr: false } });
after(() => server.close());
const { IpcGitHubClient } = await server.ssrLoadModule("/src/services/ipcGitHub.ts");

// The renderer's own storage, as far as the client uses it.
const stored = new Map();
globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, String(value)); } };

const project = (id, path) => ({ id, name: id.toUpperCase(), path });

test("projects are matched to repositories by folder, one repository once", async () => {
  const asked = [];
  const client = new IpcGitHubClient(async (op, params) => {
    asked.push([op, params]);
    return { unavailable: null, viewer: "me", slugs: ["acme/widget", null, "Acme/Widget", "acme/other"] };
  });
  const projects = [project("a", "/work/a"), project("chat", ""), project("b", "/work/b"), project("c", "/work/c"), project("d", "/work/d")];
  // A project without a folder is not asked about; the answers line up with the ones that were.
  assert.deepEqual(await client.repositories(projects, "d"), { unavailable: null, viewer: "me", repositories: [
    { slug: "acme/widget", projectId: "a", projectName: "A" }, { slug: "acme/other", projectId: "d", projectName: "D" }] });
  assert.deepEqual(asked, [["githubRepositories", { roots: ["/work/a", "/work/b", "/work/c", "/work/d"] }]]);
  // Two checkouts of one repository: the one on screen is the project a task starts in, and the order stays.
  assert.deepEqual((await client.repositories(projects, "c")).repositories, [
    { slug: "acme/widget", projectId: "c", projectName: "C" }, { slug: "acme/other", projectId: "d", projectName: "D" }]);
});

test("why GitHub cannot be read passes through with no repository lost", async () => {
  const client = new IpcGitHubClient(async () => ({ unavailable: "signed_out", viewer: null, slugs: ["acme/widget"] }));
  assert.deepEqual(await client.repositories([project("a", "/work/a")], "a"),
    { unavailable: "signed_out", viewer: null, repositories: [{ slug: "acme/widget", projectId: "a", projectName: "A" }] });
});

test("an issue carries the conversation recorded for it on this device", async () => {
  stored.clear();
  const listing = { items: [{ number: 3, title: "Crash" }, { number: 4, title: "Typo" }], totals: { open: 2, merged: 0, closed: 0 } };
  const client = new IpcGitHubClient(async (op, params) => {
    assert.deepEqual([op, params], ["githubIssues", { slug: "Acme/Widget" }]);
    return listing;
  });
  assert.deepEqual((await client.issues("Acme/Widget")).items.map((issue) => issue.taskThreadId), [null, null]);
  await client.linkTask("acme/widget", 3, "thread-1");
  await client.linkTask("acme/other", 4, "thread-2");
  // The repository's name is the same whatever its case; another repository's issue 4 is another issue.
  const read = await client.issues("Acme/Widget");
  assert.deepEqual(read.items.map((issue) => [issue.number, issue.taskThreadId]), [[3, "thread-1"], [4, null]]);
  assert.deepEqual(read.totals, listing.totals);
  // A newer task for the same issue takes its place; what else is stored stays.
  await client.linkTask("Acme/Widget", 3, "thread-3");
  assert.deepEqual(JSON.parse(stored.get("cleo-github-issue-tasks")), { "acme/widget#3": "thread-3", "acme/other#4": "thread-2" });
});

test("storage that cannot be read or written leaves the lists working", async () => {
  stored.clear();
  stored.set("cleo-github-issue-tasks", "{not json");
  const client = new IpcGitHubClient(async () => ({ items: [{ number: 3 }], totals: { open: 1, merged: 0, closed: 0 } }));
  assert.deepEqual((await client.issues("acme/widget")).items, [{ number: 3, taskThreadId: null }]);
  stored.set("cleo-github-issue-tasks", JSON.stringify({ "acme/widget#3": 7, "acme/widget#4": "thread-4" }));
  assert.deepEqual((await client.issues("acme/widget")).items, [{ number: 3, taskThreadId: null }]);
  const setItem = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => { throw new Error("quota"); };
  try { await client.linkTask("acme/widget", 3, "thread-1"); } finally { globalThis.localStorage.setItem = setItem; }
});
