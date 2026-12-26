import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkedRelativePath, createSourceControl, diffHeaderPaths, patchFilePaths, runCommand, slugify } from "./source-control.mjs";

async function repository() {
  const root = mkdtempSync(join(tmpdir(), "cleo-git-"));
  const git = (...args) => runCommand("git", args, { cwd: root });
  await git("init", "--initial-branch=main");
  await git("config", "user.email", "cleo@example.test");
  await git("config", "user.name", "Cleo Test");
  await git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "app.txt"), "one\n");
  await git("add", "app.txt");
  await git("commit", "-m", "initial");
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("paths outside the repository are refused", () => {
  const root = tmpdir();
  assert.throws(() => checkedRelativePath(root, "../secret"), /outside/);
  assert.throws(() => checkedRelativePath(root, "C:/Windows/system.ini"), /outside/);
  assert.throws(() => checkedRelativePath(root, ""), /outside/);
  assert.equal(checkedRelativePath(root, "src\\app.ts").relativePath, "src/app.ts");
});

test("slugs are branch safe", () => {
  assert.equal(slugify("Fix the login bug!"), "fix-the-login-bug");
  assert.equal(slugify("修复登录"), "task");
});

test("revert restores a tracked file and deletes an untracked one", async () => {
  const repo = await repository();
  try {
    const handle = createSourceControl();
    writeFileSync(join(repo.root, "app.txt"), "two\n");
    writeFileSync(join(repo.root, "new.txt"), "new\n");
    assert.deepEqual(await handle("revertFile", { root: repo.root, path: "app.txt" }), { path: "app.txt", action: "restored" });
    assert.equal(readFileSync(join(repo.root, "app.txt"), "utf8").replace(/\r\n/g, "\n"), "one\n");
    assert.deepEqual(await handle("revertFile", { root: repo.root, path: "new.txt" }), { path: "new.txt", action: "deleted" });
    assert.equal(existsSync(join(repo.root, "new.txt")), false);
    await assert.rejects(handle("revertFile", { root: repo.root, path: "../escape.txt" }), /outside/);
  } finally { repo.cleanup(); }
});

test("a git that cannot read HEAD or the index never leads to deleting a tracked file", async () => {
  const repo = await repository();
  try {
    writeFileSync(join(repo.root, "app.txt"), "edited\n");
    writeFileSync(join(repo.root, "added.txt"), "staged\n");
    await repo.git("add", "added.txt");
    // A committed file when HEAD cannot be read; a staged file when the index cannot be read.
    for (const [broken, path] of [["ls-tree", "app.txt"], ["rev-parse --verify --quiet HEAD^{commit}", "app.txt"], ["rev-parse --verify --quiet HEAD", "app.txt"], ["ls-files", "added.txt"]]) {
      const handle = createSourceControl({ run: (file, args, options) => args.join(" ").includes(broken)
        ? Promise.reject(Object.assign(new Error(`fatal: unable to read (${broken})`), { code: 128 }))
        : runCommand(file, args, options) });
      await assert.rejects(handle("revertFile", { root: repo.root, path }), /unable to read/);
      assert.equal(existsSync(join(repo.root, path)), true, `${broken} failure must not delete ${path}`);
    }
    // HEAD names a commit whose object git cannot read (here: removed from the object store). The
    // branch still exists, so this is not an unborn repository and nothing may be deleted.
    const commit = await repo.git("rev-parse", "HEAD");
    const object = join(repo.root, ".git", "objects", commit.slice(0, 2), commit.slice(2));
    chmodSync(object, 0o666);
    rmSync(object);
    await assert.rejects(createSourceControl()("revertFile", { root: repo.root, path: "app.txt" }), /HEAD/);
    assert.equal(existsSync(join(repo.root, "app.txt")), true, "an unreadable HEAD commit must not delete app.txt");
    // In a repository with no commit yet, a new file is still reverted by removing it.
    const fresh = mkdtempSync(join(tmpdir(), "cleo-unborn-"));
    try {
      await runCommand("git", ["init", "--initial-branch=main"], { cwd: fresh });
      writeFileSync(join(fresh, "first.txt"), "first\n");
      assert.deepEqual(await createSourceControl()("revertFile", { root: fresh, path: "first.txt" }), { path: "first.txt", action: "deleted" });
    } finally { rmSync(fresh, { recursive: true, force: true }); }
  } finally { repo.cleanup(); }
});

