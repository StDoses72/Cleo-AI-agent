import assert from "node:assert/strict";
import test from "node:test";
import { closeTab, groupsOf, initialTabs, mergeTabs, moveTabs, selectedTab, syncTabs, worktreeParentPath } from "../src/session-tabs.ts";

const threads = new Map(["a", "b", "c", "d", "e"].map((id, i) => [id, { id, projectId: ["root", "other", "root", "tree", "tree"][i] }]));
const open = (tabs, id) => syncTabs(tabs, threads, id, threads.get(id)?.projectId ?? "root");
const start = (...ids) => ids.reduce(open, initialTabs());

test("project identity survives equal branch names, a folder move and pinning", () => {
  const tabs = start("a", "b", "c", "d");
  assert.deepEqual([...groupsOf(tabs.panes[0], tabs, threads)], [["root", ["a", "c"]], ["other", ["b"]], ["tree", ["d"]]]);
  const pinned = open({ ...tabs, pinned: ["c"] }, "d");
  assert.deepEqual(pinned.panes[0].ids, ["c", "a", "b", "d"]);
  const changed = new Map(threads).set("a", { id: "a", projectId: "other" });
  assert.deepEqual([...groupsOf(pinned.panes[0], pinned, changed).values()], [["c"], ["a", "b"], ["d"]]);
  assert.equal(worktreeParentPath({ path: "C:\\src\\.cleo\\worktrees\\docs" }), "C:/src");
  assert.equal(worktreeParentPath({ path: "/a/repo", branch: "feature" }), null);
});

test("focus stays unique across a split, group drag, merge and closing the last tab", () => {
  let tabs = moveTabs(start("a", "c", "d", "e"), ["d", "e"], 1);
  assert.deepEqual(tabs.panes.map(p => p.selected), ["c", "e"]);
  tabs = open(tabs, "a");
  assert.equal(tabs.focus, 0);
  tabs = moveTabs(tabs, ["a"], 1);
  assert.deepEqual(tabs.panes.map(p => p.selected), ["c", "a"]);
  tabs = mergeTabs(tabs);
  assert.equal(selectedTab(tabs), "a");
  assert.deepEqual(tabs.panes[0].ids, ["c", "d", "e", "a"]);
  for (const id of ["c", "d", "a", "e"]) tabs = closeTab(tabs, id);
  assert.equal(tabs.panes.length, 1);
  assert.equal(selectedTab(tabs), "");
});

test("archiving a project drops its pane, not the draft or the other session", () => {
  const tabs = open(moveTabs(start("a", "b"), ["b"], 1), "");
  assert.deepEqual(tabs.panes.map(p => p.selected), ["a", ""]);
  const kept = syncTabs(tabs, new Map(threads).set("b", threads.get("b")), "a", "root");
  assert.deepEqual(kept.panes.map(p => p.selected), ["a", ""]);
  const saved = open(open(kept, ""), "c");
  assert.deepEqual(saved.panes.map(p => p.selected), ["a", "c"]);
  const archived = syncTabs(saved, new Map([["a", threads.get("a")]]), "a", "root");
  assert.deepEqual(archived.panes.map(p => p.ids), [["a"]]);
  assert.equal(archived.focus, 0);
});

test("moving a lone tab never creates a duplicate or an empty pane", () => {
  const tabs = moveTabs(start("a"), ["a"], 1);
  assert.deepEqual(tabs.panes.map(p => p.ids), [["a"]]);
  const next = moveTabs(tabs, ["b"], 1);
  assert.deepEqual(next.panes.map(p => p.ids), [["a"], ["b"]]);
  assert.deepEqual(open(next, "b"), next);
  assert.equal(closeTab(next, "a").focus, 0);
});
