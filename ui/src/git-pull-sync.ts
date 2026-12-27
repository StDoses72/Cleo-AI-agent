import type { TimelineItem } from "./types";

export type GitSyncStatus = "synced" | "no_remote" | "unrelated" | "failed";
export const graphSyncEvent = "cleo:git-synced";

export function notifyGraph(root: string, status: GitSyncStatus) {
  if (status !== "unrelated") window.dispatchEvent(new CustomEvent(graphSyncEvent, { detail: { root, status } }));
}

// Only observe live successful creation calls. A PR link in a message, history,
// or a tool that merely looked up a PR must never trigger a fetch.
export function createdPullUrl(item: TimelineItem) {
  if (item.type !== "tool" || item.status !== "done" || (item.exitCode ?? 0) !== 0 || !item.output) return;
  const create = /(?:^|[._/:])create_pull_request$/i.test(item.name)
    || /(?:^|[;&|\n])\s*gh\s+pr\s+create(?:\s|$)/.test(item.command)
    || /\btools\.mcp__codex_apps__github_create_pull_request\s*\(/.test(item.command);
  if (!create) return;
  return item.output.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?![\w/.-])/i)?.[0];
}
