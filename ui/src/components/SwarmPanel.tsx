import { ArrowLeft, Ban, CheckCircle2, ChevronDown, Circle, CircleAlert, ExternalLink, LoaderCircle, Network, Plus, RefreshCw, RotateCcw, Trash2, Workflow } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { getLanguage, t as tr } from "../../electron/i18n.mjs";
import { cleoClient } from "../services/cleoClient";
import type { RuntimeCatalog, RuntimeModelOption, SwarmRun, SwarmTask } from "../types";
import type { WorkflowDefinition } from "../workflow-types";
import "./swarm-panel.css";

interface SwarmPanelProps {
  threadId: string;
  catalog?: RuntimeCatalog | null;
  projectPath?: string;
  running: boolean;
  mode?: "manual" | "auto";
  onModeChange?: (mode: "manual" | "auto") => Promise<void>;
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

interface PlannerBoard { threadId: string; part: string; parentRun: string }

/** Poll only the board on screen. Drilling into a planner keeps the root draft intact. */
export function SwarmPanel({ threadId, catalog, projectPath, running, mode, onModeChange, onOpenThread, onCommand, onKeepVariant }: SwarmPanelProps) {
  const [path, setPath] = useState<PlannerBoard[]>([]);
  const planner = path.at(-1);
  const scope = planner?.threadId ?? threadId;
  const [switching, setSwitching] = useState(false);
  const [runs, setRuns] = useState<SwarmRun[] | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string>();
  const latest = useRef<string | undefined>(undefined);
  const navigate = (nextPath: PlannerBoard[], restoreRun?: string) => {
    setPath(nextPath);
    setRuns(null);
    setSelected(restoreRun);
    setError("");
    latest.current = undefined;
  };
  useEffect(() => {
    let current = true;
    let timer: number | undefined;
    const read = async () => {
      try {
        const result = await cleoClient.listSwarms(scope);
        if (!current) return;
        if (latest.current && latest.current !== result[0]?.id) setSelected(undefined);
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
  }, [scope, running, revision]);

  const active = runs?.find((entry) => entry.id === selected) ?? runs?.[0];
  const busy = switching || running || !runs || Boolean(runs?.some((entry) => entry.status === "running"));
  const date = new Intl.DateTimeFormat(getLanguage(), { dateStyle: "medium", timeStyle: "short" });
  const retry = (entry: SwarmRun) => {
    if (!onCommand || busy) return;
    void onCommand(`/swarm retry ${entry.id}`).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
  };
  return (
    <div className="swarm-panel" data-testid="swarm-panel">
      <header>
        {planner ? (
          <button type="button" className="swarm-toggle" data-testid="swarm-back" onClick={() => navigate(path.slice(0, -1), planner.parentRun)}>
            <ArrowLeft size={14} />{tr("swarms.parent")}
          </button>
        ) : <Network size={15} />}
        <strong>{planner?.part ?? tr("swarms.title")}</strong>
        <button type="button" className="icon-button" onClick={() => setRevision((value) => value + 1)}
          aria-label={tr("swarms.refresh")} title={tr("swarms.refresh")} data-testid="swarm-refresh"><RefreshCw size={14} /></button>
      </header>
      {onCommand ? (
        <div hidden={Boolean(planner)}>
          {onModeChange && <label className="swarm-mode">
            <input type="checkbox" checked={mode !== "manual"} disabled={busy} data-testid="swarm-mode"
              onChange={event => {
                setSwitching(true);
                void onModeChange(event.target.checked ? "auto" : "manual").finally(() => setSwitching(false));
              }} />
            {tr("swarms.mode")}
          </label>}
          <SwarmComposer catalog={catalog} projectPath={projectPath} busy={busy} onLaunch={onCommand} />
        </div>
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
            <TaskStages tasks={active.tasks} onOpenThread={onOpenThread}
              onInspect={(id, part) => navigate([...path, { threadId: id, part, parentRun: active.id }])} />
            {!planner && onCommand && (active.status === "failed" || active.status === "cancelled") ? (
              <div className="swarm-recovery">
                <p>{tr("swarms.retry_warning")}</p>
                <button type="button" className="swarm-action" data-testid="swarm-retry" disabled={busy} onClick={() => retry(active)}>
                  <RotateCcw size={13} />{tr("swarms.retry")}
                </button>
              </div>
            ) : null}
            {!planner && onCommand && onKeepVariant && active.status === "completed" && cleoClient.workflows ? (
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

interface TaskActions {
  onOpenThread?: SwarmPanelProps["onOpenThread"];
  onInspect: (threadId: string, part: string) => void;
}

/** A causal view independent of dispatch order. Only direct parents affect a task's stage. */
function TaskStages({ tasks, ...actions }: { tasks: SwarmTask[] } & TaskActions) {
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
    <ol>{focused.map(task => <TaskRow key={task.id} task={task} {...actions} />)}</ol>
  </>;
}

function TaskRow({ task, onOpenThread, onInspect }: { task: SwarmTask } & TaskActions) {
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
      {task.role && <div className="swarm-agent">
        <b data-role={task.role}>{tr(`swarms.${task.role}`)}</b>
        {task.agentId && <code title={task.agentId} aria-label={task.agentId}>#{task.agentId.slice(-8)}</code>}
        {task.role === "planner" && task.threadId && (
          <button type="button" className="swarm-toggle" data-testid="swarm-inspect" onClick={() => onInspect(task.threadId!, task.part || task.id)}>
            <Network size={13} />{tr("swarms.inspect")}
          </button>
        )}
      </div>}
      <small>{[task.part && task.id !== task.part ? task.id : "", task.provider, task.model,
        task.attempts > 1 ? tr("swarms.attempts", { p0: task.attempts }) : "",
        task.after.length ? tr("swarms.after", { p0: task.after.join(", ") }) : ""].filter(Boolean).join(" · ")}</small>
      {task.error ? <p className="swarm-error">{task.error}</p> : null}
      {task.output ? (
        <details><summary>{tr("swarms.output")}</summary><pre>{task.output}</pre></details>
      ) : null}
    </li>
  );
}

interface Target { provider: string; model: string }
interface TaskDraft extends Target { id: string; part: string; prompt: string; role: NonNullable<SwarmTask["role"]>; after: string[] }
const automatic = { provider: "", model: "" };
const emptyTask = (index: number): TaskDraft => ({ id: `T${index}`, part: "", prompt: "", role: "worker", after: [], ...automatic });
const targetOptions = ({ provider, model }: Target) => provider
  ? { provider, ...(model.trim() ? { model: model.trim() } : {}) } : {};

/** A catalog read can start a harness. Only query the one the user picked. */
function TargetPicker({ name, catalog, target, onChange, loadModels, inherit }: {
  name: string; inherit?: boolean; catalog?: RuntimeCatalog | null; target: Target; onChange: (choice: Target) => void;
  loadModels: (provider: string) => Promise<RuntimeModelOption[]>;
}) {
  const { provider, model } = target;
  const [models, setModels] = useState<RuntimeModelOption[]>();
  useEffect(() => {
    let current = true;
    setModels(undefined);
    if (provider) void loadModels(provider).then(items => { if (current) setModels(items); });
    return () => { current = false; };
  }, [provider, loadModels]);
  const modelProps = {
    "aria-label": tr("swarms.model", { p0: name }), "data-testid": "swarm-model", value: model,
    onChange: (event: React.ChangeEvent<HTMLSelectElement | HTMLInputElement>) => onChange({ provider, model: event.target.value }),
  };
  return <div className="swarm-target">
    <select aria-label={tr("swarms.provider", { p0: name })} data-testid="swarm-provider" value={provider}
      onChange={event => onChange({ provider: event.target.value, model: "" })}>
      <option value="">{tr(inherit ? "swarms.inherit" : "swarms.auto_pick")}</option>
      {catalog?.productivityProviders.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
    </select>
    {provider && (models?.length === 0
      ? <input {...modelProps} placeholder={tr("swarms.model_id")} />
      : <select {...modelProps} disabled={!models}>
        <option value="">{tr(models ? "swarms.default_model" : "overlays.loading")}</option>
        {model && !models?.some(item => item.id === model) && <option value={model}>{model}</option>}
        {models?.map(item => <option key={item.id} value={item.id} title={item.id}>{item.label || item.id}</option>)}
      </select>)}
  </div>;
}

/** A goal is enough. The optional task editor encodes only explicit choices, never permissions. */
function SwarmComposer({ catalog, projectPath, busy, onLaunch }: {
  catalog?: RuntimeCatalog | null; projectPath?: string; busy: boolean; onLaunch: (command: string) => Promise<boolean>;
}) {
  const [goal, setGoal] = useState("");
  const [target, setTarget] = useState<Target>(automatic);
  const loadModels = useMemo(() => {
    const reads = new Map<string, Promise<RuntimeModelOption[]>>();
    return (provider: string) => {
      const reading = reads.get(provider);
      if (reading) return reading;
      const request = cleoClient.getProductivityModels(provider, projectPath).then(result => result.models)
        .catch(() => { reads.delete(provider); return []; });
      reads.set(provider, request);
      return request;
    };
  }, [projectPath]);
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
        const plan = tasks.map(({ id, part, prompt, role, after, ...choice }) => ({
          id, role, prompt: prompt.trim(), ...(part.trim() ? { part: part.trim() } : {}),
          ...targetOptions(choice), ...(after.length ? { after } : {}),
        }));
        if (!await onLaunch(`/swarm ${JSON.stringify({ tasks: plan, concurrency: workers })}`)) return;
        setTasks([emptyTask(1), emptyTask(2)]);
        next.current = 3;
        setManual(false);
      } else {
        // Goals can start with a JSON snippet or command word. Keep these literal.
        const text = goal.trim();
        const escape = /^(?:\{|(?:retry|@goal)(?:\s|$))/.test(text);
        const spec = target.provider ? JSON.stringify({ goal: text, ...targetOptions(target) })
          : `${escape ? "@goal " : ""}${text}`;
        if (await onLaunch(`/swarm ${spec}`)) { setGoal(""); setTarget(automatic); }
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
        <>
          <textarea rows={3} value={goal} onChange={(event) => setGoal(event.target.value)} data-testid="swarm-goal"
            aria-label={tr("swarms.goal")} placeholder={tr("swarms.goal")} />
          <TargetPicker name={tr("swarms.title")} catalog={catalog} loadModels={loadModels} target={target} onChange={setTarget} />
          {target.provider && <small>{tr("swarms.team_choice")}</small>}
        </>
      ) : null}
      <button type="button" className="swarm-toggle" aria-expanded={manual} data-testid="swarm-manual" onClick={() => setManual(!manual)}>
        <ChevronDown size={14} />{tr("swarms.define_tasks")}
      </button>
      {manual ? (
        <>
          <small>{tr("swarms.roles_hint")}</small>
          {tasks.map((task, index) => (
            <div key={task.id} className="swarm-task-draft" data-testid="swarm-task-draft">
              <header>
                <strong>{task.id}</strong>
                <input type="text" maxLength={80} value={task.part} placeholder={tr("swarms.label")}
                  aria-label={`${task.id} · ${tr("swarms.label")}`} onChange={(event) => edit(task.id, { part: event.target.value })} />
                <select aria-label={tr("swarms.role", { p0: task.id })} data-testid="swarm-role" value={task.role}
                  onChange={event => edit(task.id, { role: event.target.value as TaskDraft["role"] })}>
                  <option value="worker">{tr("swarms.worker")}</option>
                  <option value="planner">{tr("swarms.planner")}</option>
                  <option value="verifier">{tr("swarms.verifier")}</option>
                </select>
                <button type="button" className="icon-button" disabled={tasks.length === 1} aria-label={tr("swarms.remove", { p0: task.id })}
                  data-testid="swarm-remove-task" onClick={() => remove(task.id)}><Trash2 size={14} /></button>
              </header>
              <textarea rows={2} value={task.prompt} aria-label={tr("swarms.prompt", { p0: task.id })} placeholder={tr("swarms.prompt", { p0: task.id })}
                onChange={(event) => edit(task.id, { prompt: event.target.value })} />
              <TargetPicker inherit name={task.id} catalog={catalog} loadModels={loadModels} target={task}
                onChange={choice => edit(task.id, choice)} />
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
