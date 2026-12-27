// Read-only object queries for the active task's worktree. No checkout, index
// refresh, remote discovery, external diff drivers or text conversion filters.
import { createHash } from "node:crypto";
import { extname, win32 } from "node:path";
import imageTypes from "./image-types.json" with { type: "json" };

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_FILES = 1000;
const PATCH_LIMIT = 256 * 1024;

function commitId(value) {
  if (typeof value !== "string" || !SHA.test(value)) throw new Error("Invalid commit ID.");
  return value;
}

function commitTime(seconds) {
  const time = Number(seconds) * 1000;
  // Git permits timestamps outside Date's range; keep them out of Intl.
  return Math.abs(time) <= 8.64e15 ? time : 0;
}

function decorations(raw) {
  const refs = new Map();
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const [oid, peeled, ref, symbolic] = line.split("\0");
    if (symbolic || !ref) continue; // e.g. origin/HEAD aliases the real remote branch.
    const sha = peeled || oid;
    const type = ref.startsWith("refs/tags/") ? "tag" : ref.startsWith("refs/heads/") ? "branch" : "remote";
    const name = ref.replace(/^refs\/(?:heads|remotes|tags)\//, "");
    const list = refs.get(sha) ?? [];
    list.push({ type, name });
    refs.set(sha, list);
  }
  return refs;
}

// git diff-tree --raw --numstat -z emits status/name pairs followed by
// numstat records. A filename may contain any character except NUL.
function changedFiles(raw) {
  const tokens = raw.split("\0"), status = new Map(), files = [];
  let i = 0;
  while (tokens[i]?.startsWith(":")) {
    status.set(tokens[i + 1], tokens[i].at(-1));
    i += 2;
  }
  for (; i < tokens.length && files.length < MAX_FILES; i++) {
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(tokens[i]);
    if (!match) continue;
    const [, added, deleted, path] = match;
    files.push({ path, status: status.get(path) ?? "M", binary: added === "-",
      additions: Number(added) || 0, deletions: Number(deleted) || 0 });
  }
  return { files, totalFiles: status.size };
}

