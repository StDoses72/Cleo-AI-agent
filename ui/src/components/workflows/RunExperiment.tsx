import { useEffect, useState } from "react";
import { BookmarkPlus, GitFork, Save } from "lucide-react";
import { t as tr } from "../../../electron/i18n.mjs";
import type { WorkflowClient, WorkflowDefinition, WorkflowNode, WorkflowRun } from "../../workflow-types";
import { cleoClient } from "../../services/cleoClient";
import { duplicateWorkflow } from "./workflow-model";
import "./run-experiment.css";

export type RunActions = {
  onCommand?: (command: string) => void | Promise<boolean>;
  onKeepVariant?: (definition: WorkflowDefinition) => void;
};

type Plan = Awaited<ReturnType<WorkflowClient["planFork"]>>;

export function StepExperiment({ run, node, onCommand }: RunActions & { run: WorkflowRun; node: WorkflowNode }) {
  const [mode, setMode] = useState<"fork" | "remember" | null>(null);
  const [instructions, setInstructions] = useState(node.instructions);
  const [rubric, setRubric] = useState("");
  const [text, setText] = useState("");
  const [plan, setPlan] = useState<Plan>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const client = cleoClient.workflows;
  const applied = run.lessons?.filter(note => note.nodeId === node.id);
  const editable = client && run.status === "completed" && onCommand && !node.human;
  const names = (ids: string[]) => run.definition.nodes.filter(n => ids.includes(n.id)).map(n => n.role).join(" · ");
  useEffect(() => {
    if (!client || mode !== "fork" || plan) return;
    let current = true;
    void client.planFork(run.id, node.id).then(data => { if (current) setPlan(data); })
      .catch(err => { if (current) setError(String(err)); });
    return () => { current = false; };
  }, [run.id, node.id, mode, plan, client]);
  if (!editable && !applied?.length) return null;
  const checks = [...new Set(rubric.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
  const toggle = (next: typeof mode) => {
    setMode(mode === next ? null : next);
    setError("");
    setSaved(false);
  };
  const submit = async () => {
    if (busy || !editable) return;
    setBusy(true);
    setError("");
    try {
      if (mode === "fork") {
        await onCommand("/workflow @fork " + JSON.stringify({ runId: run.id, nodeId: node.id, instructions, checks }));
      } else {
        await client.remember(run.id, node.id, text.trim());
        setSaved(true);
        setMode(null);
        setText("");
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  return <section className="wf-experiment" data-testid="step-experiment">
    {applied?.length ? <details className="disclosure"><summary>{tr("experiments.applied")} · {applied.length}</summary>
      {applied.map(note => <p key={note.id}>{note.text}</p>)}</details> : null}
    {editable && <div className="wf-experiment-actions">
      <button type="button" className="wf-button small" aria-pressed={mode === "fork"} data-testid="fork-step"
        disabled={busy} onClick={() => toggle("fork")}><GitFork size={13}/>{tr("experiments.fork")}</button>
      {run.workflowId && !run.fork?.reused.includes(node.id) && <button type="button" className="wf-button small" aria-pressed={mode === "remember"}
        data-testid="remember-step" disabled={busy} onClick={() => toggle("remember")}><BookmarkPlus size={13}/>{tr("experiments.remember")}</button>}
    </div>}
    {mode === "fork" && <>
      {!plan && !error && <small>{tr("experiments.preview")}</small>}
      {plan && <>
        <dl>
          {plan.reused.length > 0 && <div><dt>{tr("experiments.reused")}</dt><dd>{names(plan.reused)}</dd></div>}
          <div><dt>{tr("experiments.rerun")}</dt><dd>{names(plan.rerun)}</dd></div>
        </dl>
        {plan.writes.length > 0 ? <p role="alert">{tr("experiments.write")} · {names(plan.writes)}</p> : <>
          <label>{tr("workflows.instructions")}
            <textarea className="wf-card-text" data-testid="fork-instructions" rows={5} value={instructions} onChange={e => setInstructions(e.target.value)} />
          </label>
          <label>{tr("experiments.criteria")}
            <textarea className="wf-card-text" data-testid="fork-checks" rows={3} value={rubric} onChange={e => setRubric(e.target.value)} />
            <small>{tr("experiments.help")}</small>
          </label>
          <footer className="pane-footer">
            <button type="button" data-testid="fork-submit" className="wf-button primary" onClick={() => void submit()}
              disabled={busy || !instructions.trim() || checks.includes("!")}>{tr("experiments.run")}</button>
          </footer>
        </>}
      </>}
    </>}
    {mode === "remember" && <>
      <label>{tr("experiments.tip")}
        <textarea className="wf-card-text" data-testid="lesson-text" rows={4} maxLength={2000} value={text} onChange={e => setText(e.target.value)} />
      </label>
      <footer className="pane-footer">
        <button type="button" data-testid="lesson-submit" className="wf-button primary" disabled={busy || !text.trim()}
          onClick={() => void submit()}>{tr("workflows.save")}</button>
      </footer>
    </>}
    {saved && <p role="status">{tr("experiments.saved")}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function Comparison({ run, onKeepVariant }: RunActions & { run: WorkflowRun }) {
  const { fork } = run;
  if (!fork) return null;
  const step = run.definition.nodes.find(n => n.id === fork.nodeId);
  const name = run.definition.name.slice(0, 48) + " · " + tr("experiments.variant");
  const checks = fork.checks ?? [];
  const score = (key: "before" | "after") => checks.filter(c => c[key]).length + "/" + checks.length;
  return <div className="wf-experiment" data-testid="fork-comparison">
    <h4>{tr("experiments.fork")} · {step?.role}</h4>
    {checks.length > 0 && <table>
      <thead><tr><th>{tr("experiments.verdict")}</th>
        <th>{tr("experiments.original")} {score("before")}</th><th>{tr("experiments.variant")} {score("after")}</th></tr></thead>
      <tbody>{checks.map(c => <tr key={c.text} data-change={c.before === c.after ? "" : c.after ? "gain" : "loss"}>
        <td>{c.text}{c.before !== c.after && <small>{tr(c.after ? "experiments.improved" : "experiments.regressed")}</small>}</td>
        <td>{c.before ? "✓" : "×"}</td><td>{c.after ? "✓" : "×"}</td>
      </tr>)}</tbody>
    </table>}
    <details className="disclosure"><summary>{tr("experiments.original")}</summary>
      {fork.truncated && <small>{tr("experiments.partial")}</small>}<pre className="wf-run-output">{fork.originalResult}</pre>
    </details>
    {/* The variant's own result follows directly, under its name. */}
    {run.status === "completed" && <header>
      <h4>{tr("experiments.variant")}</h4>
      {onKeepVariant && <button type="button" className="wf-button small" data-testid="fork-keep"
        onClick={() => onKeepVariant(duplicateWorkflow(run.definition, name))}><Save size={13}/>{tr("experiments.keep")}</button>}
    </header>}
  </div>;
}
