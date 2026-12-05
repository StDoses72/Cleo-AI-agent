import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { countChecks, issueFrom, pullRequestFrom, repositorySlug } from "./github.mjs";
import { createSourceControl, runCommand } from "./source-control.mjs";

test("a remote names a repository only when it is on github.com", () => {
  for (const remote of [
    "https://github.com/acme/widget.git", "https://github.com/acme/widget", "https://github.com/acme/widget/",
    "https://someone@github.com/acme/widget.git", "git@github.com:acme/widget.git", "git@github.com:acme/widget",
    "ssh://git@github.com/acme/widget.git", "ssh://git@ssh.github.com:443/acme/widget.git", "git://github.com/acme/widget", "HTTPS://GitHub.com/acme/widget.git\n",
  ]) assert.equal(repositorySlug(remote), "acme/widget", remote);
  assert.equal(repositorySlug("git@github.com:acme/widget.js.git"), "acme/widget.js");
  for (const remote of ["", "https://gitlab.com/acme/widget.git", "git@github.example.com:acme/widget.git", "https://notgithub.com/acme/widget",
    "https://github.com.evil.test/acme/widget", "/srv/git/widget.git", "https://github.com/acme", "https://github.com/acme/widget/extra"]) {
    assert.equal(repositorySlug(remote), null, remote);
  }
});

test("checks are counted by outcome, and a check without one is still running", () => {
  assert.deepEqual(countChecks([{ conclusion: "SUCCESS" }, { conclusion: "skipped" }, { conclusion: "NEUTRAL" }, { state: "SUCCESS" },
    { conclusion: "FAILURE" }, { conclusion: "TIMED_OUT" }, { state: "ERROR" }, { conclusion: null }, { state: "PENDING" }, { state: "EXPECTED" }, null]),
  { passed: 4, failed: 3, pending: 4 });
  assert.deepEqual(countChecks(undefined), { passed: 0, failed: 0, pending: 0 });
});

const rollup = (...contexts) => ({ nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] });
const pullNode = (over = {}) => ({
  number: 7, title: "Desktop UI", state: "OPEN", isDraft: false, url: "https://github.com/acme/widget/pull/7",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", body: "Body", author: { login: "me" },
  headRefName: "feat/ui", baseRefName: "main", additions: 10, deletions: 2, changedFiles: 3, comments: { totalCount: 4 },
  labels: { nodes: [{ name: "ui", color: "c5def5" }] }, reviewDecision: "REVIEW_REQUIRED",
  reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "lin" } }, { requestedReviewer: { __typename: "Team", slug: "core" } }, { requestedReviewer: null }] },
  closingIssuesReferences: { nodes: [{ number: 3, repository: { nameWithOwner: "Acme/Widget" } }, { number: 9, repository: { nameWithOwner: "acme/other" } }] },
  commits: rollup({ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }, { conclusion: null }),
  ...over,
});

test("a pull request is read into what the list shows", () => {
  assert.deepEqual(pullRequestFrom(pullNode(), "acme/widget"), {
    number: 7, title: "Desktop UI", state: "open", draft: false, author: "me", branch: "feat/ui", base: "main",
    labels: [{ name: "ui", color: "c5def5" }], comments: 4, additions: 10, deletions: 2, changedFiles: 3,
    checks: { passed: 1, failed: 1, pending: 1 }, review: "review_required", reviewers: ["lin", "core"],
    // An issue of another repository is not one of this list's.
    closes: [3], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", url: "https://github.com/acme/widget/pull/7", body: "Body",
  });
  // A merged pull request read without its checks, by an account that no longer exists, in a repository that asks for no review.
  const merged = pullRequestFrom(pullNode({ state: "MERGED", author: null, reviewDecision: null, commits: undefined, body: null }), "acme/widget");
  assert.deepEqual([merged.state, merged.author, merged.review, merged.checks, merged.body], ["merged", "ghost", null, { passed: 0, failed: 0, pending: 0 }, ""]);
  assert.equal(pullRequestFrom(pullNode({ state: "CLOSED" }), "acme/widget").state, "closed");
});