export function createHistoryReads({ run, checkedRoot, insideGitFolder }) {
  const git = (cwd, args, binary = false) => run("git", [
    "--no-optional-locks", "--no-pager", "--literal-pathspecs",
    "-c", "log.showSignature=false", "-c", "color.ui=false", ...args,
  ], { cwd, binary, timeout: 20_000, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
  const top = async root => {
    const cwd = checkedRoot(root);
    try { return await git(cwd, ["rev-parse", "--show-toplevel"]); }
    catch (error) {
      if (error.code === 128 && !insideGitFolder(cwd)) return null;
      throw error;
    }
  };

  async function gitHistory({ root, cursor = null, limit = 60 }) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 150) throw new Error("Invalid history page size.");
    if (cursor) {
      commitId(cursor.tail);
      if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 1) throw new Error("Invalid history cursor.");
    }
    const cwd = await top(root);
    if (!cwd) return { repository: false, commits: [], cursor: null };
    const [branch, head, rawRefs] = await Promise.all([
      git(cwd, ["symbolic-ref", "--quiet", "HEAD"]).then(ref => ref.replace(/^refs\/heads\//, ""), error => {
        if (error.code === 1) return null;
        throw error;
      }),
      git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(error => {
        if (error.code === 1) return null;
        throw error;
      }),
      git(cwd, ["for-each-ref", "--format=%(objectname)%00%(*objectname)%00%(refname)%00%(symref)", "refs/heads/", "refs/remotes/", "refs/tags/"]),
    ]);
    const refs = decorations(rawRefs);
    const base = { repository: true, branch, head };
    // A tag can move or a checkout can change even if the page boundary
    // remains the same. Don't mix new labels with an older page's metadata.
    const snapshot = createHash("sha256").update(JSON.stringify([head, branch, rawRefs])).digest("hex");
    if (cursor && cursor.snapshot !== snapshot) return { ...base, stale: true, commits: [], cursor: null };
    if (!refs.size && !head) return { ...base, commits: [], cursor: null };

    // Re-read the last row of the previous page. Never splice across a
    // changed boundary if a commit or branch moved during the user's review.
    const offset = cursor?.offset ?? 0;
    const log = await git(cwd, ["log", "--date-order", "--no-notes", "--no-decorate", "--encoding=UTF-8",
      "-z", "--format=%H%x00%P%x00%at%x00%an%x00%s", "--skip=" + Math.max(0, offset - 1),
      "--max-count=" + (limit + (offset ? 2 : 1)), "--branches", "--remotes", "--tags",
      ...(head ? [commitId(head)] : []), "--"]);
    const tokens = log.split("\0"), commits = [];
    for (let i = 0; i + 4 < tokens.length; i += 5) {
      const sha = commitId(tokens[i]);
      commits.push({ sha, parents: tokens[i + 1].split(" ").filter(Boolean).map(commitId),
        time: commitTime(tokens[i + 2]), author: tokens[i + 3].slice(0, 256),
        subject: tokens[i + 4].slice(0, 1024), refs: refs.get(sha) ?? [] });
    }
    if (cursor && commits.shift()?.sha !== cursor.tail) return { ...base, stale: true, commits: [], cursor: null };
    const more = commits.length > limit;
    if (more) commits.length = limit;
    return { ...base, commits, cursor: more ? { tail: commits.at(-1).sha, offset: offset + commits.length, snapshot } : null };
  }

  async function inspect(root, sha) {
    commitId(sha);
    const cwd = await top(root);
    if (!cwd) throw new Error("Not a Git repository.");
    const raw = await git(cwd, ["show", "--no-patch", "--no-notes", "--no-decorate", "--encoding=UTF-8", "--format=%H%x00%P%x00%at%x00%an%x00%B", sha + "^{commit}", "--"]);
    const [oid, parents, timestamp, author, message] = raw.split("\0");
    if (oid !== sha || message === undefined) throw new Error("Unknown commit.");
    const first = parents.split(" ")[0];
    // Compare merges to their first parent, including files changed by the
    // merged branch. The default combined diff would omit those files.
    const diff = ["diff-tree", "--root", "-r", "--no-renames", "--no-commit-id", "--no-ext-diff", "--no-textconv",
      ...(first ? [commitId(first)] : []), sha];
    return { cwd, diff, message: message.slice(0, 64 * 1024), parents: parents.split(" ").filter(Boolean).map(commitId),
      author: author.slice(0, 256), time: commitTime(timestamp) };
  }

  async function gitCommit({ root, sha }) {
    const { cwd, diff, ...metadata } = await inspect(root, sha);
    const raw = await git(cwd, [...diff, "--raw", "--numstat", "-z", "--"]);
    return { sha, ...metadata, ...changedFiles(raw) };
  }

  async function gitPatch({ root, sha, path }) {
    if (typeof path !== "string" || !path || win32.isAbsolute(path) || path.includes("\0")
      || path.split(/[\\/]/).some(part => !part || part === ".." || part === ".")) {
      throw new Error("Invalid Git path.");
    }
    const { cwd, diff } = await inspect(root, sha);
    const text = await git(cwd, [...diff, "-p", "--no-color", "--", path]);
    return { patch: text.slice(0, PATCH_LIMIT), truncated: text.length > PATCH_LIMIT };
  }

  // The index line of a saved diff identifies exact versions, often by an
  // abbreviated blob ID. Never interpret it as a ref, revision expression or path.
  async function gitImage({ root, path, oid }) {
    if (typeof path !== "string" || win32.isAbsolute(path) || path.includes("\0")
      || path.split(/[\\/]/).some(part => !part || part === ".." || part === ".")) throw new Error("Invalid Git path.");
    const mime = imageTypes.mime[extname(path).toLowerCase()];
    if (!mime || typeof oid !== "string" || !/^(?:HEAD|[0-9a-f]{4,64})$/.test(oid)) throw new Error("Invalid image reference.");
    const cwd = await top(root);
    if (!cwd) return { status: "missing" };
    let id;
    if (oid === "HEAD") {
      // Only requested for a workspace comparison with no old ID in the diff.
      const entry = await git(cwd, ["ls-tree", "-z", "HEAD", "--", path]);
      id = /^100[0-7]{3} blob ([a-f0-9]+)\t/.exec(entry)?.[1];
    } else if (!/^0+$/.test(oid)) {
      id = await git(cwd, ["rev-parse", "--disambiguate=" + oid]);
    }
    if (!id || !SHA.test(id)) return { status: "missing" };
    const read = (...args) => ["--no-replace-objects", "cat-file", ...args, id];
    if (await git(cwd, read("-t")) !== "blob") return { status: "missing" };
    const size = Number(await git(cwd, read("-s")));
    if (!Number.isSafeInteger(size) || size < 1) return { status: "missing" };
    if (size > imageTypes.maxPreviewBytes) return { status: "large", size };
    const bytes = await git(cwd, read("blob"), true);
    if (bytes.length !== size) return { status: "missing" };
    return { status: "ok", size, url: `data:${mime};base64,${bytes.toString("base64")}` };
  }

  return { gitHistory, gitCommit, gitPatch, gitImage };
}
