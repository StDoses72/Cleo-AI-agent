import { Ban, ChevronRight, Circle, CircleAlert, CircleCheck, GitFork, LoaderCircle, RotateCcw, Square, Workflow } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { t as tr } from "../../electron/i18n.mjs";
import { harnessLabel } from "../runtime-labels";
import { cleoClient } from "../services/cleoClient";
import type { SwarmRun, SwarmTask, Thread } from "../types";
import type { WorkflowDefinition } from "../workflow-types";
import { modelLabel } from "./model-settings/catalog";

/** What a conversation that can hold swarms adds to their cards: what can be done with a swarm. */
export interface SwarmHost {
  threadId: string;
  /** The conversation is busy: its swarms are read again as it goes, and nothing can be started. */
  running: boolean;
  /** Send a command to the conversation; absent where one may not be sent. */
  onCommand?: (command: string) => void;
  /** Open the workflow drafted from a finished swarm. */
  onKeep?: (definition: WorkflowDefinition) => void;
}

/** Purpose: The conversation's swarms, newest first: read once, again every moment while work is
 * going, and at once when `starts` changes (the conversation shows a new place a swarm starts at).
 * `null` until the first read is back; a read that fails leaves what was read before. */
export function useSwarms(host: SwarmHost | undefined, starts = "") {
  const [read, setRead] = useState<{ threadId: string; runs: SwarmRun[] } | null>(null);
  const threadId = host?.threadId;
  const running = host?.running ?? false;
  useEffect(() => {
    if (!threadId) return;
    let current = true;
    let timer: number | undefined;
    const load = async () => {
      // The subtasks' own conversations still list when this fails; only the swarms are missing.
      const runs = await cleoClient.listSwarms(threadId).catch(() => undefined);
      if (!current) return;
      setRead(previous => {
        const kept = previous?.threadId === threadId ? previous : null;
        const next = runs ?? kept?.runs ?? [];
        return kept && JSON.stringify(kept.runs) === JSON.stringify(next) ? kept : { threadId, runs: next };
      });
      if (running || runs?.some(run => run.status === "running")) timer = window.setTimeout(load, 1500);
    };
    void load();
    return () => { current = false; window.clearTimeout(timer); };
  }, [threadId, running, starts]);
  return read && read.threadId === threadId ? read.runs : null;
}

type RowState = SwarmTask["status"] | "attention";
interface Row {
  key: string; part: string; state: RowState;
  /** The status icon and its visible caption share the same localized label. */
  label: string;
  /** Who does it: role, harness and model. */
  by: string;
  threadId?: string; failure?: string; hint?: string;
}

const icons = { queued: Circle, running: LoaderCircle, completed: CircleCheck, failed: CircleAlert, attention: CircleAlert, blocked: Ban, cancelled: Ban };

function taskState(status: SwarmTask["status"]) {
  switch (status) {
    case "queued": return tr("swarms.queued");
    case "running": return tr("swarms.running");
    case "completed": return tr("swarms.completed");
    case "failed": return tr("swarms.failed");
    case "blocked": return tr("swarms.blocked");
    default: return tr("swarms.cancelled");
  }
}

const doneBy = (role?: SwarmTask["role"], provider?: string, model?: string | null) => [
  role ? tr(`swarms.${role}`) : "",
  provider ? harnessLabel({ provider, model: "" }) : "",
  model ? modelLabel(model) : "",
].filter(Boolean).join(" · ");

/** What its own conversation says about a subtask: it waits on the user before anything else. */
function threadState(thread: Thread): Pick<Row, "state" | "label"> | null {
  if (thread.waitingFor === "approval") return { state: "attention", label: tr("threadsidebar.awaiting_approval") };
  if (thread.waitingFor === "question") return { state: "attention", label: tr("conversation.waiting_for_an_answer") };
  return null;
}

function threadRow(thread: Thread): Row {
  const state: RowState = thread.status === "running" ? "running" : thread.status === "completed" ? "completed"
    : thread.status === "attention" ? "attention" : "queued";
  return {
    key: thread.id, part: thread.title, threadId: thread.id, hint: thread.summary,
    by: doneBy(thread.swarmRole, thread.runtime?.provider, thread.runtime?.model),
    state, label: state === "attention" ? tr("threadsidebar.needs_attention") : taskState(state),
    ...threadState(thread),
  };
}

function taskRow(task: SwarmTask, thread: Thread | undefined): Row {
  return {
    key: task.id, part: task.part || thread?.title || task.id, threadId: task.threadId, failure: task.error,
    hint: thread?.summary || task.output,
    by: doneBy(task.role ?? thread?.swarmRole, task.provider ?? thread?.runtime?.provider, task.model ?? thread?.runtime?.model),
    state: task.status, label: taskState(task.status),
    ...(thread ? threadState(thread) : null),
  };
}

/** Purpose: The work a conversation handed out in one swarm, as a card where the swarm was started:
 * a heading that says how far it is, and under it one row a task, opening that task's conversation.
 * Without a swarm it lists subtasks that belong to none.
 * Input: `subtasks` are the conversations of the listed work: a swarm's tasks find theirs by id,
 * any other comes first as a row of its own. `open` is the reader's choice, when they made one:
 * otherwise the card is open until all of its work is done.
 */
