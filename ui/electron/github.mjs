// Pull requests and issues of the GitHub repositories behind the user's projects, read with the
// GitHub CLI the user is signed in to (`gh api graphql`). Reading only: nothing here changes a
// repository. Commands run through the caller's `run` (execFile with an argument list, no shell).

const NETWORK_TIMEOUT_MS = 120_000;
/** How many of a state one read asks for, most recently updated first. */
const OPEN_LIMIT = 100;
const PAST_LIMIT = 50;

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILED = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

/** Purpose: Count a commit's checks by outcome. Check runs report a conclusion once completed;
 * status contexts report a state; anything else is still running. */
export function countChecks(contexts) {
  const checks = { passed: 0, failed: 0, pending: 0 };
  for (const check of Array.isArray(contexts) ? contexts : []) {
    const value = String(check?.conclusion || check?.state || "").toUpperCase();
    if (PASSED.has(value)) checks.passed += 1;
    else if (FAILED.has(value)) checks.failed += 1;
    else checks.pending += 1;
  }
  return checks;
}

/** Purpose: Name the github.com repository a git remote URL points to, as `owner/name`; null for
 * any other host. */
export function repositorySlug(remote) {
  const match = /^(?:https?:\/\/(?:[^@/\s]+@)?|git:\/\/|ssh:\/\/(?:[^@/\s]+@)?|[^@/:\s]+@)(?:ssh\.)?github\.com(?::\d+)?[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i
    .exec(String(remote || "").trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

const SLUG = /^[\w.-]+\/[\w.-]+$/;

/** Why `gh` cannot read GitHub here, where the failure says so; null for any other failure. */
function unavailableReason(error) {
  if (error?.code === "ENOENT") return "not_installed";
  // `gh` leaves with 4 when it has no usable sign-in, and says how to get one.
  if (error?.code === 4 || /gh auth login|bad credentials|HTTP 401/i.test(String(error?.message))) return "signed_out";
  return null;
}

const CHECKS = "commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename ... on CheckRun { conclusion } ... on StatusContext { state } } } } } } }";
const NEWEST = "orderBy: { field: UPDATED_AT, direction: DESC }";

// A single small query for the entire graph, independent of history pagination.
// Never label a commit by branch name: different forks can use the same name.
const GRAPH_PULLS_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    open: pullRequests(states: OPEN, first: ${OPEN_LIMIT}, ${NEWEST}) { nodes { ...tip viewerDidAuthor isCrossRepository headRef { name } } }
    merged: pullRequests(states: MERGED, first: ${PAST_LIMIT}, ${NEWEST}) { nodes { ...tip mergeCommit { oid } } }
    closed: pullRequests(states: CLOSED, first: ${PAST_LIMIT}, ${NEWEST}) { nodes { ...tip } }
  }
}
fragment tip on PullRequest { number title state isDraft headRefOid }`;

const PULLS_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    open: pullRequests(states: OPEN, first: ${OPEN_LIMIT}, ${NEWEST}) { totalCount nodes { ...pull ${CHECKS} } }
    merged: pullRequests(states: MERGED, first: ${PAST_LIMIT}, ${NEWEST}) { totalCount nodes { ...pull } }
    closed: pullRequests(states: CLOSED, first: ${PAST_LIMIT}, ${NEWEST}) { totalCount nodes { ...pull } }
  }
}
fragment pull on PullRequest {
  number title state isDraft url createdAt updatedAt body
  author { login }
  headRefName baseRefName additions deletions changedFiles
  comments { totalCount }
  labels(first: 20) { nodes { name color } }
  reviewDecision
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { slug } } } }
  closingIssuesReferences(first: 10) { nodes { number repository { nameWithOwner } } }
}`;

const ISSUES_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    open: issues(states: OPEN, first: ${OPEN_LIMIT}, ${NEWEST}) { totalCount nodes { ...issue closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { ...linked ${CHECKS} } } } }
    closed: issues(states: CLOSED, first: ${PAST_LIMIT}, ${NEWEST}) { totalCount nodes { ...issue closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { ...linked } } } }
  }
}
fragment issue on Issue {
  number title state stateReason url createdAt updatedAt body
  author { login }
  assignees(first: 10) { nodes { login } }
  comments { totalCount }
  labels(first: 20) { nodes { name color } }
}
fragment linked on PullRequest { number title state isDraft repository { nameWithOwner } }`;

const nodes = (connection) => Array.isArray(connection?.nodes) ? connection.nodes.filter(Boolean) : [];
const text = (value) => String(value ?? "");
const count = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
// GitHub shows an account that no longer exists as "ghost".
const login = (actor) => text(actor?.login) || "ghost";
const labels = (connection) => nodes(connection).map((label) => ({ name: text(label.name), color: text(label.color) }));
const pullState = (state) => state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";
const sameRepository = (slug) => (node) => text(node.repository?.nameWithOwner).toLowerCase() === slug.toLowerCase();
const commitChecks = (node) => countChecks(nodes(node.commits)[0]?.commit?.statusCheckRollup?.contexts?.nodes);

/** Purpose: One pull request as the renderer lists it. Input: a GraphQL node and its repository. */
export function pullRequestFrom(node, slug) {
  return {
    number: count(node.number), title: text(node.title), state: pullState(node.state), draft: Boolean(node.isDraft),
    author: login(node.author), branch: text(node.headRefName), base: text(node.baseRefName), labels: labels(node.labels),
    comments: count(node.comments?.totalCount), additions: count(node.additions), deletions: count(node.deletions),
    changedFiles: count(node.changedFiles), checks: commitChecks(node),
    review: { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required" }[node.reviewDecision] ?? null,
    reviewers: nodes(node.reviewRequests).map((request) => text(request.requestedReviewer?.login || request.requestedReviewer?.slug)).filter(Boolean),
    closes: nodes(node.closingIssuesReferences).filter(sameRepository(slug)).map((issue) => count(issue.number)),
    createdAt: text(node.createdAt), updatedAt: text(node.updatedAt), url: text(node.url), body: text(node.body),
  };
}

/** Purpose: One issue as the renderer lists it, with the pull requests of its repository that close it. */
export function issueFrom(node, slug) {
  const closed = node.state === "CLOSED";
  return {
    number: count(node.number), title: text(node.title), state: closed ? "closed" : "open",
    closedAs: !closed ? null : { COMPLETED: "completed", NOT_PLANNED: "not_planned", DUPLICATE: "duplicate" }[node.stateReason] ?? null,
    author: login(node.author), assignees: nodes(node.assignees).map((user) => text(user.login)).filter(Boolean),
    labels: labels(node.labels), comments: count(node.comments?.totalCount),
    pullRequests: nodes(node.closedByPullRequestsReferences).filter(sameRepository(slug)).map((pull) => ({
      number: count(pull.number), title: text(pull.title), state: pullState(pull.state), draft: Boolean(pull.isDraft), checks: commitChecks(pull),
    })),
    createdAt: text(node.createdAt), updatedAt: text(node.updatedAt), url: text(node.url), body: text(node.body),
  };
}

/** Purpose: The reads behind the pull request and issue windows. Input: the command runner and the
 * check that accepts a project folder. Output: operations for the source-control channel. */
export function createGitHubReads({ run, checkedRoot }) {
  async function graphql(query, variables = {}) {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [name, value] of Object.entries(variables)) args.push("-f", `${name}=${value}`);
    const output = await run("gh", args, { timeout: NETWORK_TIMEOUT_MS });
    const data = JSON.parse(output)?.data;
    if (!data) throw new Error("GitHub returned no data.");
    return data;
  }

  /** The repository `gh` works on in a folder: the remote chosen with `gh repo set-default`, else `origin`. */
  async function folderSlug(root) {
    let cwd;
    try { cwd = checkedRoot(root); } catch { return null; }
    const chosen = await run("git", ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"], { cwd }).catch(() => "");
    for (const line of chosen.split(/\r?\n/)) {
      const match = /^remote\.(.+)\.gh-resolved\s+(\S+)$/.exec(line.trim());
      if (!match) continue;
      if (SLUG.test(match[2])) return match[2];
      if (match[2] === "base") return repositorySlug(await run("git", ["remote", "get-url", match[1]], { cwd }).catch(() => ""));
    }
    return repositorySlug(await run("git", ["remote", "get-url", "origin"], { cwd }).catch(() => ""));
  }

  /** Which repository each folder is a checkout of (null where none on github.com), and who GitHub
   * is read as. Without any repository `gh` is not asked at all. */
  async function githubRepositories({ roots }) {
    const slugs = await Promise.all((Array.isArray(roots) ? roots : []).map(folderSlug));
    if (!slugs.some(Boolean)) return { unavailable: null, viewer: null, slugs };
    try {
      const data = await graphql("query { viewer { login } }");
      return { unavailable: null, viewer: text(data.viewer?.login) || null, slugs };
    } catch (error) {
      const unavailable = unavailableReason(error);
      if (!unavailable) throw error;
      return { unavailable, viewer: null, slugs };
    }
  }

  async function repository(slug, query) {
    const value = text(slug);
    if (!SLUG.test(value)) throw new Error("Not a GitHub repository.");
    const [owner, name] = value.split("/");
    const data = await graphql(query, { owner, name });
    if (!data.repository) throw new Error(`GitHub has no repository ${value} for this account.`);
    return data.repository;
  }
  const total = (connection) => count(connection?.totalCount);

  // Only inspect origin, the remote that Git Graph can actually fetch.
  async function gitGraphPulls({ root }) {
    const cwd = checkedRoot(root);
    const remote = await run("git", ["remote", "get-url", "origin"], { cwd }).catch(() => "");
    const slug = repositorySlug(remote);
    if (!slug) return { pulls: [] };
    const found = await repository(slug, GRAPH_PULLS_QUERY);
    const pulls = [...nodes(found.open), ...nodes(found.merged), ...nodes(found.closed)]
      .filter(node => Number.isSafeInteger(node.number) && node.number > 0)
      .map(node => ({
        number: node.number, title: text(node.title), state: pullState(node.state), draft: Boolean(node.isDraft),
        head: text(node.headRefOid), merge: node.state === "MERGED" ? node.mergeCommit?.oid ?? null : null,
        url: `https://github.com/${slug}/pull/${node.number}`,
      }));
    // A provider can create the PR outside the desktop bridge. Reconcile only
    // the viewer's live, same-repository heads, never fork or deleted refs.
    const owned = nodes(found.open).filter(node => node.viewerDidAuthor && node.isCrossRepository === false
      && node.headRef?.name && node.headRefOid);
    if (!owned.length) return { pulls };
    const refs = await run("git", ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/remotes/origin/"], { cwd });
    const tips = new Set(refs.split(/\r?\n/));
    const missing = owned.find(node => !tips.has(`refs/remotes/origin/${node.headRef.name}\0${node.headRefOid}`));
    return { pulls, missingPullUrl: missing && pulls.find(pull => pull.number === missing.number)?.url };
  }

  /** A repository's pull requests: the open ones, and the most recently updated merged and closed
   * ones. `totals` says how many GitHub has of each, which can be more than were read. */
  async function githubPullRequests({ slug }) {
    const found = await repository(slug, PULLS_QUERY);
    return {
      items: [...nodes(found.open), ...nodes(found.merged), ...nodes(found.closed)].map((node) => pullRequestFrom(node, text(slug))),
      totals: { open: total(found.open), merged: total(found.merged), closed: total(found.closed) },
    };
  }

  async function githubIssues({ slug }) {
    const found = await repository(slug, ISSUES_QUERY);
    return {
      items: [...nodes(found.open), ...nodes(found.closed)].map((node) => issueFrom(node, text(slug))),
      totals: { open: total(found.open), merged: 0, closed: total(found.closed) },
    };
  }

  return { githubRepositories, githubPullRequests, githubIssues, gitGraphPulls };
}
