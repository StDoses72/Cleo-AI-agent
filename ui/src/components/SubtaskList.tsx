import { Ban, ChevronRight, ChevronUp, CircleDashed, CircleAlert, CircleCheck, GitFork, LoaderCircle, RotateCcw, Square, Workflow } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { t as tr } from "../../electron/i18n.mjs";
import { harnessLabel } from "../runtime-labels";
import { cleoClient } from "../services/cleoClient";
import type { SwarmRun, SwarmTask, Thread } from "../types";
import type { SubtaskGroup } from "./useSubtaskBoard";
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
      if (running || runs?.some(run => run.status === "running" || run.status === "queued")) {
        timer = window.setTimeout(load, 1000);
      }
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
  by: string; provider?: string;
  threadId?: string; failure?: string; hint?: string;
}

const icons = { queued: CircleDashed, running: LoaderCircle, completed: CircleCheck, failed: CircleAlert, attention: CircleAlert, blocked: Ban, cancelled: Ban };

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
    : thread.status === "attention" ? "attention" : thread.status === "cancelled" ? "cancelled" : "queued";
  return {
    key: thread.id, part: thread.title, threadId: thread.id, hint: thread.summary,
    provider: thread.runtime?.provider,
    by: doneBy(thread.swarmRole, thread.runtime?.provider, thread.runtime?.model),
    state, label: state === "attention" ? tr("threadsidebar.needs_attention") : taskState(state),
    ...threadState(thread),
  };
}

function taskRow(task: SwarmTask, thread: Thread | undefined): Row {
  return {
    key: task.id, part: task.part || thread?.title || task.id, threadId: task.threadId, failure: task.error,
    hint: thread?.summary || task.output,
    provider: task.provider ?? thread?.runtime?.provider,
    by: doneBy(task.role ?? thread?.swarmRole, task.provider ?? thread?.runtime?.provider, task.model ?? thread?.runtime?.model),
    state: task.status, label: taskState(task.status),
    ...(thread ? threadState(thread) : null),
  };
}

function taskRows(run: SwarmRun | undefined, subtasks: Thread[]) {
  const threads = new Map(subtasks.map(thread => [thread.id, thread]));
  return (run?.tasks ?? []).map(task => taskRow(task, task.threadId ? threads.get(task.threadId) : undefined));
}

function subtaskRows(run: SwarmRun | undefined, subtasks: Thread[]) {
  const tasks = taskRows(run, subtasks);
  const assigned = new Set(tasks.map(row => row.threadId));
  const rows = [...subtasks.filter(thread => !assigned.has(thread.id)).map(threadRow), ...tasks];
  return { tasks, rows };
}

function ClientIcon({ provider }: { provider?: string }) {
  const key = provider?.toLowerCase();
  const glyph = key === "claude"
    ? <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M5.6 18.4 18.4 5.6M8.4 3.6l7.2 16.8M3.6 8.4l16.8 7.2M3.6 15.6l16.8-7.2M8.4 20.4l7.2-16.8" />
    : key === "codex"
      ? <><rect x="2" y="4" width="20" height="16" rx="4" /><path d="m6.5 9 3 3-3 3m6 0h4.5" /></>
      : ["gemini", "antigravity", "antigravity-sdk"].includes(key ?? "")
        ? <path d="M12 2Q13 11 22 12 13 13 12 22 11 13 2 12 11 11 12 2Z" fill="currentColor" />
        : <><rect x="3" y="6" width="18" height="14" rx="4" /><path d="M12 2v4M8 12v2m8-2v2" /></>;
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{glyph}</svg>;
}