export function SubtaskList({ run, subtasks, onOpen, swarm, open, onToggle }: {
  run?: SwarmRun;
  subtasks: Thread[];
  onOpen?: (threadId: string) => void;
  swarm?: SwarmHost;
  open?: boolean;
  onToggle: (open: boolean) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const listId = useId();

  const threads = new Map(subtasks.map(thread => [thread.id, thread]));
  const tasks = (run?.tasks ?? []).map(task => taskRow(task, task.threadId ? threads.get(task.threadId) : undefined));
  const assigned = new Set(tasks.map(row => row.threadId));
  const rows = [...subtasks.filter(thread => !assigned.has(thread.id)).map(threadRow), ...tasks];
  if (!rows.length) return null;

  // A swarm is counted by its tasks; whoever planned it is listed with them, not counted.
  const counted = run ? tasks : rows;
  const done = counted.filter(row => row.state === "completed").length;
  const status = run?.status ?? (rows.some(row => row.state === "running") ? "running" : "");
  const expanded = open ?? (status === "running" || done < counted.length);
  const state = status === "running" ? tr("swarms.running") : status === "failed" ? tr("swarms.failed")
    : status === "cancelled" ? tr("swarms.cancelled") : "";

  const keep = async () => {
    if (!swarm?.onKeep || !run || saving || !cleoClient.workflows) return;
    setSaving(true);
    setError("");
    try {
      const draft = await cleoClient.workflows.fromSwarm(swarm.threadId, run.id);
      if (mounted.current) swarm.onKeep(draft);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (mounted.current) setSaving(false);
    }
  };
  // One action for the swarm as it stands: take up what did not finish, or keep what worked.
  const idle = Boolean(swarm && run && !swarm.running && run.status !== "running");
  const action = !idle || !run ? null
    : (run.status === "failed" || run.status === "cancelled") && swarm?.onCommand ? (
      <button type="button" data-testid="swarm-retry" title={tr("swarms.retry_warning")} onClick={() => swarm.onCommand?.(`/swarm retry ${run.id}`)}>
        <RotateCcw size={12} />{tr("app.retry")}
      </button>
    ) : run.status === "completed" && swarm?.onKeep && cleoClient.workflows ? (
      <button type="button" data-testid="swarm-save" disabled={saving} onClick={() => void keep()}>
        {saving ? <LoaderCircle size={12} className="spin" /> : <Workflow size={12} />}{tr("swarms.keep")}
      </button>
    ) : null;

  return (
    <section className="subtask-list" data-testid="subtask-list" data-swarm={run?.id} data-status={status || undefined} aria-label={tr("conversation.subtasks")}>
      <header>
        <button type="button" className="subtask-toggle" aria-expanded={expanded} aria-controls={listId} onClick={() => onToggle(!expanded)}>
          <GitFork size={13} aria-hidden="true" />
          <span>{tr("conversation.subtasks")}</span>
          <small>{done}/{counted.length}</small>
          {state ? <small data-state={status}>{state}</small> : null}
          <ChevronRight className={`work-group-chevron ${expanded ? "rotated" : ""}`} size={13} aria-hidden="true" />
        </button>
        {action}
      </header>
      {expanded ? <div className="subtask-rows" id={listId}>
        {rows.map((row) => {
          const Icon = icons[row.state];
          return (
            <button type="button" className="subtask-row" key={row.key} data-testid="swarm-task" data-status={row.state}
              disabled={!row.threadId || !onOpen} title={row.failure || row.hint}
              onClick={() => row.threadId && onOpen?.(row.threadId)}>
              <Icon size={13} className={row.state === "running" ? "spin" : undefined} role="img" aria-label={row.label} />
              <strong>{row.part}</strong>
              <small>{row.by}</small>
              <em aria-hidden="true" data-label={row.label} />
              {row.threadId ? <ChevronRight size={13} aria-hidden="true" /> : <span />}
              {row.failure ? <p>{row.failure}</p> : null}
            </button>
          );
        })}
      </div> : null}
      {error ? <p className="subtask-error" role="alert">{error}</p> : null}
    </section>
  );
}

/** Purpose: One line above the composer while a swarm runs: how far it is, and the way to its card. */
export function SwarmProgress({ run, onShow, onStop }: { run?: SwarmRun; onShow: () => void; onStop?: () => void }) {
  const done = run?.tasks.filter(task => task.status === "completed").length;
  return (
    <div className="swarm-progress">
      <button type="button" data-testid="swarm-progress" disabled={!run} title={tr("swarms.show")} onClick={onShow}>
        <LoaderCircle className="spin" size={13} aria-hidden="true" />
        <span>{tr("conversation.subtasks")}</span>
        {run && <small>{done}/{run.tasks.length}</small>}
      </button>
      {onStop && <button type="button" data-testid="stop-swarm" title={tr("swarms.stop")} aria-label={tr("swarms.stop")} onClick={onStop}>
        <Square size={11} fill="currentColor" />
      </button>}
    </div>
  );
}
