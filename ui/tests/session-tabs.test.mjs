import assert from "node:assert/strict";
import test from "node:test";
import { closeTab, groupsOf, initialTabs, mergeTabs, moveTabs, selectedTab, syncTabs, worktreeParentPath } from "../src/session-tabs.ts";

const threads = new Map(["a", "b", "c", "d", "e"].map((id, i) => [id, { id, projectId: ["root", "other", "root", "tree", "tree"][i] }]));
const open = (tabs, id) => syncTabs(tabs, threads, id, threads.get(id)?.projectId ?? "root");
const start = (first, ...ids) => ids.reduce((tabs, id) =>
  open(moveTabs(tabs, [id], tabs.focus), id), open(initialTabs(), first));

test("navigation reuses one tab, including drafts, pinned sessions and split panes", () => {
  const tabs = start("a", "c");
  const next = open({ ...tabs, pinned: ["c"] }, "d");
  assert.deepEqual(next.panes[0].ids, ["a", "d"]);
  assert.deepEqual(next.pinned, []);
  assert.deepEqual(open(next, "a").panes[0].ids, ["a", "d"]);
  const split = moveTabs(next, ["d"], 1);
  const draft = open(split, "");
  assert.deepEqual(draft.panes.map(p => p.ids), [["a"], [""]]);
  assert.deepEqual(open(draft, "c").panes.map(p => p.ids), [["a"], ["c"]]);
  assert.equal(open(split, "a").focus, 0);
});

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

import { activate, dropInto, sessionLayout, single, putAt, openInDeck } from "../src/workspace-layout.ts";

test("drag replaces one slot or swaps two, keeping sessions and page identities separate", () => {
  const pageA = "@browser:a:t1", pageB = "@browser:b:t1";
  const tabs = start("a","b","c");
  const original = activate(single("a"),pageA);
  assert.deepEqual(original.ids,["a",pageA]);
  const paired = dropInto(original,pageB,"right");
  assert.deepEqual(paired.ids,["a",pageB]);
  const swapped = dropInto(paired,"a","right");
  assert.deepEqual(swapped.ids,[pageB,"a"]);
  assert.deepEqual(activate(swapped,pageA).ids,[pageA,"a"]);
  assert.deepEqual(activate(swapped,"b").ids,[pageB,"b"]);
  const both = dropInto(swapped,pageA,"right");
  const native = sessionLayout(tabs,both);
  assert.equal(selectedTab(native),"c");
  assert.deepEqual(native.panes[0].ids,tabs.panes[0].ids);
  assert.deepEqual(activate(both,"b").ids,[pageB,"b"]);
  const restored = sessionLayout(native,dropInto(activate(both,"b"),"c","left"));
  assert.deepEqual(restored.panes.map(p=>p.selected),["c","b"]);
  assert.deepEqual(restored.panes.flatMap(p=>p.ids).sort(),["a","b","c"]);
  assert.deepEqual(putAt(["root",pageA,"tree",pageB],pageB,"root",true),["root",pageB,pageA,"tree"]);
});

test("only explicit adds keep the current page, regardless of tab kind", () => {
  const groupDraft = openInDeck(open(start("a", "c"), "a"), single("a"), "");
  assert.deepEqual(groupDraft.tabs.panes[0].ids, ["", "c"]);
  const first = openInDeck(start("a"), single("a"), "@browser:one");
  assert.deepEqual(first.tabs.panes[0].ids, []);
  assert.equal(selectedTab(first.tabs), "a");
  assert.deepEqual(first.view.ids, ["@browser:one"]);
  const next = openInDeck(first.tabs, first.view, "@browser:two");
  assert.deepEqual(next.tabs.pages, ["@browser:two"]);
  const saved = openInDeck(next.tabs, next.view, "b", true);
  assert.deepEqual(saved.tabs.pages, ["@browser:two"]);
  assert.deepEqual(saved.tabs.panes[0].ids, ["b"]);
  const split = openInDeck(start("a"), single("a"), "@browser:three", true);
  assert.deepEqual(split.view.ids, ["a", "@browser:three"]);
  const changed = open(split.tabs, "c");
  assert.deepEqual(changed.pages, []);
  assert.deepEqual(changed.panes[0].ids, ["a", "c"]);
  const draft = openInDeck(split.tabs, split.view, "", true);
  assert.deepEqual(draft.tabs.panes[0].ids, ["a", ""]);
  assert.deepEqual(draft.tabs.pages, ["@browser:three"]);
});
