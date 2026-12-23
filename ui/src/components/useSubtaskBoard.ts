import { useMemo } from "react";
import { anchorSwarms, swarmLaunches } from "../swarm-anchors";
import type { SwarmRun, Thread, TimelineItem } from "../types";
import { useSwarms } from "./SubtaskList";

export interface SubtaskGroup {
  id: string;
  run?: SwarmRun;
  threads: Thread[];
  title?: string;
  number?: number;
}

export type SubtaskBoard = ReturnType<typeof useSubtaskBoard>;

/** One subscription for both the transcript and Details, including unloaded turns. */
export function useSubtaskBoard(thread: Thread | null, all: Thread[], running: boolean, details: boolean) {
  const children = useMemo(() => all.filter(t => t.parentId === thread?.id && t.routingTaskId), [all, thread?.id]);
  const items = thread?.items;
  const starts = useMemo(() => swarmLaunches(items ?? []).map(l => l.item.id).join("\n"), [items]);
  const host = thread && !thread.workflowSession && (details || thread.backgroundRunId || children.length || starts)
    ? { threadId: thread.id, running: running || Boolean(thread.backgroundRunId) } : undefined;
  const runs = useSwarms(host, starts);
  return useMemo(() => {
    const ordered = [...runs ?? []].sort((a, b) => b.createdAt - a.createdAt);
    const groups: SubtaskGroup[] = ordered.map(run => ({ id: run.id, run, threads: [] }));
    const byRun = new Map(groups.map(group => [group.id, group]));
    const byChild = new Map<string, SubtaskGroup>();
    for (const group of groups) for (const task of group.run!.tasks) {
      if (task.threadId && !byChild.has(task.threadId)) byChild.set(task.threadId, group);
    }
    const extra = new Map<string, SubtaskGroup>();
    for (const child of children) {
      const turn = child.swarmTurnId;
      const group = byChild.get(child.id) ?? (turn
        ? groups.find(g => (g.run?.anchorTurnId ?? g.run?.anchorItemId) === turn)
        : child.swarmRole === "planner" && child.lastQueryAt
          ? groups.findLast(g => g.run!.createdAt >= child.lastQueryAt!) : undefined);
      if (group) group.threads.push(child);
      else if (runs) {
        const id = turn || "unassigned";
        if (!extra.has(id)) extra.set(id, { id, threads: [] });
        extra.get(id)!.threads.push(child);
      }
    }
    const placed = new Map<string, SubtaskGroup[]>();
    const before = Boolean(thread?.history?.hasBefore);
    const anchors = anchorSwarms(items ?? [], ordered, before).placed;
    let number = 0;
    let user: Extract<TimelineItem, {type: "message"}> | undefined;
    for (const item of items ?? []) {
      if (item.type === "message" && item.role === "user" && !item.steer) {
        user = item;
        number++;
      }
      const here = (anchors.get(item.id) ?? []).map(run => byRun.get(run.id)!);
      const pending = extra.get(item.id);
      if (pending) here.push(pending);
      if (!here.length) continue;
      for (const group of here) {
        group.title = user?.content.replace(/^\/swarm\s*/, "").trim();
        group.number = !before && number ? number : undefined;
      }
      placed.set(item.id, here);
    }
    // Unknown/off-page origins remain accessible in Details without floating to the bottom.
    return { groups: [...extra.values(), ...groups], placed, children, host,
      active: ordered.find(run => run.status === "running") };
  }, [runs, children, items, thread?.history?.hasBefore, host?.threadId, host?.running]);
}