const issueNode = (over = {}) => ({
  number: 3, title: "Crash on start", state: "OPEN", stateReason: null, url: "https://github.com/acme/widget/issues/3",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z", body: "Steps", author: { login: "qiao" },
  assignees: { nodes: [{ login: "me" }] }, comments: { totalCount: 2 }, labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
  closedByPullRequestsReferences: { nodes: [
    { number: 7, title: "Desktop UI", state: "OPEN", isDraft: true, repository: { nameWithOwner: "acme/widget" }, commits: rollup({ state: "PENDING" }) },
    { number: 8, title: "Elsewhere", state: "MERGED", isDraft: false, repository: { nameWithOwner: "fork/widget" } },
  ] },
  ...over,
});

test("an issue is read with the pull requests of its repository that close it", () => {
  assert.deepEqual(issueFrom(issueNode(), "acme/widget"), {
    number: 3, title: "Crash on start", state: "open", closedAs: null, author: "qiao", assignees: ["me"],
    labels: [{ name: "bug", color: "d73a4a" }], comments: 2,
    pullRequests: [{ number: 7, title: "Desktop UI", state: "open", draft: true, checks: { passed: 0, failed: 0, pending: 1 } }],
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z", url: "https://github.com/acme/widget/issues/3", body: "Steps",
  });
  const closedAs = (stateReason) => issueFrom(issueNode({ state: "CLOSED", stateReason }), "acme/widget").closedAs;
  assert.deepEqual(["COMPLETED", "NOT_PLANNED", "DUPLICATE", null, "SOMETHING_NEW"].map(closedAs), ["completed", "not_planned", "duplicate", null, null]);
  // A reopened issue carries a reason too, and it is not a reason for being closed.
  assert.equal(issueFrom(issueNode({ stateReason: "REOPENED" }), "acme/widget").closedAs, null);
});

/** A runner that answers `git` and `gh` from a table and records what was asked. */
function scripted(answers) {
  const calls = [];
  const run = async (file, args, options = {}) => {
    calls.push({ file, args, cwd: options.cwd });
    const answer = answers(file, args, options);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, handle: createSourceControl({ run }) };
}
const failure = (message, code) => Object.assign(new Error(message), { code });

test("each project folder is matched to its repository, and gh is asked who is reading", async () => {
  const [first, second, plain] = ["a", "b", "c"].map((name) => mkdtempSync(join(tmpdir(), `cleo-gh-${name}-`)));
  try {
    const { calls, handle } = scripted((file, args, { cwd }) => {
      if (file === "gh") return JSON.stringify({ data: { viewer: { login: "me" } } });
      if (args[0] === "config") return cwd === second ? "remote.origin.gh-resolved other\nremote.upstream.gh-resolved base" : failure("", 1);
      if (cwd === first) return "git@github.com:acme/widget.git";
      if (cwd === second) return args[2] === "upstream" ? "https://github.com/upstream/widget.git" : "https://github.com/me/widget.git";
      return failure("fatal: not a git repository", 128);
    });
    assert.deepEqual(await handle("githubRepositories", { roots: [first, second, plain, join(plain, "missing"), "relative"] }),
      { unavailable: null, viewer: "me", slugs: ["acme/widget", "upstream/widget", null, null, null] });
    // The folder that does not exist and the relative path never reach git.
    assert.deepEqual([...new Set(calls.filter((call) => call.file === "git").map((call) => call.cwd))].sort(), [first, second, plain].sort());
    assert.equal(calls.filter((call) => call.file === "gh").length, 1);
  } finally { for (const folder of [first, second, plain]) rmSync(folder, { recursive: true, force: true }); }
});

