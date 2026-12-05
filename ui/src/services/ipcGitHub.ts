import type {
  GitHubClient,
  GitHubIssue,
  GitHubListing,
  GitHubProject,
  GitHubPullRequest,
  GitHubRepositories,
  GitHubRepository,
  GitHubUnavailable,
} from "../github-types";
import type { SourceControlOp } from "../types";

type Git = <T>(op: SourceControlOp, params: Record<string, unknown>) => Promise<T>;

/** Which conversation was started from which issue, by `owner/name#number`. Kept on this device:
 * GitHub knows nothing of it. */
const TASKS_KEY = "cleo-github-issue-tasks";

function issueTasks(): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(TASKS_KEY) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch { return {}; }
}

/** GitHub as the signed-in `gh` on this machine reads it, through the desktop's git channel. */
export class IpcGitHubClient implements GitHubClient {
  constructor(private readonly git: Git) {}

  async repositories(projects: GitHubProject[], activeProjectId: string): Promise<GitHubRepositories> {
    const folders = projects.filter((project) => project.path);
    const { unavailable, viewer, slugs } = await this.git<{ unavailable: GitHubUnavailable | null; viewer: string | null; slugs: (string | null)[] }>(
      "githubRepositories", { roots: folders.map((project) => project.path) });
    const repositories: GitHubRepository[] = [];
    folders.forEach((project, index) => {
      const slug = slugs[index];
      if (!slug) return;
      const known = repositories.find((item) => item.slug.toLowerCase() === slug.toLowerCase());
      if (!known) repositories.push({ slug, projectId: project.id, projectName: project.name });
      else if (project.id === activeProjectId) Object.assign(known, { projectId: project.id, projectName: project.name });
    });
    return { unavailable, viewer, repositories };
  }

  pullRequests(slug: string): Promise<GitHubListing<GitHubPullRequest>> {
    return this.git("githubPullRequests", { slug });
  }

  async issues(slug: string): Promise<GitHubListing<GitHubIssue>> {
    const listing = await this.git<GitHubListing<Omit<GitHubIssue, "taskThreadId">>>("githubIssues", { slug });
    const tasks = issueTasks();
    return { ...listing, items: listing.items.map((issue) => ({ ...issue, taskThreadId: tasks[`${slug.toLowerCase()}#${issue.number}`] ?? null })) };
  }

  async linkTask(slug: string, issue: number, threadId: string): Promise<void> {
    try { localStorage.setItem(TASKS_KEY, JSON.stringify({ ...issueTasks(), [`${slug.toLowerCase()}#${issue}`]: threadId })); } catch { /* the link is a convenience */ }
  }
}
