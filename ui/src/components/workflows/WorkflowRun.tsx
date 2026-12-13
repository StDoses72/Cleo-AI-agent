import { getLanguage, t as tr } from "../../../electron/i18n.mjs";
import { Check, ChevronDown, CircleAlert, PanelRight, Pencil, Play, Repeat, RotateCcw, UserRoundCheck, Workflow, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cleoClient } from "../../services/cleoClient";
import type { TimelineItem } from "../../types";
import type { WorkflowHarness, WorkflowNode, WorkflowReview, WorkflowRun, WorkflowSession } from "../../workflow-types";
import { duration } from "../Timing";
import { StatusMark, WorkflowCanvas, nodeStatus, statusLabel, type CanvasSelection } from "./WorkflowCanvas";
import { runStatusLabel, runtimeLabel, tokenCount } from "./workflow-labels";
import { Comparison, StepExperiment, type RunActions } from "./RunExperiment";
import { layers } from "./workflow-model";
import "./workflows.css";

/** The workflow run a conversation shows in its details panel: the latest one in its timeline. */
export function latestWorkflowRun(items: readonly TimelineItem[] | undefined): WorkflowRun | null {
  const item = items?.findLast((entry) => entry.type === "workflow");
  return item?.type === "workflow" ? item.run : null;
}

