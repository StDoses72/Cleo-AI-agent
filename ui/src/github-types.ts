/** Pull requests and issues of the repositories behind the user's projects, as GitHub reports them. */

/** A GitHub repository that one of the user's project folders is a checkout of. */
export interface GitHubRepository {
  /** `owner/name`. */
  slug: string;
  /** The project whose folder has this remote; a task started from an item runs there. */
  projectId: string;
  projectName: string;
}

/** What says which repository a project is: its folder. */
export interface GitHubProject {
  id: string;
  name: string;
  path: string;
}

export type GitHubItemKind = "pulls" | "issues";
export type PullRequestState = "open" | "merged" | "closed";
export type IssueState = "open" | "closed";

/** A label's name and its colour as GitHub gives it: six hex digits without "#". */
export interface GitHubLabel {
  name: string;
  color: string;
}

export interface GitHubPullRequest {
  number: number;
  title: string;
  state: PullRequestState;
  draft: boolean;
  author: string;
  branch: string;
  base: string;
  labels: GitHubLabel[];
  comments: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  checks: { passed: number; failed: number; pending: number };
  /** GitHub's review decision; null where the repository asks for no review. */
  review: "approved" | "changes_requested" | "review_required" | null;
  /** People whose review is still asked for. */
  reviewers: string[];
  /** Numbers of the issues, in the same repository, that merging this pull request closes. */
  closes: number[];
  createdAt: string;
  updatedAt: string;
  url: string;
  body: string;
}

/** What an issue row needs to know about a pull request that closes it. */
export interface GitHubLinkedPullRequest {
  number: number;
  title: string;
  state: PullRequestState;
  draft: boolean;
  checks: { passed: number; failed: number; pending: number };
}

export interface GitHubIssue {
  number: number;
  title: string;
  state: IssueState;
  /** Why a closed issue was closed; null while open or where GitHub does not say. */
  closedAs: "completed" | "not_planned" | "duplicate" | null;
  author: string;
  assignees: string[];
  labels: GitHubLabel[];
  comments: number;
  /** The pull requests GitHub lists as closing this issue. */
  pullRequests: GitHubLinkedPullRequest[];
  /** The conversation of the task started from this issue in Cleo on this device, where one was. */
  taskThreadId: string | null;
  createdAt: string;
  updatedAt: string;
  url: string;
  body: string;
}

/** Why GitHub cannot be read on this machine: no `gh` command, or `gh` is not signed in. */
export type GitHubUnavailable = "not_installed" | "signed_out";

export interface GitHubRepositories {
  unavailable: GitHubUnavailable | null;
  /** The login GitHub is read as: what "yours" and "asked of you" are measured against. */
  viewer: string | null;
  repositories: GitHubRepository[];
}

/** One read of a repository's pull requests or issues: every state at once, the open ones and the
 * most recently updated of the others. */
export interface GitHubListing<T> {
  items: T[];
  /** How many GitHub has in each state, which can be more than `items` holds. */
  totals: Record<PullRequestState, number>;
}

/** Absent on a backend that does not read GitHub, and the entries are not offered. */
export interface GitHubClient {
  /** The repositories behind the given projects. Two projects on one repository count once, as
   * the active project where it is one of them. */
  repositories(projects: GitHubProject[], activeProjectId: string): Promise<GitHubRepositories>;
  pullRequests(slug: string): Promise<GitHubListing<GitHubPullRequest>>;
  issues(slug: string): Promise<GitHubListing<GitHubIssue>>;
  /** Record the conversation of the task started from an issue. */
  linkTask(slug: string, issue: number, threadId: string): Promise<void>;
}
