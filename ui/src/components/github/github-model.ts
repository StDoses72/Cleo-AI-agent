import type { GitHubIssue, GitHubPullRequest } from "../../github-types";

/** What an open pull request needs, and from whom. Listed in the order the sections are shown:
 * what waits on the viewer first, then what the viewer waits on, then everybody else's. */
export const pullSections = ["review", "action", "ready", "waiting", "draft", "other"] as const;
export type PullSection = typeof pullSections[number];

/** Purpose: Put an open pull request under the one heading that says what happens next.
 * Input: the pull request and the login GitHub is read as (null when unknown: every pull request
 * then counts as the viewer's own, and none as asked of them).
 * Output: "review" when the viewer's review is asked for; for the viewer's own: "draft", then
 * "action" (a failed check or requested changes), "ready" (nothing running or failed and no review
 * outstanding), otherwise "waiting"; "other" for the rest. */
export function pullSection(pull: GitHubPullRequest, viewer: string | null): PullSection {
  const own = !viewer || pull.author === viewer;
  if (!own) return viewer && pull.reviewers.includes(viewer) ? "review" : "other";
  if (pull.draft) return "draft";
  if (pull.checks.failed > 0 || pull.review === "changes_requested") return "action";
  if (pull.checks.pending === 0 && pull.review !== "review_required") return "ready";
  return "waiting";
}

/** Purpose: Split items into the named groups, keeping both the groups' order and the items' own. */
export function grouped<T, K extends string>(items: T[], order: readonly K[], key: (item: T) => K): { key: K; items: T[] }[] {
  const groups = new Map<K, T[]>(order.map((name) => [name, []]));
  for (const item of items) groups.get(key(item))?.push(item);
  return order.map((name) => ({ key: name, items: groups.get(name) ?? [] }));
}

/** The orders a list can be put in: what changed last, what was opened last, what is talked about most. */
export const sortOrders = ["updated", "created", "comments"] as const;
export type SortOrder = typeof sortOrders[number];

/** Purpose: A copy of the list in the chosen order, largest first; ties keep the newer number first. */
export function sorted<T extends GitHubIssue | GitHubPullRequest>(items: T[], order: SortOrder): T[] {
  const weight = (item: T) => order === "comments" ? item.comments : Date.parse(order === "created" ? item.createdAt : item.updatedAt);
  return [...items].sort((a, b) => weight(b) - weight(a) || b.number - a.number);
}