test("a repository chosen with gh repo set-default by name is the folder's repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "cleo-gh-default-"));
  try {
    const { handle } = scripted((file, args) => file === "gh" ? JSON.stringify({ data: { viewer: { login: "me" } } })
      : args[0] === "config" ? "remote.origin.gh-resolved parent/widget" : "https://github.com/me/widget.git");
    assert.deepEqual((await handle("githubRepositories", { roots: [root] })).slugs, ["parent/widget"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("without a repository on github.com gh is not asked at all", async () => {
  const root = mkdtempSync(join(tmpdir(), "cleo-gh-none-"));
  try {
    const { calls, handle } = scripted((file, args) => args[0] === "config" ? failure("", 1) : "https://gitlab.com/acme/widget.git");
    assert.deepEqual(await handle("githubRepositories", { roots: [root] }), { unavailable: null, viewer: null, slugs: [null] });
    assert.deepEqual(await handle("githubRepositories", {}), { unavailable: null, viewer: null, slugs: [] });
    assert.equal(calls.some((call) => call.file === "gh"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a missing or signed-out gh is reported as such; any other failure is an error", async () => {
  const root = mkdtempSync(join(tmpdir(), "cleo-gh-state-"));
  try {
    const withGh = (error) => scripted((file, args) => file === "gh" ? error : args[0] === "config" ? failure("", 1) : "git@github.com:acme/widget.git").handle;
    const answer = (unavailable) => ({ unavailable, viewer: null, slugs: ["acme/widget"] });
    assert.deepEqual(await withGh(failure("spawn gh ENOENT", "ENOENT"))("githubRepositories", { roots: [root] }), answer("not_installed"));
    assert.deepEqual(await withGh(failure("To get started with GitHub CLI, please run:  gh auth login", 4))("githubRepositories", { roots: [root] }), answer("signed_out"));
    assert.deepEqual(await withGh(failure("gh: Bad credentials (HTTP 401)", 1))("githubRepositories", { roots: [root] }), answer("signed_out"));
    await assert.rejects(withGh(failure("error connecting to api.github.com", 1))("githubRepositories", { roots: [root] }), /error connecting/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a list is every state in one read, with how many GitHub has of each", async () => {
  const { calls, handle } = scripted((file, args) => {
    assert.equal(file, "gh");
    const pulls = args.some((value) => value.includes("pullRequests(states: OPEN"));
    return JSON.stringify({ data: { repository: pulls ? {
      open: { totalCount: 1, nodes: [pullNode()] },
      merged: { totalCount: 130, nodes: [pullNode({ number: 6, state: "MERGED", commits: undefined })] },
      closed: { totalCount: 0, nodes: [] },
    } : {
      open: { totalCount: 19, nodes: [issueNode()] },
      closed: { totalCount: 98, nodes: [issueNode({ number: 2, state: "CLOSED", stateReason: "COMPLETED" }), null] },
    } } });
  });
  const pulls = await handle("githubPullRequests", { slug: "acme/widget" });
  assert.deepEqual(pulls.items.map((item) => [item.number, item.state]), [[7, "open"], [6, "merged"]]);
  assert.deepEqual(pulls.totals, { open: 1, merged: 130, closed: 0 });
  const issues = await handle("githubIssues", { slug: "acme/widget" });
  assert.deepEqual(issues.items.map((item) => [item.number, item.state, item.closedAs]), [[3, "open", null], [2, "closed", "completed"]]);
  assert.deepEqual(issues.totals, { open: 19, merged: 0, closed: 98 });
  // The repository travels as variables beside the query, never inside its text.
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 3), ["api", "graphql", "-f"]);
    assert.deepEqual(call.args.slice(4), ["-f", "owner=acme", "-f", "name=widget"]);
    assert.equal(call.args[3].includes("acme"), false);
  }
});

test("a list of something that is not a repository is refused before gh runs", async () => {
  const { calls, handle } = scripted(() => JSON.stringify({ data: { repository: null } }));
  for (const slug of ["", "acme", "acme/widget/extra", "acme/wid get", "-f/x=y", "$(id)/x", undefined]) {
    await assert.rejects(handle("githubPullRequests", { slug }), /Not a GitHub repository/, String(slug));
  }
  assert.equal(calls.length, 0);
  // A repository this account cannot see, and a failure gh reports itself.
  await assert.rejects(handle("githubIssues", { slug: "acme/widget" }), /no repository acme\/widget/);
  const failing = scripted(() => failure("gh: Could not resolve to a Repository with the name 'acme/widget'.", 1)).handle;
  await assert.rejects(failing("githubIssues", { slug: "acme/widget" }), /Could not resolve/);
});

test("a command can be given its own environment", async () => {
  assert.equal(await runCommand(process.execPath, ["-e", "process.stdout.write(process.env.CLEO_GH_TEST || 'unset')"],
    { env: { ...process.env, CLEO_GH_TEST: "found" } }), "found");
  assert.equal(await runCommand(process.execPath, ["-e", "process.stdout.write(process.env.CLEO_GH_TEST || 'unset')"]), "unset");
});