test("revert restores a staged deletion and drops a staged new file", async () => {
  const repo = await repository();
  try {
    const handle = createSourceControl();
    await repo.git("rm", "--quiet", "app.txt");
    writeFileSync(join(repo.root, "added.txt"), "added\n");
    await repo.git("add", "added.txt");
    assert.deepEqual(await handle("revertFile", { root: repo.root, path: "app.txt" }), { path: "app.txt", action: "restored" });
    assert.equal(readFileSync(join(repo.root, "app.txt"), "utf8").replace(/\r\n/g, "\n"), "one\n");
    assert.deepEqual(await handle("revertFile", { root: repo.root, path: "added.txt" }), { path: "added.txt", action: "deleted" });
    assert.equal(existsSync(join(repo.root, "added.txt")), false);
    assert.equal(await repo.git("status", "--porcelain"), "");
  } finally { repo.cleanup(); }
});

test("status, commit and worktree work against a real repository", async () => {
  const repo = await repository();
  try {
    const handle = createSourceControl();
    writeFileSync(join(repo.root, "app.txt"), "changed\n");
    writeFileSync(join(repo.root, "user-notes.txt"), "not part of the task\n");
    const before = await handle("status", { root: repo.root });
    assert.equal(before.repository, true);
    assert.equal(before.branch, "main");
    assert.equal(before.changedFiles, 2);
    await assert.rejects(handle("commit", { root: repo.root, message: "  ", paths: ["app.txt"] }), /commit message/);
    await assert.rejects(handle("commit", { root: repo.root, message: "Change app", paths: [] }), /no changed files/);
    const { sha, files } = await handle("commit", { root: repo.root, message: "Change app", paths: ["app.txt"] });
    assert.match(sha, /^[0-9a-f]{7,}$/);
    assert.equal(files, 1);
    // Only the task's file was committed; the user's own edit is still pending.
    assert.equal(await repo.git("status", "--porcelain"), "?? user-notes.txt");
    rmSync(join(repo.root, "user-notes.txt"));
    const worktree = await handle("createWorktree", { root: repo.root, name: "Try the idea" });
    assert.equal(worktree.branch, "cleo/try-the-idea");
    assert.equal(existsSync(join(worktree.path, "app.txt")), true);
    // The worktree folder is excluded locally, so the main checkout stays clean.
    assert.equal((await handle("status", { root: repo.root })).changedFiles, 0);
    const second = await handle("createWorktree", { root: repo.root, name: "Try the idea" });
    assert.equal(second.branch, "cleo/try-the-idea-2");
    // A leftover branch without a folder is not reused either.
    await repo.git("branch", "cleo/fresh");
    assert.equal((await handle("createWorktree", { root: repo.root, name: "fresh" })).branch, "cleo/fresh-2");
    // Removal is limited to Cleo worktrees and keeps uncommitted work unless forced.
    await assert.rejects(handle("removeWorktree", { root: repo.root }), /Only worktrees created by Cleo/);
    writeFileSync(join(worktree.path, "draft.txt"), "draft\n");
    await assert.rejects(handle("removeWorktree", { root: worktree.path }));
    await handle("removeWorktree", { root: worktree.path, force: true });
    assert.equal(existsSync(worktree.path), false);
    await handle("removeWorktree", { root: second.path });
    assert.equal(existsSync(second.path), false);
    await repo.git("worktree", "remove", "--force", join(repo.root, ".cleo", "worktrees", "fresh-2"));
  } finally { repo.cleanup(); }
});

