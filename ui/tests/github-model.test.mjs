import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { after } from "node:test";
import { createServer } from "vite";

const server = await createServer({ root: resolve(import.meta.dirname, ".."), configFile: false,
  server: { middlewareMode: true, hmr: false } });
after(() => server.close());
const { grouped, pullSection, pullSections, sorted } = await server.ssrLoadModule("/src/components/github/github-model.ts");

const pull = (over = {}) => ({ author: "me", draft: false, reviewers: [], review: null, checks: { passed: 2, failed: 0, pending: 0 }, ...over });

test("a pull request by someone else waits on the viewer only when their review is asked for", () => {
  assert.equal(pullSection(pull({ author: "other", reviewers: ["me", "third"] }), "me"), "review");
  assert.equal(pullSection(pull({ author: "other", reviewers: ["third"] }), "me"), "other");
  // Someone else's failing or approved pull request is still theirs to act on.
  assert.equal(pullSection(pull({ author: "other", checks: { passed: 0, failed: 3, pending: 0 } }), "me"), "other");
  assert.equal(pullSection(pull({ author: "other", review: "approved" }), "me"), "other");
  // A draft the viewer was asked to look at still asks for the look.
  assert.equal(pullSection(pull({ author: "other", draft: true, reviewers: ["me"] }), "me"), "review");
});

test("the viewer's own pull request goes under what happens next", () => {
  assert.equal(pullSection(pull({ draft: true, checks: { passed: 0, failed: 2, pending: 0 } }), "me"), "draft");
  assert.equal(pullSection(pull({ checks: { passed: 3, failed: 1, pending: 0 }, review: "approved" }), "me"), "action");
  assert.equal(pullSection(pull({ review: "changes_requested" }), "me"), "action");
  assert.equal(pullSection(pull({ review: "approved" }), "me"), "ready");
  // No review asked for and nothing running or failed: nothing stands in the way.
  assert.equal(pullSection(pull({ review: null }), "me"), "ready");
  assert.equal(pullSection(pull({ review: null, checks: { passed: 0, failed: 0, pending: 0 } }), "me"), "ready");
  assert.equal(pullSection(pull({ review: "approved", checks: { passed: 3, failed: 0, pending: 1 } }), "me"), "waiting");
  assert.equal(pullSection(pull({ review: "review_required" }), "me"), "waiting");
});

test("without a known viewer every pull request counts as their own", () => {
  assert.equal(pullSection(pull({ author: "other", reviewers: ["me"], review: "review_required" }), null), "waiting");
  assert.equal(pullSection(pull({ author: "other", review: "approved" }), null), "ready");
});

test("groups keep the given order of groups and the items' own order, empty groups included", () => {
  const items = [{ n: 1, k: "ready" }, { n: 2, k: "review" }, { n: 3, k: "ready" }];
  const groups = grouped(items, pullSections, (item) => item.k);
  assert.deepEqual(groups.map((group) => group.key), [...pullSections]);
  assert.deepEqual(groups.find((group) => group.key === "ready").items.map((item) => item.n), [1, 3]);
  assert.deepEqual(groups.find((group) => group.key === "draft").items, []);
});

test("a list is ordered by what changed last, what was opened last, or what is talked about most", () => {
  const items = [
    { number: 1, updatedAt: "2026-01-03T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", comments: 2 },
    { number: 2, updatedAt: "2026-01-02T00:00:00Z", createdAt: "2026-01-02T00:00:00Z", comments: 9 },
    { number: 3, updatedAt: "2026-01-02T00:00:00Z", createdAt: "2026-01-02T00:00:00Z", comments: 2 },
  ];
  const before = JSON.stringify(items);
  // Ties go to the higher number: the newer item.
  assert.deepEqual(sorted(items, "updated").map((item) => item.number), [1, 3, 2]);
  assert.deepEqual(sorted(items, "created").map((item) => item.number), [3, 2, 1]);
  assert.deepEqual(sorted(items, "comments").map((item) => item.number), [2, 3, 1]);
  assert.equal(JSON.stringify(items), before, "the list given was reordered");
});
