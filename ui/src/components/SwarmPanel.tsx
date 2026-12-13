import { Ban, CheckCircle2, ChevronDown, Circle, CircleAlert, ExternalLink, LoaderCircle, Network, Plus, RefreshCw, RotateCcw, Trash2, Workflow } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { getLanguage, t as tr } from "../../electron/i18n.mjs";
import { cleoClient } from "../services/cleoClient";
import type { RuntimeCatalog, SwarmRun, SwarmTask } from "../types";
import type { WorkflowDefinition } from "../workflow-types";
import "./swarm-panel.css";

interface SwarmPanelProps {
  threadId: string;
  catalog?: RuntimeCatalog | null;
  running: boolean;
  onOpenThread?: (threadId: string) => void;
  onKeepVariant?: (definition: WorkflowDefinition) => void;
  /** Only the parent conversation can start or retry work. */
  onCommand?: (command: string) => Promise<boolean>;
}

function statusLabel(status: string) {
  switch (status) {
    case "queued": return tr("swarms.queued");
    case "running": return tr("swarms.running");
    case "completed": return tr("swarms.completed");
    case "failed": return tr("swarms.failed");
    case "blocked": return tr("swarms.blocked");
    case "cancelled": return tr("swarms.cancelled");
    default: return status;
  }
}

/** Read only the open conversation. A slow read never races the next poll or a thread switch. */
export function SwarmPanel({ threadId, catalog, running, onOpenThread, onCommand, onKeepVariant }: SwarmPanelProps) {
  const [runs, setRuns] = useState<SwarmRun[] | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string>();
  const latest = useRef<string | undefined>(undefined);
  useEffect(() => {
    let current = true;
    let timer: number | undefined;
    const read = async () => {
      try {
        const result = await cleoClient.listSwarms(threadId);
        if (!current) return;
        if (latest.current !== result[0]?.id) setSelected(undefined);
        latest.current = result[0]?.id;
        setRuns(result);
        setError("");
        if (running || result.some((run) => run.status === "running")) {
          timer = window.setTimeout(read, 1500);
        }
      } catch (reason) {
        if (current) setError(reason instanceof Error ? reason.message : String(reason));
      }
    };
    void read();
    return () => { current = false; window.clearTimeout(timer); };
  }, [threadId, running, revision]);

  const active = runs?.find((entry) => entry.id === selected) ?? runs?.[0];
  const busy = running || Boolean(runs?.some((entry) => entry.status === "running"));
  const date = new Intl.DateTimeFormat(getLanguage(), { dateStyle: "medium", timeStyle: "short" });
  const retry = (entry: SwarmRun) => {
    if (!onCommand || busy) return;
    void onCommand(`/swarm retry ${entry.id}`).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
  };
  return (
    <div className="swarm-panel" data-testid="swarm-panel">
      <header>
        <Network size={15} /><strong>{tr("swarms.title")}</strong>
        <button type="button" className="icon-button" onClick={() => setRevision((value) => value + 1)}
          aria-label={tr("swarms.refresh")} title={tr("swarms.refresh")} data-testid="swarm-refresh"><RefreshCw size={14} /></button>
      </header>
      {onCommand ? (
        <SwarmComposer catalog={catalog} busy={busy} onLaunch={onCommand} />
      ) : null}
      {error ? <p className="swarm-error" role="alert">{error}</p>
        : !runs ? <div className="swarm-placeholder"><LoaderCircle size={15} className="spin" />{tr("overlays.loading")}</div>
        : !runs.length ? <p className="swarm-placeholder">{tr("swarms.empty")}</p> : null}
      {active && runs ? (
        <>
          <select className="swarm-selector" data-testid="swarm-selector" aria-label={tr("swarms.history")}
            value={active.id} onChange={(event) => setSelected(event.target.value)}>
            {runs.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {date.format(entry.createdAt)} · {statusLabel(entry.status)} · {entry.id.slice(-8)}
              </option>
            ))}
          </select>
          <section className="swarm-board" key={active.id} data-testid="swarm-board" data-status={active.status}>
            <header aria-live="polite">
              <strong>{active.planned ? tr("swarms.goal_plan") : active.manual ? tr("swarms.manual") : tr("swarms.automatic")}</strong>
              <span>{tr("swarms.parallel", { p0: active.concurrency })}</span>
              <span>{tr("swarms.progress", { p0: active.tasks.filter((task) => task.status === "completed").length, p1: active.tasks.length })}</span>
            </header>
            <TaskStages tasks={active.tasks} onOpenThread={onOpenThread} />
            {onCommand && (active.status === "failed" || active.status === "cancelled") ? (
              <div className="swarm-recovery">
                <p>{tr("swarms.retry_warning")}</p>
                <button type="button" className="swarm-action" data-testid="swarm-retry" disabled={busy} onClick={() => retry(active)}>
                  <RotateCcw size={13} />{tr("swarms.retry")}
                </button>
              </div>
            ) : null}
            {onCommand && onKeepVariant && active.status === "completed" && cleoClient.workflows ? (
              <KeepWorkflow threadId={threadId} runId={active.id} onKeep={onKeepVariant} />
            ) : null}
          </section>
        </>
      ) : null}
    </div>
  );
}