test("a project in a subfolder acts on repository-root paths, as its diff lists them", async () => {
  const repo = await repository();
  try {
    const handle = createSourceControl();
    const sub = join(repo.root, "ui");
    mkdirSync(join(sub, "src"), { recursive: true });
    writeFileSync(join(sub, "src", "app.ts"), "one\n");
    await repo.git("add", ".");
    await repo.git("commit", "-m", "ui");
    writeFileSync(join(sub, "src", "app.ts"), "two\n");
    writeFileSync(join(sub, "src", "new.ts"), "new\n");
    const status = await handle("status", { root: sub });
    assert.equal(realpathSync(status.root), realpathSync(repo.root), "projects in one checkout share its root");
    await handle("commit", { root: sub, message: "Change ui", paths: ["ui/src/app.ts"] });
    assert.equal(await repo.git("status", "--porcelain"), "?? ui/src/new.ts");
    assert.deepEqual(await handle("revertFile", { root: sub, path: "ui/src/new.ts" }), { path: "ui/src/new.ts", action: "deleted" });
    assert.equal(existsSync(join(sub, "src", "new.ts")), false);
    // @-mention files are listed from the project's own folder, without ignored files.
    writeFileSync(join(repo.root, ".gitignore"), "*.log\n");
    writeFileSync(join(sub, "debug.log"), "noise\n");
    writeFileSync(join(sub, "src", "fresh.ts"), "fresh\n");
    const listed = await handle("listFiles", { root: sub });
    assert.equal(listed.repository, true);
    assert.deepEqual(listed.files.sort(), ["src/app.ts", "src/fresh.ts"]);
  } finally { repo.cleanup(); }
});

test("one hunk is reverted and the rest of the file's change is kept", async () => {
  const repo = await repository();
  try {
    const handle = createSourceControl();
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
    writeFileSync(join(repo.root, "app.txt"), `${lines.join("\n")}\n`);
    await repo.git("commit", "-am", "thirty lines");
    const edited = [...lines];
    edited[1] = "changed near the top";
    edited[27] = "changed near the bottom";
    writeFileSync(join(repo.root, "app.txt"), `${edited.join("\n")}\n`);
    const diff = (await repo.git("diff", "--no-color", "HEAD", "--", "app.txt")).replace(/\r\n/g, "\n").split("\n");
    const firstHunk = diff.findIndex((line) => line.startsWith("@@"));
    const secondHunk = diff.findIndex((line, index) => index > firstHunk && line.startsWith("@@"));
    // The second hunk only, with the file's header, as the details panel builds it.
    const patch = [...diff.slice(0, firstHunk), ...diff.slice(secondHunk)].join("\n");
    assert.deepEqual(await handle("revertHunk", { root: repo.root, patch }), { path: "app.txt" });
    const after = readFileSync(join(repo.root, "app.txt"), "utf8").replace(/\r\n/g, "\n").split("\n");
    assert.equal(after[1], "changed near the top");
    assert.equal(after[27], "line 28");
    // A stale hunk (already reverted) is refused rather than applied to the wrong text.
    await assert.rejects(handle("revertHunk", { root: repo.root, patch }));
    await assert.rejects(handle("revertHunk", { root: repo.root, patch: patch.replace("a/app.txt", "a/../outside.txt") }), /outside/);
    await assert.rejects(handle("revertHunk", { root: repo.root, patch: diff.join("\n") }), /one hunk/);
  } finally { repo.cleanup(); }
});