/** A clock that ticks only while something is running, for live durations. */
function useNow(ticking: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

/** The session to open for a node: the one at work, else the latest one it ran. */
export function nodeSession(run: WorkflowRun, nodeId: string): WorkflowSession | undefined {
  const sessions = run.sessions.filter((session) => session.nodeId === nodeId && session.threadId);
  return sessions.find((session) => session.status === "running") ?? sessions.at(-1);
}

type DecideReview = (reviewId: string, decision: "approve" | "reject", note: string) => void;

/** The conversation owns decisions. The graph can also be open beside a read-only child. */
export function WorkflowRunCard({ run, onOpen, onRetry, onReview }: {
  run: WorkflowRun;
  /** Show the run's graph in the details panel. */
  onOpen?: () => void;
  /** Resume from the nodes that did not finish; absent while another run is going. */
  onRetry?: () => void;
  onReview?: DecideReview;
}) {
  const now = useNow(run.status === "running");
  const nodes = useMemo(() => layers(run.definition).flat(), [run.definition]);
  const finished = nodes.filter((node) => nodeStatus(run, node) === "done").length;
  return (
    <section className="wf-run-card" data-testid="workflow-run-card" data-status={run.status} aria-label={run.definition.name}>
      <header>
        <Workflow size={15} />
        <strong>{run.definition.name}{run.fork && " · " + tr("experiments.variant")}</strong>
        <span className="wf-run-status" data-status={run.status} data-testid="workflow-run-status">{runStatusLabel(run.status)}</span>
        <small>{finished}/{nodes.length} · {duration((run.finishedAt ?? now) - run.startedAt)}</small>
        {run.status === "paused" && onRetry ? (
          <button type="button" className="wf-button" onClick={onRetry} data-testid="workflow-continue"><Play size={13} />{tr("workflows.continue_run")}</button>
        ) : null}
        {onOpen ? (
          <button type="button" className="icon-button" onClick={onOpen} data-testid="workflow-run-open"
            aria-label={tr("workflows.show_graph")} title={tr("workflows.show_graph")}><PanelRight size={15} /></button>
        ) : null}
      </header>
      <ol className="wf-run-strip">
        {nodes.map((node) => {
          const status = nodeStatus(run, node);
          return <li key={node.id} data-status={status} title={`${node.role} · ${statusLabel(status)}`}><StatusMark status={status} /><span>{node.role}</span></li>;
        })}
      </ol>
      {run.reviews?.map((review) => {
        const node = nodes.find((item) => item.id === review.nodeId);
        if (!node || (!review.decision && run.status !== "waiting")) return null;
        return <HumanReview key={review.id} review={review} node={node} task={run.task} inCard onReview={onReview} />;
      })}
      {run.status === "failed" ? (
        <p className="wf-run-error" role="alert" data-testid="workflow-failure">
          <CircleAlert size={14} /><span>{run.error}</span>
          {onRetry ? <button type="button" className="wf-button" onClick={onRetry} data-testid="workflow-retry"><RotateCcw size={13} />{tr("workflows.retry_failed")}</button> : null}
        </p>
      ) : null}
    </section>
  );
}

/** Read exactly what was handed to the reviewer, even after the graph has moved on. */
function HumanReview({ review, node, task, inCard, onReview }: {
  review: WorkflowReview; node: WorkflowNode; task: string; inCard?: boolean; onReview?: DecideReview;
}) {
  const [note, setNote] = useState("");
  const { decision } = review;
  const at = new Date(review.decidedAt ?? review.requestedAt);
  const actionable = inCard && !decision;
  return (
    <section className="wf-human-review" data-testid="workflow-review" aria-label={node.role}>
      <header>
        <UserRoundCheck size={15} />
        {inCard ? <strong>{node.role}</strong> : null}
        {decision ? (
          <span className="wf-run-status" data-status={decision === "approve" ? "done" : "rejected"}>
            {decision === "approve" ? tr("workflows.approved_by_user") : tr("workflows.rejected_by_user")}
          </span>
        ) : null}
        <time dateTime={at.toISOString()}>{at.toLocaleString(getLanguage())}</time>
      </header>
      {review.note ? <pre className="wf-run-output">{review.note}</pre> : null}
      {!inCard || !decision ? (
        <>
          <pre className="wf-run-output">{node.instructions}</pre>
          <div className="wf-review-inputs" data-testid="workflow-review-inputs">
            <small>{tr("workflows.diagram_task")}</small>
            <pre className="wf-run-output">{task}</pre>
            {review.inputs.map((input, index) => (
              <div key={index}>
                <small>{input.role}</small>
                <pre className="wf-run-output">{input.text}</pre>
              </div>
            ))}
          </div>
        </>
      ) : null}
      {actionable ? (
        <>
          <textarea className="wf-card-text" rows={2} value={note} maxLength={2000} disabled={!onReview}
            aria-label={tr("workflows.review_note")} placeholder={tr("workflows.review_note")} data-testid="workflow-review-note"
            onChange={(event) => setNote(event.target.value)} />
          <div className="wf-review-actions">
            <button type="button" className="wf-button" disabled={!onReview} data-testid="workflow-review-reject"
              onClick={() => onReview?.(review.id, "reject", note.trim())}><X size={14} />{tr("workflows.review_reject")}</button>
            <button type="button" className="wf-button primary" disabled={!onReview} data-testid="workflow-review-approve"
              onClick={() => onReview?.(review.id, "approve", note.trim())}><Check size={14} />{tr("workflows.review_approve")}</button>
          </div>
        </>
      ) : null}
    </section>
  );
}

/** Purpose: The run beside its conversation: the graph with every node's state, and for the node
 * the user picks, what it was told to do and what it did in brief. A double click on a node opens
 * its latest session in full, as the conversation it is. */
export function WorkflowRunPanel({ run, viewing, onOpenSession, onCommand, onKeepVariant }: RunActions & {
  run: WorkflowRun;
  /** The node session the conversation beside this panel is showing, if it is one. */
  viewing?: { nodeId: string; sessionId: string } | null;
  onOpenSession?: (threadId: string) => void;
}) {
  const [selection, setSelection] = useState<CanvasSelection>(viewing ? { kind: "node", id: viewing.nodeId } : null);
  const [harnesses, setHarnesses] = useState<WorkflowHarness[]>([]);
  const now = useNow(run.status === "running");
  useEffect(() => {
    let current = true;
    void cleoClient.workflows?.library().then((library) => { if (current) setHarnesses(library.harnesses); }).catch(() => {});
    return () => { current = false; };
  }, []);
  // A new run starts with nothing picked; a node session that is open has its node picked.
  useEffect(() => { setSelection(viewing ? { kind: "node", id: viewing.nodeId } : null); }, [run.id, viewing?.sessionId]);
  const openNode = (nodeId: string) => {
    const session = nodeSession(run, nodeId);
    if (session?.threadId) onOpenSession?.(session.threadId);
  };
  const node = selection?.kind === "node" ? run.definition.nodes.find((item) => item.id === selection.id) : undefined;
  const tokens = run.sessions.reduce((total, session) => total + (session.tokens ?? 0), 0);
  const finished = run.definition.nodes.filter((item) => nodeStatus(run, item) === "done").length;
  return (
    <div className="wf-run-panel" data-testid="workflow-run-panel" data-status={run.status}>
      <div className="wf-run-panel-graph">
        <WorkflowCanvas definition={run.definition} harnesses={harnesses} run={run} selection={selection} onSelect={setSelection}
          onOpenNode={onOpenSession ? openNode : undefined} />
      </div>
      <div className="wf-run-panel-detail">
        {node ? <NodeRun onCommand={onCommand} node={node} run={run} harnesses={harnesses} now={now} viewing={viewing?.sessionId} /> : (
          <>
            <header><strong>{run.definition.name}{run.fork && " · " + tr("experiments.variant")}</strong><span className="wf-run-status" data-status={run.status}>{runStatusLabel(run.status)}</span></header>
            <dl className="wf-run-facts">
              <div><dt>{tr("workflows.fact_nodes")}</dt><dd>{finished} / {run.definition.nodes.length}</dd></div>
              <div><dt>{tr("workflows.fact_elapsed")}</dt><dd>{duration((run.finishedAt ?? now) - run.startedAt)}</dd></div>
              <div><dt>{tr("workflows.fact_agents")}</dt><dd>{run.sessions.length}</dd></div>
              <div><dt>{tr("workflows.fact_tokens")}</dt><dd>{tokens ? tokenCount(tokens) : "—"}</dd></div>
            </dl>
            <p className="wf-run-task">{run.task}</p>
            {run.status === "failed" ? <p className="wf-run-error"><CircleAlert size={14} /><span>{run.error}</span></p> : null}
            <Comparison run={run} onKeepVariant={onKeepVariant} />
            {run.status === "completed" && onCommand && <p className="wf-rule">{tr("experiments.inspect")}</p>}
            {run.result ? <pre className="wf-run-output">{run.result}</pre> : <p className="wf-rule">{tr("workflows.pick_node")}</p>}
          </>
        )}
      </div>
    </div>
  );
}

/** One node of a run: what it was set to, then each session it ran, newest last. */
function NodeRun({ node, run, harnesses, now, viewing, onCommand }: RunActions & {
  node: WorkflowNode; run: WorkflowRun; harnesses: readonly WorkflowHarness[]; now: number; viewing?: string;
}) {
  const sessions = run.sessions.filter((session) => session.nodeId === node.id);
  const review = run.reviews?.find((entry) => entry.nodeId === node.id);
  const status = nodeStatus(run, node);
  return (
    <div data-testid="workflow-node-run">
      <header>
        <StatusMark status={status} />
        <strong>{node.role}</strong>
        <span className="wf-run-status" data-status={status}>{statusLabel(status)}</span>
      </header>
      <p className="wf-node-runtime">
        {runtimeLabel(node, harnesses)}
        {node.access === "write" ? <em title={tr("workflows.limit_write")}><Pencil size={11} /></em> : null}
        {node.each !== null ? <em title={tr("workflows.each_mark", { p0: node.each })}>×{node.each}</em> : null}
        {run.definition.edges.some((edge) => edge.loop && edge.from === node.id) ? <em title={tr("workflows.judge")}><Repeat size={11} /></em> : null}
      </p>
      {review ? <HumanReview review={review} node={node} task={run.task} /> : (
        <details className="wf-node-brief">
          <summary>{tr("workflows.instructions")}<ChevronDown size={13} className="wf-chevron" /></summary>
          <pre>{node.instructions}</pre>
        </details>
      )}
      {run.fork?.reused.includes(node.id) && <p className="wf-rule">{tr("experiments.reused")}</p>}
      <StepExperiment key={run.id + ":" + node.id} run={run} node={node} onCommand={onCommand}/>
      {sessions.map((session) => <SessionEntry key={session.id} session={session} now={now} viewing={session.id === viewing} />)}
    </div>
  );
}

function SessionEntry({ session, now, viewing }: { session: WorkflowSession; now: number; viewing?: boolean }) {
  const elapsed = session.elapsedMs ?? (session.startedAt ? Math.max(0, now - session.startedAt) : 0);
  return (
    <article className="wf-session" data-status={session.status} data-viewing={viewing || undefined} data-testid="workflow-session">
      <header>
        <StatusMark status={session.status} />
        {viewing ? <em className="viewing">{tr("workflows.session_viewing")}</em> : null}
        {session.round ? <em>{tr("workflows.round_value", { p0: session.round })}</em> : null}
        {session.verdict ? <em className={`verdict ${session.verdict}`}>{session.verdict === "pass" ? tr("workflows.verdict_pass") : tr("workflows.verdict_revise")}</em> : null}
        {session.item ? <span className="wf-session-item" title={session.item}>{session.item}</span> : null}
        <small>{[duration(elapsed), session.tokens ? `${tokenCount(session.tokens)} tokens` : ""].filter(Boolean).join(" · ")}</small>
      </header>
      {session.error ? <pre className="wf-run-output error">{session.error}</pre>
        : session.output ? <pre className="wf-run-output">{session.output}</pre> : null}
    </article>
  );
}