/** Recent batches first, original assignment order within each batch, including queued work. */
export function SubtaskDetails({ groups, onOpen }: { groups: SubtaskGroup[]; onOpen?: (id: string) => void }) {
  const batches = groups.map(group => ({ group, ...subtaskRows(group.run, group.threads) }));
  const all = batches.flatMap(batch => batch.rows);
  const completed = (rows: Row[]) => rows.filter(row => row.state === "completed").length;
  return <section className="inspector-section task-details" data-testid="subtask-details">
    <div className="section-kicker"><GitFork size={14} /><span>{tr("conversation.subtasks")}</span>
      {all.length > 0 && <small>{tr("swarms.completed")} {completed(all)}/{all.length}</small>}
    </div>
    {!all.length && <p className="muted details-empty">{tr("swarms.none")}</p>}
    {batches.map(({ group, rows }) => {
      const title = group.title || group.run?.tasks[0]?.part || tr("conversation.subtasks");
      return <details key={group.id} open className="task-batch">
        <summary title={title}><ChevronRight size={14} /><strong>{title}</strong>
          {group.number ? <small>{tr("swarms.turn", {p0: group.number})}</small> : null}
          <small>{completed(rows)}/{rows.length}</small>
        </summary>
        {rows.map(row => {
          const Icon = icons[row.state];
          const name = row.provider === "antigravity" && /gemini/i.test(row.by) ? "Gemini"
            : row.provider ? harnessLabel({ provider: row.provider, model: "" }) : "";
          return <button type="button" key={row.key} className="task-entry" data-status={row.state}
            title={[row.part, row.by, row.failure || row.hint].filter(Boolean).join("\n")}
            disabled={!row.threadId || !onOpen} onClick={() => row.threadId && onOpen?.(row.threadId)}>
            <Icon aria-hidden="true" size={15} className={row.state === "running" ? "spin" : ""} />
            <strong>{row.part}</strong>
            {name && <small><ClientIcon provider={row.provider} />{name}</small>}
            <em>{row.label}</em>
          </button>;
        })}
      </details>;
    })}
  </section>;
}

/** Purpose: The work a conversation handed out in one swarm, as a card where the swarm was started:
 * a heading that says how far it is, and under it one row a task, opening that task's conversation.
 * Without a swarm it lists subtasks that belong to none.
 * Input: `subtasks` are the conversations of the listed work: a swarm's tasks find theirs by id,
 * any other comes first as a row of its own. `open` is the reader's choice, when they made one:
 * otherwise the card is open until all of its work is done.
 */
