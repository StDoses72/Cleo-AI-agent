import type { GitHubPullRequest } from "../github-types";

export type GraphPull = Pick<GitHubPullRequest, "number" | "title" | "state" | "draft" | "url"> & {
  head: string; merge: string | null;
};

export function pullsByCommit(pulls: GraphPull[]) {
  const result = new Map<string, GraphPull[]>();
  for (const pull of pulls) {
    for (const sha of new Set([pull.head, pull.merge])) {
      if (sha) result.set(sha, [...(result.get(sha) ?? []), pull]);
    }
  }
  return result;
}

export type GitRef = { type: "branch" | "remote" | "tag"; name: string };
export type GitRow = {
  sha: string; parents: string[]; author: string; subject: string; time: number; refs: GitRef[];
};
export type HistoryCursor = { offset: number; tail: string; snapshot: string };
export type HistoryPage = {
  repository: boolean; head?: string | null; branch?: string | null; stale?: boolean;
  commits: GitRow[]; cursor: HistoryCursor | null;
};
export type GitFile = { path: string; status: string; binary: boolean; additions: number; deletions: number };
export type GitDetail = Pick<GitRow, "sha" | "parents" | "author" | "time"> & { message: string; files: GitFile[]; totalFiles: number };
export type GitPatch = { patch: string; truncated: boolean };

export type Track = { id: number; column: number; name: string; color: string };
export type GraphRow = {
  commit: GitRow; track: Track; through: Track[]; incoming: Track[]; outgoing: Track[];
};

const palette = ["#609eff", "#34c98b", "#b892fa", "#f1aa4d", "#44bada", "#e77ca3", "#93bf46", "#f28969"];

function label(commit: GitRow | undefined, head: string | null, branch: string | null) {
  if (!commit) return "";
  if (commit.sha === head) return branch || "HEAD";
  return commit.refs.find(r => r.type === "branch")?.name ?? commit.refs.find(r => r.type === "tag")?.name
    ?? commit.refs[0]?.name ?? "";
}

/** Topological order guarantees children before parents. Reserve a column for
 * each pending parent until its own row arrives, even across page boundaries.
 * No decision about a column or color depends on later pages. */
export function layoutGraph(commits: GitRow[], head: string | null, branch: string | null) {
  const bySha = new Map(commits.map(c => [c.sha, c]));
  const pending = new Map<number, { sha: string; track: Track }>();
  let serial = 0, width = 1;
  function newTrack(sha: string, fallback = ""): Track {
    let column = 0;
    while (pending.has(column)) column++;
    width = Math.max(width, column + 1);
    const colors = new Set(Array.from(pending.values(), v => v.track.color));
    const id = serial++;
    const color = palette.map((_, i) => palette[(id + i) % palette.length]).find(c => !colors.has(c))
      ?? `hsl(${(id * 137.508) % 360} 68% 64%)`;
    return { id, column, color, name: label(bySha.get(sha), head, branch) || fallback || sha.slice(0, 8) };
  }

  const rows: GraphRow[] = commits.map(commit => {
    const through: Track[] = [], incoming: Track[] = [];
    for (const [column, edge] of pending) {
      if (edge.sha !== commit.sha) through.push(edge.track);
      else { incoming.push(edge.track); pending.delete(column); }
    }
    // At a fork the leftmost continuing lane survives. Other lanes terminate
    // here, so older independent tips can now occupy their columns.
    incoming.sort((a, b) => a.column - b.column);
    const track = incoming[0] ?? newTrack(commit.sha);
    const outgoing = commit.parents.map((sha, index) => {
      const source = index === 1 && /^Merge\b/.test(commit.subject)
        ? commit.subject.match(/ from [^/]+\/(.+)$/)?.[1] ?? commit.subject.match(/branch '([^']+)'/)?.[1] : "";
      const line = index ? newTrack(sha, source) : track;
      pending.set(line.column, { sha, track: line });
      return line;
    });
    return { commit, track, through, incoming, outgoing };
  });
  return { rows, width };
}