test("quoted and non-ASCII file names in a diff header are read as git wrote them", async () => {
  assert.deepEqual(diffHeaderPaths("diff --git a/src/app.ts b/src/app.ts"), { from: "src/app.ts", to: "src/app.ts" });
  assert.deepEqual(diffHeaderPaths("diff --git \"a/my notes.txt\" \"b/my notes.txt\""), { from: "my notes.txt", to: "my notes.txt" });
  assert.deepEqual(diffHeaderPaths("diff --git \"a/\\344\\270\\255\\346\\226\\207.txt\" \"b/\\344\\270\\255\\346\\226\\207.txt\""),
    { from: "中文.txt", to: "中文.txt" });
  assert.equal(diffHeaderPaths("diff --git x/a y/b"), null);
  // Git can leave a path with spaces unquoted; the two equal halves are found.
  assert.deepEqual(diffHeaderPaths("diff --git a/my notes.txt b/my notes.txt"), { from: "my notes.txt", to: "my notes.txt" });
  assert.deepEqual(patchFilePaths("diff --git a/x b/x\n--- a/old name.txt\n+++ b/new name.txt\n@@ -1 +1 @@"), { from: "old name.txt", to: "new name.txt" });
  assert.deepEqual(patchFilePaths("--- /dev/null\n+++ b/fresh.txt"), { from: null, to: "fresh.txt" });
  // A hunk of a file whose name git quotes is reverted like any other.
  const repo = await repository();
  try {
    await repo.git("config", "core.quotepath", "true");
    const name = "中文 notes.txt";
    writeFileSync(join(repo.root, name), "one\ntwo\n");
    await repo.git("add", "--", name);
    await repo.git("commit", "-m", "quoted");
    writeFileSync(join(repo.root, name), "one\nchanged\n");
    const patch = await repo.git("diff", "--no-color", "HEAD", "--", name);
    assert.match(patch, /^diff --git "a\//);
    assert.deepEqual(await createSourceControl()("revertHunk", { root: repo.root, patch }), { path: name });
    assert.equal(readFileSync(join(repo.root, name), "utf8").replace(/\r\n/g, "\n"), "one\ntwo\n");
  } finally { repo.cleanup(); }
});

test("push is only offered for commits the remote lacks", async () => {
  const repo = await repository();
  const remote = mkdtempSync(join(tmpdir(), "cleo-remote-"));
  try {
    await runCommand("git", ["init", "--bare", "--initial-branch=main"], { cwd: remote });
    await repo.git("remote", "add", "origin", remote);
    await repo.git("push", "--quiet", "origin", "main");
    await repo.git("remote", "set-head", "origin", "main");
    await repo.git("checkout", "--quiet", "-b", "feature");
    // What execFile reports when the GitHub CLI is not installed.
    const handle = createSourceControl({ run: (file, args, options) => file === "gh"
      ? Promise.reject(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" })) : runCommand(file, args, options) });
    const fresh = await handle("status", { root: repo.root });
    assert.equal(fresh.upstream, null);
    assert.equal(fresh.ahead, 0, "a new branch with no commits of its own has nothing to push");
    writeFileSync(join(repo.root, "app.txt"), "feature\n");
    await handle("commit", { root: repo.root, message: "Feature", paths: ["app.txt"] });
    assert.equal((await handle("status", { root: repo.root })).ahead, 1);
    // Without the GitHub CLI there is no pull request to report.
    assert.deepEqual(await handle("pullRequest", { root: repo.root }), { pullRequest: null });
  } finally { repo.cleanup(); rmSync(remote, { recursive: true, force: true }); }
});

test("a git failure while listing files is an error, not an empty project", async () => {
  const root = mkdtempSync(join(tmpdir(), "cleo-list-"));
  try {
    const failing = createSourceControl({ run: async (file, args) => {
      if (args[0] === "rev-parse") return "true";
      throw new Error("fatal: index file corrupt");
    } });
    await assert.rejects(failing("listFiles", { root }), /index file corrupt/);
    // A plain folder is not a repository: nothing to list and no error, whatever language git speaks.
    const translated = createSourceControl({ run: async () => { throw new Error("致命错误：不是 git 仓库（或者任何父目录）"); } });
    assert.deepEqual(await translated("listFiles", { root }), { repository: false, files: [] });
    assert.deepEqual(await createSourceControl()("listFiles", { root }), { repository: false, files: [] });
    // Inside a repository, a git that cannot even tell whether it is one is an error, not an empty project.
    mkdirSync(join(root, ".git"));
    const refusing = createSourceControl({ run: async () => { throw new Error("fatal: detected dubious ownership in repository"); } });
    await assert.rejects(refusing("listFiles", { root }), /dubious ownership/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pull request checks are counted by outcome", async () => {
  const root = mkdtempSync(join(tmpdir(), "cleo-pr-"));
  try {
    const answer = JSON.stringify({ number: 7, title: "Desktop UI", state: "OPEN", url: "https://github.com/o/r/pull/7", isDraft: false,
      statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }, { status: "IN_PROGRESS", conclusion: "" }, { state: "SUCCESS" }] });
    const handle = createSourceControl({ run: async (file) => { assert.equal(file, "gh"); return answer; } });
    assert.deepEqual(await handle("pullRequest", { root }), { pullRequest: { number: 7, title: "Desktop UI", state: "OPEN",
      url: "https://github.com/o/r/pull/7", draft: false, checks: { passed: 2, failed: 1, pending: 1 } } });
    // "No pull request" is an answer; a failed request is an error the panel shows next to what it knew.
    const none = createSourceControl({ run: async () => { throw new Error("no pull requests found for branch \"feature\""); } });
    assert.deepEqual(await none("pullRequest", { root }), { pullRequest: null });
    const elsewhere = createSourceControl({ run: async () => { throw new Error("none of the git remotes configured for this repository point to a known GitHub host"); } });
    assert.deepEqual(await elsewhere("pullRequest", { root }), { pullRequest: null });
    const offline = createSourceControl({ run: async () => { throw new Error("HTTP 503: Service Unavailable"); } });
    await assert.rejects(offline("pullRequest", { root }), /503/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a folder that is not a repository reports so instead of failing", async () => {
  const root = mkdtempSync(join(tmpdir(), "cleo-plain-"));
  try {
    assert.deepEqual(await createSourceControl()("status", { root }), { repository: false });
    await assert.rejects(createSourceControl()("unknown", { root }), /Unsupported/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("checkout picker follows Git, lists linked worktrees and only switches available local branches", async () => {
  const repo = await repository();
  try {
    const handle = createSourceControl();
    const root = realpathSync(repo.root);
    const path = join(root, "第二 tree");
    await repo.git("worktree", "add", "-b", "feature/tree", path);
    await repo.git("switch", "-c", "agent/change");
    const options = await handle("checkoutOptions", { root });
    assert.equal(options.branch, "agent/change");
    assert.deepEqual(options.worktrees, [{ path: root, branch: "agent/change" }, { path, branch: "feature/tree" }]);
    assert.deepEqual(options.branches, ["main"]);
    const pick = branch => handle("switchBranch", { root, branch, expectedBranch: options.branch });
    for (const invalid of ["--detach", "HEAD", "feature/tree", "missing"]) await assert.rejects(pick(invalid));
    assert.equal((await pick("main")).branch, "main");
    await assert.rejects(pick("agent/change"), /changed/);
    await repo.git("switch", "--detach");
    assert.equal((await handle("checkout", { root })).branch, null);
    assert.equal((await handle("checkout", { root: path })).branch, "feature/tree");
  } finally { repo.cleanup(); }
});

test("Git Graph pages preserve merge rails, worktree HEAD, refs and literal paths without touching the index", async () => {
  const { layoutGraph } = await import("../src/components/gitGraph.ts");
  const { root, git, cleanup } = await repository();
  const other = mkdtempSync(join(tmpdir(), "cleo-graph-worktree-"));
  const handle = createSourceControl();
  try {
    const initial = await git("rev-parse", "HEAD");
    await git("switch", "-c", "feature");
    const name = "提交 1.txt";
    writeFileSync(join(root, name), "feature\n");
    writeFileSync(join(root, "image.bin"), Buffer.from([0, 1, 2]));
    await git("add", "--", name, "image.bin");
    await git("commit", "-m", "add feature");
    const feature = await git("rev-parse", "HEAD");
    await git("tag", "-a", "v1.0.1", "-m", "release");
    await git("switch", "main");
    writeFileSync(join(root, "app.txt"), "two\n");
    await git("commit", "-am", "edit main");
    const main = await git("rev-parse", "HEAD");
    await git("merge", "--no-ff", "feature", "-m", "Merge branch 'feature'");
    const head = await git("rev-parse", "HEAD");
    await git("worktree", "add", "-b", "topic", other, initial);
    await git("-C", other, "commit", "--allow-empty", "-m", "unmerged");
    const topic = await git("-C", other, "rev-parse", "HEAD");
    writeFileSync(join(root, "app.txt"), "staged\n");
    await git("add", "app.txt");
    const index = readFileSync(join(root, ".git", "index"));

    const ids = [initial, feature, main, head, topic];
    const commits = [];
    let cursor = null, firstPage, rails = [];
    do {
      const page = await handle("gitHistory", { root, cursor, limit: 1 });
      assert.equal(page.branch, "main");
      assert.equal(page.head, head);
      assert.equal(page.commits.length, 1);
      commits.push(...page.commits);
      assert.ok(commits.length <= ids.length);
      const { rows } = layoutGraph(commits, head, "main");
      const keys = rows.map(r => [r.track, ...r.incoming, ...r.outgoing, ...r.through].map(t => [t.id, t.column, t.color]));
      assert.deepEqual(keys.slice(0, rails.length), rails, "next page must not change earlier positions or colors");
      rails = keys;
      cursor = page.cursor;
      firstPage ??= cursor;
    } while (cursor);
    assert.deepEqual(commits.map(c => c.sha).sort(), ids.sort());
    assert.deepEqual(commits.find(c => c.sha === head).parents, [main, feature]);
    assert.deepEqual(commits.find(c => c.sha === feature).refs, [
      { type: "branch", name: "feature" }, { type: "tag", name: "v1.0.1" },
    ]);
    const { rows } = layoutGraph(commits, head, "main");
    const split = rows.find(r => r.commit.sha === head).outgoing;
    assert.equal(split.length, 2);
    assert.notEqual(split[0].color, split[1].color);
    assert.equal(rows.find(r => r.commit.sha === feature).track, split[1]);
    assert.equal(rows.find(r => r.commit.sha === initial).incoming.length, 3);

    const detail = await handle("gitCommit", { root, sha: head });
    assert.equal(detail.totalFiles, 2);
    assert.deepEqual(detail.files.find(f => f.path === name), { path: name, status: "A", additions: 1, deletions: 0, binary: false });
    assert.equal(detail.files.find(f => f.path === "image.bin").binary, true);
    assert.match((await handle("gitPatch", { root, sha: head, path: name })).patch, /\+feature/);
    assert.equal((await handle("gitPatch", { root, sha: head, path: "*.txt" })).patch, "");
    assert.equal((await handle("gitCommit", { root, sha: initial })).files[0].path, "app.txt");
    assert.equal((await handle("gitCommit", { root, sha: topic })).totalFiles, 0);
    assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
    const linked = await handle("gitHistory", { root: other });
    assert.equal(linked.branch, "topic");
    assert.equal(linked.head, topic);
    await git("-C", other, "switch", "--detach", initial);
    const detached = await handle("gitHistory", { root: other });
    assert.equal(detached.head, initial);
    assert.equal(detached.branch, null);
    await git("tag", "lightweight", initial);
    assert.equal((await handle("gitHistory", { root, cursor: firstPage })).stale, true, "old page labels cannot survive a tag change");
    const fresh = await handle("gitHistory", { root, limit: 1 });
    await git("commit", "-m", "new head");
    assert.equal((await handle("gitHistory", { root, cursor: fresh.cursor })).stale, true);
  } finally {
    rmSync(other, { recursive: true, force: true });
    cleanup();
  }
});

test("Git Graph distinguishes new projects from empty repositories and rejects invalid reads", async () => {
  const root = mkdtempSync(join(tmpdir(), "cleo-graph-empty-"));
  const handle = createSourceControl();
  try {
    assert.deepEqual(await handle("gitHistory", { root }), { repository: false, commits: [], cursor: null });
    await runCommand("git", ["init", "--initial-branch=main"], { cwd: root });
    assert.deepEqual(await handle("gitHistory", { root }), { repository: true, branch: "main", head: null, commits: [], cursor: null });
    await assert.rejects(handle("gitHistory", { root: "." }), /directory/);
    await assert.rejects(handle("gitHistory", { root, cursor: { tail: "--all", offset: 3 } }), /commit ID/);
    await assert.rejects(handle("gitHistory", { root, limit: 50000 }), /page size/);
    await assert.rejects(handle("gitCommit", { root, sha: "HEAD~1" }), /commit ID/);
    await assert.rejects(handle("gitPatch", { root, sha: "a".repeat(40), path: "../escape" }), /path/);
    await assert.rejects(handle("gitPatch", { root, sha: "a".repeat(40), path: "C:\\escape" }), /path/);
    await assert.rejects(handle("toString", {}), /Unsupported/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("graph refresh and PR creation fetch origin without changing the checkout, index, tags or FETCH_HEAD", async () => {
  const local = await repository();
  const remote = await repository();
  const { root, git } = local;
  const url = "https://github.com/acme/demo/pull/42";
  try {
    let fail = false, creations = 0;
    const handle = createSourceControl({ run: async (file, args, options) => {
      if (file === "gh") {
        assert.deepEqual(args.slice(0, 2), ["pr", "create"]);
        creations++;
        return url;
      }
      if (args[0] === "fetch" && fail) throw new Error("offline");
      return runCommand(file, args, options);
    } });
    assert.equal((await handle("gitSync", { root })).status, "no_remote");
    await git("remote", "add", "origin", remote.root);
    // Even an unconventional configured mapping must not write refs/heads.
    await git("config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
    await remote.git("commit", "--allow-empty", "-m", "remote-only change");
    await remote.git("branch", "topic/preview");
    await remote.git("tag", "remote-only");
    const sha = await remote.git("rev-parse", "HEAD");
    const before = await git("rev-parse", "HEAD");
    writeFileSync(join(root, "app.txt"), "staged\n");
    await git("add", "app.txt");
    writeFileSync(join(root, "app.txt"), "unsaved\n");
    const index = readFileSync(join(root, ".git", "index"));
    const fetchHead = join(root, ".git", "FETCH_HEAD");
    writeFileSync(fetchHead, "unchanged");
    assert.equal((await handle("gitHistory", { root })).commits.length, 1);
    assert.deepEqual(await handle("createPullRequest", { root }), { url, sync: "synced" });
    assert.equal(await git("rev-parse", "origin/topic/preview"), sha);
    const history = await handle("gitHistory", { root });
    assert.ok(history.commits.some(c => c.sha === sha && c.refs.some(ref => ref.name === "origin/topic/preview")));
    await remote.git("commit", "--allow-empty", "-m", "next push");
    assert.equal((await handle("gitSync", { root })).status, "synced");
    assert.equal(await git("rev-parse", "origin/main"), await remote.git("rev-parse", "HEAD"));
    assert.equal(await git("symbolic-ref", "HEAD"), "refs/heads/main");
    assert.equal(await git("rev-parse", "HEAD"), before);
    assert.equal(await git("tag"), "");
    assert.equal(readFileSync(fetchHead, "utf8"), "unchanged");
    assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
    assert.equal(readFileSync(join(root, "app.txt"), "utf8"), "unsaved\n");
    fail = true;
    assert.deepEqual(await handle("createPullRequest", { root }), { url, sync: "failed" });
    assert.equal(creations, 2);
    assert.equal((await handle("gitHistory", { root })).head, before);
  } finally { local.cleanup(); remote.cleanup(); }
});

test("only successful PR creation tools with a result URL trigger repository-scoped synchronization", async () => {
  const { createdPullUrl } = await import("../src/git-pull-sync.ts");
  const url = "https://github.com/acme/demo/pull/42";
  const item = { type: "tool", name: "mcp__codex_apps__github_create_pull_request", status: "done", command: "", output: JSON.stringify({ url }) };
  assert.equal(createdPullUrl(item), url);
  assert.equal(createdPullUrl({ ...item, name: "Bash", command: "git push && gh pr create --fill" }), url);
  assert.equal(createdPullUrl({ ...item, name: "exec", command: "await tools.mcp__codex_apps__github_create_pull_request({})" }), url);
  for (const change of [{ type: "message" }, { status: "error" }, { exitCode: 1 }, { name: "github_fetch_pr" },
    { name: "Bash", command: "echo 'gh pr create'" }, { output: "no URL" }]) {
    assert.equal(createdPullUrl({ ...item, ...change }), undefined);
  }
  const repo = await repository();
  try {
    await repo.git("remote", "add", "origin", "git@github.com:acme/demo.git");
    const fetches = [];
    const handle = createSourceControl({ run: async (file, args, options) => {
      if (args[0] !== "fetch") return runCommand(file, args, options);
      fetches.push(args);
      assert.equal(options.env.GIT_TERMINAL_PROMPT, "0");
    } });
    for (const pullUrl of [url.replace("acme", "unrelated"), url + "/files", "file:///tmp/other"]) {
      assert.equal((await handle("gitSync", { root: repo.root, pullUrl })).status, "unrelated");
    }
    assert.equal((await handle("gitSync", { root: repo.root, pullUrl: url })).status, "synced");
    assert.equal(fetches.length, 1);
    assert.deepEqual(fetches[0].slice(-2), ["origin", "+refs/heads/*:refs/remotes/origin/*"]);
  } finally { repo.cleanup(); }
});

test("graph PR metadata matches exact tips and merge commits, and detects missing same-repository author branches", async () => {
  const { pullsByCommit } = await import("../src/components/gitGraph.ts");
  const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40);
  const own = { number: 42, headRefOid: a, state: "OPEN", isDraft: true, isCrossRepository: false,
    viewerDidAuthor: true, headRef: { name: "feature" }, title: "Graph changes" };
  let refs = "", ghCalls = 0, remote = "https://github.com/acme/demo.git";
  const handle = createSourceControl({ run: async (file, args) => {
    if (file === "git") return args[0] === "remote" ? remote : refs;
    ghCalls++;
    return JSON.stringify({ data: { repository: {
      open: { nodes: [own, { ...own, number: 43, headRefOid: c, isCrossRepository: true },
        { ...own, number: 44, headRefOid: b, viewerDidAuthor: false }] },
      merged: { nodes: [{ number: 17, state: "MERGED", headRefOid: b, mergeCommit: { oid: c } }] },
      closed: { nodes: [{ number: 9, state: "CLOSED", headRefOid: b, mergeCommit: { oid: a } }] },
    } } });
  } });
  const result = await handle("gitGraphPulls", { root: tmpdir() });
  assert.equal(ghCalls, 1);
  assert.equal(result.missingPullUrl, "https://github.com/acme/demo/pull/42");
  const linked = pullsByCommit(result.pulls);
  assert.deepEqual(linked.get(a).map(p => p.number), [42]);
  assert.equal(linked.get(a)[0].draft, true);
  assert.deepEqual(linked.get(c).map(p => p.number), [43, 17]);
  assert.deepEqual(linked.get(b).map(p => p.state), ["open", "merged", "closed"]);
  refs = "refs/remotes/origin/feature\0" + a;
  assert.equal((await handle("gitGraphPulls", { root: tmpdir() })).missingPullUrl, undefined);
  remote = "https://example.test/acme/demo";
  assert.deepEqual(await handle("gitGraphPulls", { root: tmpdir() }), { pulls: [] });
  assert.equal(ghCalls, 2);
});

test("image snapshots read only the selected Git blob, preserve bytes and reject missing or oversized versions", async () => {
  const { root, git, cleanup } = await repository();
  try {
    const path = "preview 图.png";
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 255, 32, 10]);
    writeFileSync(join(root, path), image);
    await git("add", "--", path);
    await git("commit", "-m", "add image");
    const oid = await git("rev-parse", "HEAD:" + path);
    writeFileSync(join(root, path), "different workspace data");
    const handle = createSourceControl();
    for (const ref of [oid.slice(0, 7), oid, "HEAD"]) {
      const result = await handle("gitImage", { root, path, oid: ref });
      assert.deepEqual(result, { status: "ok", size: image.length, url: "data:image/png;base64," + image.toString("base64") });
    }
    for (const ref of ["0000000", "f".repeat(40), await git("rev-parse", "HEAD")]) {
      assert.deepEqual(await handle("gitImage", { root, path, oid: ref }), { status: "missing" });
    }
    for (const ref of ["--help", "HEAD:private", "abc", "main", ""]) {
      await assert.rejects(handle("gitImage", { root, path, oid: ref }), /Invalid image/);
    }
    await assert.rejects(handle("gitImage", { root, path: "../escape.png", oid }), /Invalid Git path/);
    await assert.rejects(handle("gitImage", { root, path: "other.txt", oid }), /Invalid image/);
    const ambiguous = createSourceControl({ run: async (file, args, options) =>
      args.some(a => a.startsWith("--disambiguate=")) ? oid + "\n" + oid : runCommand(file, args, options) });
    assert.equal((await ambiguous("gitImage", { root, path, oid: oid.slice(0, 7) })).status, "missing");
    writeFileSync(join(root, path), Buffer.alloc(8 * 1024 * 1024 + 1));
    const large = await git("hash-object", "-w", "--", path);
    assert.equal((await handle("gitImage", { root, path, oid: large })).status, "large");
  } finally { cleanup(); }
});
