import { useMemo } from "react";
import { swarmTurns, swarmLaunches } from "../swarm-anchors";
import type { SwarmRun, Thread, TimelineItem } from "../types";
import { useSwarms } from "./SubtaskList";

export interface SubtaskGroup {
  id: string;
  run?: SwarmRun;
  batches?: SwarmRun[];
  threads: Thread[];
  title?: string;
  number?: number;
}

export type SubtaskBoard = ReturnType<typeof useSubtaskBoard>;

/** One subscription for both the transcript and Details, including unloaded turns. */
export function useSubtaskBoard(thread: Thread | null, all: Thread[], running: boolean, details: boolean) {
  const sessions = useMemo(() => all.filter(t => t.parentId === thread?.id && t.routingTaskId), [all, thread?.id]);
  const items = thread?.items;
  const starts = useMemo(() => swarmLaunches(items ?? []).map(l => l.item.id).join("\n"), [items]);
  // Tool events may be folded into a generic native call. Subscribe from turn start,
  // even before a child session or an identifiable swarm_start reaches the timeline.
  const host = thread && !thread.workflowSession && (running || details || thread.backgroundRunId || sessions.length || starts || !thread.routingTaskId)
    ? { threadId: thread.id, running: running || Boolean(thread.backgroundRunId) } : undefined;
  const runs = useSwarms(host, starts);
  return useMemo(() => {
    const before = Boolean(thread?.history?.hasBefore);
    // A cancellation can reach the board before the workspace drops its cached child.
    // Only unassigned sessions (e.g. the manual planner) need a fallback row.
    const assigned = new Set(runs?.flatMap(run => run.tasks.map(task => task.threadId)));
    const children = sessions.filter(child => !runs || !child.swarmId || assigned.has(child.id));
    const turns = swarmTurns(items ?? [], runs ?? [], before);
    const groups: SubtaskGroup[] = turns.map(({run, batches}) => ({ id: run.id, run, batches, threads: [] }));
    const byTurn = new Map(turns.map(({turn}, i) => [turn, groups[i]]));
    const anchors = new Map<string, SubtaskGroup[]>();
    turns.forEach(({at}, i) => {
      if (at) anchors.set(at, [...anchors.get(at) ?? [], groups[i]]);
    });
    const byChild = new Map<string, SubtaskGroup>();
    for (const group of groups) for (const task of group.run!.tasks) {
      if (task.threadId && !byChild.has(task.threadId)) byChild.set(task.threadId, group);
    }
    const extra = new Map<string, SubtaskGroup>();
    for (const child of children) {
      const turn = child.swarmTurnId;
      const group = byChild.get(child.id) ?? (turn
        ? byTurn.get(turn)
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
    const seen = new Set<string>();
    let number = 0;
    let user: Extract<TimelineItem, {type: "message"}> | undefined;
    for (const item of items ?? []) {
      if (item.type === "message" && item.role === "user" && !item.steer) {
        user = item;
        number++;
      }
      const here = anchors.get(item.id) ?? [];
      const pending = extra.get(item.id) ?? (item.turnId ? extra.get(item.turnId) : undefined);
      if (pending && !seen.has(pending.id)) {
        here.push(pending);
        seen.add(pending.id);
      }
      if (!here.length) continue;
      for (const group of here) {
        group.title = user?.content.replace(/^\/swarm\s*/, "").trim();
        group.number = !before && number ? number : undefined;
      }
      placed.set(item.id, here);
    }
    // Unknown/off-page origins remain accessible in Details without floating to the bottom.
    return { groups: [...extra.values(), ...groups], placed, children, host,
      active: turns.find(({run}) => run.status === "running" || run.status === "queued")?.run };
  }, [runs, sessions, items, thread?.history?.hasBefore, host?.threadId, host?.running]);
}