export function SubtaskList({ run, batches, subtasks, onOpen, swarm, open, onToggle }: {
  run?: SwarmRun;
  batches?: SwarmRun[];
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

  const { tasks, rows } = subtaskRows(run, subtasks);
  if (!rows.length) return null;

  // A swarm is counted by its tasks; whoever planned it is listed with them, not counted.
  const counted = run ? tasks : rows;
  const done = counted.filter(row => row.state === "completed").length;
  const status = run?.status ?? (rows.some(row => row.state === "running") ? "running" : "");
  const expanded = open ?? (status === "running" || done < counted.length);
  const state = status === "running" ? tr("swarms.running") : status === "failed" ? tr("swarms.failed")
    : status === "cancelled" ? tr("swarms.cancelled") : "";

  const keep = async (run: SwarmRun) => {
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
  const action = (run: SwarmRun, index: number) => !idle ? null
    : (run.status === "failed" || run.status === "cancelled") && swarm?.onCommand ? (
      <button type="button" key={run.id} data-testid="swarm-retry" title={tr("swarms.retry_warning")} onClick={() => swarm.onCommand?.(`/swarm retry ${run.id}`)}>
        <RotateCcw size={12} />{tr("app.retry")}{index ? ` · ${index}` : ""}
      </button>
    ) : run.status === "completed" && swarm?.onKeep && cleoClient.workflows ? (
      <button type="button" key={run.id} data-testid="swarm-save" disabled={saving} onClick={() => void keep(run)}>
        {saving ? <LoaderCircle size={12} className="spin" /> : <Workflow size={12} />}{tr("swarms.keep")}{index ? ` · ${index}` : ""}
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
        {batches && batches.length > 1
          ? batches.map((batch, i) => action(batch, i + 1))
          : run && action(run, 0)}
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
              <small>{row.provider && <ClientIcon provider={row.provider} />}{row.by}</small>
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

// Keep the meter in assignment order, even as the list brings requests to the top.
const priority: Record<RowState, number> = {
  attention: 0, running: 1, failed: 2, blocked: 3, queued: 4, cancelled: 5, completed: 6,
};

function progressSummary(rows: Row[]) {
  const first = rows[0];
  if (!first) return tr("swarms.preparing");
  if (first.state !== "running") return tr("swarms.task_status", { p0: first.part, p1: first.label });
  const running = rows.filter(row => row.state === "running").length;
  return tr("swarms.working", { p0: running, p1: first.part });
}

/** A persistent shortcut to the original batch and its live child conversations. */
export function SwarmProgress({ run, subtasks, onOpen, onShow, onStop }: {
  run?: SwarmRun;
  subtasks: Thread[];
  onOpen?: (id: string) => void;
  onShow: () => void;
  onStop?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const tasks = taskRows(run, subtasks);
  const rows = [...tasks].sort((a, b) => priority[a.state] - priority[b.state]);
  const done = tasks.filter(row => row.state === "completed").length;
  const summary = progressSummary(rows);
  const state = rows[0]?.state ?? "running";
  const Lead = icons[state];
  const expanded = open && rows.length > 0;
  const toggleLabel = tr(expanded ? "swarms.collapse" : "swarms.expand");

  return (
    <div className="swarm-progress" onKeyDown={event => {
      if (event.key !== "Escape" || !expanded) return;
      event.stopPropagation();
      setOpen(false);
      toggle.current?.focus();
    }}>
      {expanded && <div className="subtask-rows" id={listId} role="group" aria-label={tr("conversation.subtasks")}>
        {rows.map(row => {
          const Icon = icons[row.state];
          const canOpen = Boolean(row.threadId && onOpen);
          return <button key={row.key} className="subtask-row" type="button" disabled={!canOpen}
            data-status={row.state} title={[row.part, row.by, row.failure].filter(Boolean).join("\n")}
            onClick={() => row.threadId && onOpen?.(row.threadId)}>
            <Icon size={13} className={row.state === "running" ? "spin" : undefined} aria-hidden="true" />
            <strong>{row.part}</strong>
            <small>{row.label}</small>
            {canOpen && <ChevronRight size={13} aria-hidden="true" />}
          </button>;
        })}
      </div>}
      <div className="swarm-progress-bar">
        <button type="button" className="swarm-summary" data-testid="swarm-progress" disabled={!run}
          title={run ? [summary, tr("swarms.show")].join("\n") : summary}
          onClick={() => { setOpen(false); onShow(); }}>
          <Lead size={13} className={state === "running" ? "spin" : undefined} data-status={state} aria-hidden="true" />
          <span>{summary}</span>
          {tasks.length > 0 && <small aria-live="polite" aria-atomic="true">
            {done}/{tasks.length} <span>{tr("swarms.completed")}</span>
          </small>}
        </button>
        {tasks.length > 0 && <button ref={toggle} type="button" className="icon-button swarm-toggle"
          aria-label={toggleLabel} title={toggleLabel} aria-expanded={expanded} aria-controls={expanded ? listId : undefined}
          onClick={() => setOpen(!open)}>
          <ChevronUp size={14} aria-hidden="true" />
        </button>}
        {onStop && <button type="button" className="swarm-stop" data-testid="stop-swarm"
          title={tr("swarms.stop")} aria-label={tr("swarms.stop")} onClick={onStop}>
          <Square size={9} fill="currentColor" aria-hidden="true" />
          <span>{tr("swarms.stop_all")}</span>
          <span className="swarm-stop-short">{tr("swarms.stop_short")}</span>
        </button>}
      </div>
      {tasks.length > 0 && <div className="swarm-meter" aria-hidden="true">
        {tasks.map(row => <i key={row.key} data-status={row.state} />)}
      </div>}
    </div>
  );
}
