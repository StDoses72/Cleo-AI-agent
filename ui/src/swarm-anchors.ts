import { translator } from "../electron/i18n.mjs";
import { cleoTool } from "./cleo-tools.mjs";
import type { SwarmRun, TimelineItem } from "./types";

/** Where a conversation started a swarm: the user's `/swarm` message, or an agent's `cleo.swarm_start` call. */
interface Launch {
  item: TimelineItem;
  /** The clock time (minutes of the day) its turn began at, and the next turn after it. */
  start?: number;
  end?: number;
}

// A retry takes up the swarm that is already there; it starts none.
const RETRIES = (["zh-CN", "en"] as const).map(language => translator(language)("experiments.retry"));
const isRetry = (content: string) => RETRIES.includes(content) || /^\/swarm\s+retry\s/.test(content);

const clock = (time: string) => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
};
/** `a` comes before `b` on the clock. Messages show no date, so under half a day counts. */
const earlier = (a: number, b: number) => {
  const gap = (b - a + 1440) % 1440;
  return gap > 0 && gap < 720;
};

/** Purpose: Find where swarms were started among the loaded items, in timeline order. */
export function swarmLaunches(items: TimelineItem[]): Launch[] {
  const launches: Launch[] = [];
  let start: number | undefined;
  let turn: Launch[] = [];
  for (const item of items) {
    if (item.type === "message" && item.role === "user" && !item.steer) {
      start = clock(item.time);
      for (const launch of turn) launch.end = start;
      turn = [];
      if (!/^\/swarm\s/.test(item.content) || isRetry(item.content)) continue;
    } else if (item.type !== "tool" || cleoTool(item.name) !== "cleo.swarm_start") continue;
    const launch = { item, start };
    launches.push(launch);
    turn.push(launch);
  }
  return launches;
}

/** Purpose: Put each swarm where the conversation started it.
 * A swarm records the item it was started from (`anchorItemId`): the user's `/swarm` message, or the
 * agent's `cleo.swarm_start` call, named by its turn until the call is reported. One whose item is
 * not loaded is loose. Swarms from before that was recorded are placed by working it out: a
 * `cleo.swarm_start` call whose result names the swarm is that swarm's; the others go to the
 * remaining starting points in order, oldest to oldest, skipping a pair the clock rules out (a swarm
 * from before the turn began or after the next one did).
 * Input: the loaded items, the conversation's swarms, and whether history before the items is not
 * loaded: then the newest swarms are the ones in view, and pairing runs from the end.
 * Output: `placed` maps an item id to the swarms started there, oldest first; `loose` are the
 * swarms with no starting point among the items.
 */
export function anchorSwarms(items: TimelineItem[], runs: SwarmRun[], fromEnd = false) {
  const placed = new Map<string, SwarmRun[]>();
  const taken = new Set<string>();
  const put = (launch: Launch, run: SwarmRun) => {
    placed.set(launch.item.id, [...placed.get(launch.item.id) ?? [], run]);
    taken.add(run.id);
  };
  const oldestFirst = [...runs].sort((a, b) => a.createdAt - b.createdAt);
  const launches = swarmLaunches(items);
  const used = new Set<string>();
  for (const run of oldestFirst) {
    const anchor = run.anchorItemId ?? run.anchorTurnId;
    if (!anchor) continue;
    // Its turn, until the call is reported: the call in that turn, or else where the turn begins.
    const launch = launches.find(({ item }) => item.id === anchor)
      ?? launches.find(({ item }) => item.turnId === anchor && !used.has(item.id));
    const turn = run.anchorTurnId ?? anchor;
    const item = launch?.item ?? items.find(candidate => candidate.id === anchor)
      ?? items.find(candidate => candidate.id === turn || candidate.turnId === turn);
    if (!item) continue;
    used.add(item.id);
    placed.set(item.id, [...placed.get(item.id) ?? [], run]);
    taken.add(run.id);
  }
  const open: Launch[] = [];
  for (const launch of launches) {
    const { item } = launch;
    if (used.has(item.id)) continue;
    if (item.type === "tool" && item.output) {
      const named = oldestFirst.find(run => !taken.has(run.id) && !run.anchorItemId && item.output!.includes(run.id));
      if (named) { put(launch, named); continue; }
      // A finished call whose whole result names no swarm of this conversation started none.
      if (item.status !== "running" && !item.more?.output) continue;
    }
    open.push(launch);
  }
  const rest = oldestFirst.filter(run => !taken.has(run.id) && !run.anchorItemId);
  /** Negative: the swarm is older than the launch's turn. Positive: newer. Zero: it may be its swarm. */
  const side = (run: SwarmRun, launch: Launch) => {
    const created = new Date(run.createdAt);
    const at = created.getHours() * 60 + created.getMinutes();
    if (launch.start !== undefined && earlier(at, launch.start)) return -1;
    // Made in the minute the next turn began, it is that turn's: a swarm is made as a turn starts.
    if (launch.end !== undefined && (earlier(launch.end, at) || (at === launch.end && at !== launch.start))) return 1;
    return 0;
  };
  let launch = fromEnd ? open.length - 1 : 0;
  let run = fromEnd ? rest.length - 1 : 0;
  const step = fromEnd ? -1 : 1;
  while (open[launch] && rest[run]) {
    const where = side(rest[run], open[launch]) * step;
    if (!where) { put(open[launch], rest[run]); launch += step; run += step; }
    // The swarm lies behind this launch on the way: its own starting point is not loaded.
    else if (where < 0) run += step;
    else launch += step;
  }
  return { placed, loose: oldestFirst.filter(item => !taken.has(item.id)) };
}

/** One card per originating turn. Keep each underlying batch for its own retry and export.
 * A compacted or off-page launch still has the backend turn id, never the newest user's id. */
export function swarmTurns(items: TimelineItem[], runs: SwarmRun[], fromEnd: boolean) {
  const anchors = anchorSwarms(items, runs, fromEnd).placed;
  const origins = new Map<string, { at: string; turn: string }>();
  let user: string | undefined;
  for (const item of items) {
    if (item.type === "message" && item.role === "user" && !item.steer) user = item.turnId ?? item.id;
    for (const run of anchors.get(item.id) ?? []) {
      origins.set(run.id, { at: item.id, turn: run.anchorTurnId ?? item.turnId ?? user ?? item.id });
    }
  }
  const grouped = new Map<string, SwarmRun[]>();
  for (const run of [...runs].sort((a, b) => a.createdAt - b.createdAt)) {
    const key = origins.get(run.id)?.turn ?? run.anchorTurnId ?? run.anchorItemId ?? run.id;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(run);
  }
  return [...grouped].map(([turn, batches]) => {
    const at = batches.map(batch => origins.get(batch.id)?.at).find(Boolean);
    const first = batches[0];
    const status = ["running", "queued", "failed", "cancelled"].find(state => batches.some(b => b.status === state)) ?? "completed";
    const run = batches.length === 1 ? first : { ...first, status,
      tasks: batches.flatMap(batch => batch.tasks.map(task => ({ ...task, id: batch.id + "/" + task.id }))),
    };
    return { turn, at, run, batches };
  }).reverse();
}