function KeepWorkflow({ threadId, runId, onKeep }: {
  threadId: string; runId: string; onKeep: (definition: WorkflowDefinition) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const current = useRef(true);
  useEffect(() => { current.current = true; return () => { current.current = false; }; }, []);
  const openDraft = async () => {
    if (saving || !cleoClient.workflows) return;
    setSaving(true);
    setError("");
    try {
      const draft = await cleoClient.workflows.fromSwarm(threadId, runId);
      if (current.current) onKeep(draft);
    } catch (reason) {
      if (current.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (current.current) setSaving(false);
    }
  };
  return (
    <>
      <button type="button" className="swarm-action" data-testid="swarm-save" disabled={saving} onClick={() => void openDraft()}>
        {saving ? <LoaderCircle size={13} className="spin" /> : <Workflow size={13} />}{tr("swarms.keep")}
      </button>
      {error ? <p className="swarm-error" role="alert">{error}</p> : null}
    </>
  );
}

/** A causal view independent of dispatch order. Only direct parents affect a task's stage. */
function TaskStages({ tasks, onOpenThread }: { tasks: SwarmTask[]; onOpenThread?: SwarmPanelProps["onOpenThread"] }) {
  const [selected, setSelected] = useState<number>();
  const stages = useMemo(() => {
    const children = new Map<string, SwarmTask[]>();
    const waiting = new Map<string, number>();
    for (const task of tasks) {
      waiting.set(task.id, task.after.length);
      for (const id of task.after) {
        const list = children.get(id) ?? [];
        list.push(task);
        children.set(id, list);
      }
    }
    const groups: SwarmTask[][] = [];
    let ready = tasks.filter(task => !task.after.length);
    while (ready.length) {
      groups.push(ready);
      const next: SwarmTask[] = [];
      for (const entry of ready) {
        for (const child of children.get(entry.id) ?? []) {
          const count = waiting.get(child.id)! - 1;
          waiting.set(child.id, count);
          if (count === 0) next.push(child);
        }
      }
      ready = next;
    }
    return groups;
  }, [tasks]);
  const focused = selected !== undefined && stages[selected] ? stages[selected] : tasks;
  return <>
    {stages.length > 1 && <nav className="swarm-stages" aria-label={tr("swarms.stages")} data-testid="swarm-stages">
      {stages.map((group, index) => {
        const done = group.filter(t => t.status === "completed").length;
        const failed = group.some(t => t.status === "failed" || t.status === "blocked");
        const active = group.some(t => t.status === "running");
        const name = group.length === 1 ? group[0].part : tr("swarms.stage", {p0: index + 1});
        return <button key={index} type="button" aria-pressed={index === selected} title={group.map(t => t.part).join(" · ")}
          data-state={failed ? "failed" : done === group.length ? "done" : active ? "active" : "idle"}
          onClick={() => setSelected(index === selected ? undefined : index)}>
          <span>{name}</span><b>{done}/{group.length}</b>
          <i><i style={{width: (done / group.length * 100) + "%"}}/></i>
        </button>;
      })}
    </nav>}
    {selected !== undefined && <button className="swarm-clear-stage" type="button" onClick={() => setSelected(undefined)}>{tr("swarms.all")}</button>}
    <ol>{focused.map(task => <TaskRow key={task.id} task={task} onOpenThread={onOpenThread}/>)}</ol>
  </>;
}

function TaskRow({ task, onOpenThread }: { task: SwarmTask; onOpenThread?: SwarmPanelProps["onOpenThread"] }) {
  const Icon = { queued: Circle, running: LoaderCircle, completed: CheckCircle2, failed: CircleAlert,
    blocked: Ban, cancelled: Ban }[task.status];
  return (
    <li data-testid="swarm-task" data-status={task.status}>
      <div className="swarm-task-name">
        <Icon size={14} className={task.status === "running" ? "spin" : undefined} />
        <strong>{task.part || task.id}</strong>
        <span>{statusLabel(task.status)}</span>
        {task.threadId && onOpenThread ? (
          <button type="button" className="icon-button" data-testid="swarm-open"
            aria-label={tr("swarms.open", { p0: task.part || task.id })} title={tr("swarms.open", { p0: task.part || task.id })}
            onClick={() => onOpenThread(task.threadId!)}><ExternalLink size={14} /></button>
        ) : null}
      </div>
      <small>{[task.part && task.id !== task.part ? task.id : "", task.provider,
        task.attempts > 1 ? tr("swarms.attempts", { p0: task.attempts }) : "",
        task.after.length ? tr("swarms.after", { p0: task.after.join(", ") }) : ""].filter(Boolean).join(" · ")}</small>
      {task.error ? <p className="swarm-error">{task.error}</p> : null}
      {task.output ? (
        <details><summary>{tr("swarms.output")}</summary><pre>{task.output}</pre></details>
      ) : null}
    </li>
  );
}

interface TaskDraft { id: string; part: string; prompt: string; provider: string; after: string[] }
const emptyTask = (index: number): TaskDraft => ({ id: `T${index}`, part: "", prompt: "", provider: "", after: [] });

/** A goal is enough. The optional task editor encodes only explicit choices, never permissions. */
function SwarmComposer({ catalog, busy, onLaunch }: {
  catalog?: RuntimeCatalog | null; busy: boolean; onLaunch: (command: string) => Promise<boolean>;
}) {
  const [goal, setGoal] = useState("");
  const [manual, setManual] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [tasks, setTasks] = useState(() => [emptyTask(1), emptyTask(2)]);
  const next = useRef(3);
  const [concurrency, setConcurrency] = useState("4");
  const workers = Number(concurrency);
  const ready = manual ? Number.isSafeInteger(workers) && workers > 0 && tasks.every((task) => task.prompt.trim()) : Boolean(goal.trim());
  const edit = (id: string, change: Partial<TaskDraft>) => setTasks((list) => list.map((item) => item.id === id ? { ...item, ...change } : item));
  const remove = (id: string) => setTasks((list) => list.filter((item) => item.id !== id)
    .map((item) => ({ ...item, after: item.after.filter((dependency) => dependency !== id) })));
  const launch = async () => {
    if (busy || !ready || pending) return;
    setPending(true);
    setError("");
    try {
      if (manual) {
        const plan = tasks.map(({ id, part, prompt, provider, after }) => ({
          id, prompt: prompt.trim(), ...(part.trim() ? { part: part.trim() } : {}),
          ...(provider ? { provider } : {}), ...(after.length ? { after } : {}),
        }));
        if (!await onLaunch(`/swarm ${JSON.stringify({ tasks: plan, concurrency: workers })}`)) return;
        setTasks([emptyTask(1), emptyTask(2)]);
        next.current = 3;
        setManual(false);
      } else {
        // Goals can start with a JSON snippet or command word. Keep these literal.
        const text = goal.trim();
        const escape = /^(?:\{|(?:retry|@goal)(?:\s|$))/.test(text);
        if (await onLaunch(`/swarm ${escape ? "@goal " : ""}${text}`)) setGoal("");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  };
  if (pending) return <p className="swarm-placeholder" role="status"><LoaderCircle size={14} className="spin" />{tr(manual ? "swarms.running" : "swarms.planning")}</p>;
  return (
    <section className="swarm-composer">
      {!manual ? (
        <textarea rows={3} value={goal} onChange={(event) => setGoal(event.target.value)} data-testid="swarm-goal"
          aria-label={tr("swarms.goal")} placeholder={tr("swarms.goal")} />
      ) : null}
      <button type="button" className="swarm-toggle" aria-expanded={manual} data-testid="swarm-manual" onClick={() => setManual(!manual)}>
        <ChevronDown size={14} />{tr("swarms.define_tasks")}
      </button>
      {manual ? (
        <>
          {tasks.map((task, index) => (
            <div key={task.id} className="swarm-task-draft" data-testid="swarm-task-draft">
              <header>
                <strong>{task.id}</strong>
                <input type="text" maxLength={80} value={task.part} placeholder={tr("swarms.label")}
                  aria-label={`${task.id} · ${tr("swarms.label")}`} onChange={(event) => edit(task.id, { part: event.target.value })} />
                <select aria-label={tr("swarms.provider", { p0: task.id })} value={task.provider} onChange={(event) => edit(task.id, { provider: event.target.value })}>
                  <option value="">{tr("swarms.inherit")}</option>
                  {catalog?.productivityProviders.map((provider) => <option key={provider.id} value={provider.id}>{provider.id}</option>)}
                </select>
                <button type="button" className="icon-button" disabled={tasks.length === 1} aria-label={tr("swarms.remove", { p0: task.id })}
                  data-testid="swarm-remove-task" onClick={() => remove(task.id)}><Trash2 size={14} /></button>
              </header>
              <textarea rows={2} value={task.prompt} aria-label={tr("swarms.prompt", { p0: task.id })} placeholder={tr("swarms.prompt", { p0: task.id })}
                onChange={(event) => edit(task.id, { prompt: event.target.value })} />
              {index > 0 ? (
                <div className="swarm-dependencies">
                  <span>{tr("swarms.dependencies")}</span>
                  {tasks.slice(0, index).map(({ id, part, prompt }) => {
                    const selected = task.after.includes(id);
                    return <button type="button" key={id} title={part || prompt || id} aria-pressed={selected}
                      onClick={() => edit(task.id, { after: selected ? task.after.filter((item) => item !== id) : [...task.after, id] })}>{id}</button>;
                  })}
                </div>
              ) : null}
            </div>
          ))}
          <div className="swarm-controls">
            <button type="button" className="swarm-action" data-testid="swarm-add-task"
              onClick={() => setTasks([...tasks, emptyTask(next.current++)])}><Plus size={14} />{tr("swarms.add")}</button>
            <label>{tr("swarms.concurrency")}
              <input type="number" min={1} value={concurrency} data-testid="swarm-concurrency"
                onChange={(event) => setConcurrency(event.target.value)} />
            </label>
          </div>
        </>
      ) : null}
      <small>{tr("swarms.workspace")}</small>
      {error ? <p className="swarm-error" role="alert">{error}</p> : null}
      <button type="button" className="swarm-action primary" data-testid="swarm-launch" disabled={busy || !ready} onClick={() => void launch()}>
        <Network size={14} />{manual ? tr("swarms.start_tasks", { p0: tasks.length }) : tr("swarms.start")}
      </button>
    </section>
  );
}
