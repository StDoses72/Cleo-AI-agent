import { Ban, ChevronRight, Circle, CircleAlert, CircleCheck, GitFork, LoaderCircle, RotateCcw, Workflow } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t as tr } from "../../electron/i18n.mjs";
import { cleoClient } from "../services/cleoClient";
import type { SwarmRun, SwarmTask, Thread } from "../types";
import type { WorkflowDefinition } from "../workflow-types";

/** What a conversation that can hold a swarm adds to its subtasks: the latest swarm's tasks that
 * have no conversation yet, why a task failed, and what can be done with the swarm as a whole. */
export interface SwarmHost {
  threadId: string;
  /** The conversation is busy: the swarm is read again as it goes, and nothing can be started. */
  running: boolean;
  /** Send a command to the conversation; absent where one may not be sent. */
  onCommand?: (command: string) => void;
  /** Open the workflow drafted from a finished swarm. */
  onKeep?: (definition: WorkflowDefinition) => void;
}

/** The conversation's latest swarm: read once, and again every moment while work is going. */
function useLatestSwarm(host: SwarmHost | undefined) {
  const [run, setRun] = useState<SwarmRun | null>(null);
  const threadId = host?.threadId;
  const running = host?.running ?? false;
  useEffect(() => {
    if (!threadId) return;
    let current = true;
    let timer: number | undefined;
    const read = async () => {
      try {
        const [latest] = await cleoClient.listSwarms(threadId);
        if (!current) return;
        setRun(latest ?? null);
        if (running || latest?.status === "running") timer = window.setTimeout(read, 1500);
      } catch {
        // The subtasks' own conversations still list; only the swarm's extras are missing.
      }
    };
    void read();
    return () => { current = false; window.clearTimeout(timer); };
  }, [threadId, running]);
  return threadId ? run : null;
}

const taskIcons = { queued: Circle, running: LoaderCircle, completed: CircleCheck, failed: CircleAlert, blocked: Ban, cancelled: Ban };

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

/** Purpose: The work a conversation handed out, under its answer: one flat row a subtask, opening
 * that subtask's own conversation. A swarm is these rows; it has no other place of its own. */
export function SubtaskList({ subtasks, onOpen, swarm }: {
  subtasks: Thread[];
  onOpen?: (threadId: string) => void;
  swarm?: SwarmHost;
}) {
  const run = useLatestSwarm(swarm);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const listed = new Set(subtasks.map((subtask) => subtask.id));
  const byThread = new Map(run?.tasks.flatMap((task) => task.threadId ? [[task.threadId, task] as const] : []));
  // A task that waits, was blocked, or whose conversation has not reached this window yet.
  const pending = run?.tasks.filter((task) => !task.threadId || !listed.has(task.threadId)) ?? [];
  if (!subtasks.length && !pending.length) return null;

  const stateOf = (thread: Thread) => thread.waitingFor === "approval" ? tr("threadsidebar.awaiting_approval")
    : thread.waitingFor === "question" ? tr("conversation.waiting_for_an_answer")
      : thread.status === "running" ? tr("conversation.running")
        : thread.status === "attention" ? tr("threadsidebar.needs_attention")
          : thread.status === "completed" ? tr("conversation.subtask_completed") : tr("conversation.subtask_not_started");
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
        <RotateCcw size={12} />{tr("swarms.retry")}
      </button>
    ) : run.status === "completed" && swarm?.onKeep && cleoClient.workflows ? (
      <button type="button" data-testid="swarm-save" disabled={saving} onClick={() => void keep()}>
        {saving ? <LoaderCircle size={12} className="spin" /> : <Workflow size={12} />}{tr("swarms.keep")}
      </button>
    ) : null;

  return (
    <section className="subtask-list" data-testid="subtask-list" data-swarm={run?.id} aria-label={tr("conversation.subtasks")}>
      <header><GitFork size={13} /><span>{tr("conversation.subtasks")}</span><small>{subtasks.length + pending.length}</small>{action}</header>
      {subtasks.map((subtask) => {
        const failure = byThread.get(subtask.id)?.error;
        return (
          <button type="button" className="subtask-row" key={subtask.id} data-status={subtask.waitingFor ? "attention" : subtask.status}
            onClick={() => onOpen?.(subtask.id)} title={failure || subtask.summary}>
            {subtask.status === "running" && !subtask.waitingFor ? <LoaderCircle className="spin" size={13} />
              : subtask.status === "attention" || subtask.waitingFor ? <CircleAlert size={13} />
                : subtask.status === "completed" ? <CircleCheck size={13} /> : <Circle size={13} />}
            <strong>{subtask.title}</strong>
            <small>{[subtask.swarmRole ? tr(`swarms.${subtask.swarmRole}`) : "", subtask.runtime?.provider, subtask.runtime?.model].filter(Boolean).join(" · ")}</small>
            <em>{stateOf(subtask)}</em>
            <ChevronRight size={13} />
            {failure ? <p>{failure}</p> : null}
          </button>
        );
      })}
      {pending.map((task) => {
        const Icon = taskIcons[task.status];
        return (
          <button type="button" className="subtask-row" key={task.id} data-testid="swarm-task" disabled={!task.threadId || !onOpen}
            data-status={task.status} title={task.error || task.output}
            onClick={() => task.threadId && onOpen?.(task.threadId)}>
            <Icon size={13} className={task.status === "running" ? "spin" : undefined} />
            <strong>{task.part || task.id}</strong>
            <small>{[task.role ? tr(`swarms.${task.role}`) : "", task.provider, task.model].filter(Boolean).join(" · ")}</small>
            <em>{taskState(task.status)}</em>
            {task.threadId ? <ChevronRight size={13} /> : <span />}
            {task.error ? <p>{task.error}</p> : null}
          </button>
        );
      })}
      {error ? <p className="subtask-error" role="alert">{error}</p> : null}
    </section>
  );
}
