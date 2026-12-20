import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { after } from "node:test";
import { createServer } from "vite";

const server = await createServer({ root: resolve(import.meta.dirname, ".."), configFile: false,
  server: { middlewareMode: true, hmr: false } });
after(() => server.close());
// The demo workflow keeps polling until opened. Clear its pending timer at teardown.
const timers = new Set();
globalThis.window = { setTimeout(callback) {
  const timer = setTimeout(() => { timers.delete(timer); callback(); }, 0);
  timers.add(timer);
  return timer;
} };
after(() => timers.forEach(timer => clearTimeout(timer)));
const { MockCleoClient } = await server.ssrLoadModule("/src/services/mockCleoClient.ts");

test("a workflow archives with its nodes and returns with its original history", async () => {
  const client = new MockCleoClient();
  const id = "workflow-finished";
  const before = await client.loadWorkspace();
  const children = before.threads.filter(thread => thread.parentId === id);
  assert.ok(children.length);
  const hidden = await client.archiveThread(id);
  assert.ok(!hidden.threads.some(thread => thread.id === id || thread.parentId === id));
  assert.ok(!(await client.loadWorkspace()).threads.some(thread => thread.parentId === id));
  const list = await client.listArchived();
  assert.deepEqual(list.threads.map(item => item.id), [id]);
  assert.equal(list.threads[0].archivedAt, "2026-01-01T00:00:01.000Z");
  const restored = await client.unarchiveThread(id);
  assert.deepEqual(restored.threads.filter(thread => thread.parentId === id), children);
  assert.deepEqual(restored.threads.find(thread => thread.id === id), before.threads.find(thread => thread.id === id));
  await assert.rejects(client.archiveProject("orbit-notes"), /运行/);
  assert.deepEqual(await client.listArchived(), { projects: [], threads: [] });
  const delegates = (await client.loadWorkspace()).threads.filter(thread => thread.parentId === "desktop-ui");
  assert.ok(delegates.length);
  const delegated = await client.archiveThread("desktop-ui");
  assert.ok(!delegated.threads.some(thread => thread.parentId === "desktop-ui"));
  assert.deepEqual((await client.unarchiveThread("desktop-ui")).threads.filter(thread => thread.parentId === "desktop-ui"), delegates);
  const archived = await client.archiveProject("cleo-agent");
  assert.ok(!archived.projects.some(item => item.id === "cleo-agent"));
  assert.ok(!archived.threads.some(item => item.projectId === "cleo-agent"));
  assert.deepEqual((await client.listArchived()).projects.map(item => item.id), ["cleo-agent"]);
  assert.ok((await client.unarchiveProject("cleo-agent")).threads.some(item => item.id === "desktop-ui"));
});

test("the IPC client sends the archive registry names and parameter keys", async () => {
  const { IpcCleoClient } = await server.ssrLoadModule("/src/services/ipcCleoClient.ts");
  const requests = [];
  window.cleoDesktop = { request: async (...args) => { requests.push(args); } };
  const client = new IpcCleoClient();
  await client.archiveThread("task");
  await client.unarchiveThread("task");
  await client.archiveProject("chat:demo");
  await client.unarchiveProject("chat:demo");
  await client.listArchived();
  assert.deepEqual(requests, [
    ["archive_thread", { thread_id: "task" }],
    ["unarchive_thread", { thread_id: "task" }],
    ["archive_project", { project_id_value: "chat:demo" }],
    ["unarchive_project", { project_id_value: "chat:demo" }],
    ["list_archived"],
  ]);
});
