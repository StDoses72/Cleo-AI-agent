import { useEffect, useRef } from "react";
import type { GitHubClient } from "../../github-types";

export interface IssueRef { slug: string; number: number; url: string }
interface Waiting extends IssueRef {
  projectId: string;
  /** The conversations there were when the draft's first message left; null until it does. */
  before: Set<string> | null;
}

/** Purpose: Record which conversation was started from which issue. A task started from an issue
 * opens as a draft whose first message names the issue; the conversation that message creates
 * becomes the issue's task, in the issue's project or in a worktree made for the task. A draft sent
 * without the issue's address was turned into another task. */
export function useIssueTask(client: GitHubClient | undefined, active: { threadId: string | null; projectId: string },
  threads: { id: string }[] | undefined) {
  const waiting = useRef<Waiting | null>(null);
  useEffect(() => {
    const draft = waiting.current;
    if (!draft?.before || !active.threadId || draft.before.has(active.threadId)) return;
    if (!threads?.some((item) => item.id === active.threadId)) return;
    waiting.current = null;
    void client?.linkTask(draft.slug, draft.number, active.threadId);
  }, [client, active.threadId, threads]);
  return {
    /** A draft was opened in a project for an issue. */
    started(issue: IssueRef, projectId: string) { waiting.current = { ...issue, projectId, before: null }; },
    /** A message is leaving the composer. */
    sending(prompt: string) {
      const draft = waiting.current;
      if (!draft || active.threadId !== null) return;
      if (prompt.includes(draft.url)) draft.before = new Set(threads?.map((item) => item.id));
      // Another draft's message: the conversation it starts is not this issue's.
      else if (active.projectId === draft.projectId) waiting.current = null;
      else draft.before = null;
    },
  };
}
