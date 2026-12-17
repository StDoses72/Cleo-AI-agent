import { useEffect, useState } from "react";
import { t as tr } from "../../electron/i18n.mjs";
import { dateTime } from "../i18n";

import type { WorkflowClient, WorkflowLesson } from "../workflow-types";

/** What steps were told to remember, each with where it applies. The section appears once there
 * is a lesson to show: one is left from a step of a finished run, not from here. */
export function LessonLibrary({ client, onOpenThread }: { client: WorkflowClient; onOpenThread: (id: string) => void }) {
  const [lessons, setLessons] = useState<WorkflowLesson[]>();
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    void client.lessons().then(items => { if (current) setLessons(items); })
      .catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, [client]);
  const forget = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await client.forget(id);
      setLessons(current => current?.filter(item => item.id !== id));
      setRemoving(undefined);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };
  if (!lessons?.length && !error) return null;
  return <section className="wf-lessons" aria-label={tr("experiments.lessons")} data-testid="lesson-library">
    <h3>{tr("experiments.lessons")}</h3>
    {error && <p className="wf-inline-error" role="alert">{error}</p>}
    <ul>
      {lessons?.map(item => <li key={item.id}>
        <div>
          <p>{item.text}</p>
          <small>{[item.role, item.workflowName, item.project, dateTime(item.createdAt)].join(" · ")}</small>
        </div>
        {item.threadId && <button type="button" onClick={() => onOpenThread(item.threadId)}>{tr("experiments.source")}</button>}
        {/* Cancel takes the place Forget had, so a second click there removes nothing. */}
        {removing === item.id ? <>
          <button type="button" className="danger" disabled={busy} data-testid="lesson-forget-confirm" onClick={() => void forget(item.id)}>{tr("experiments.confirm")}</button>
          <button type="button" disabled={busy} onClick={() => setRemoving(undefined)}>{tr("experiments.cancel")}</button>
        </> : <button type="button" data-testid="lesson-forget" onClick={() => setRemoving(item.id)}>{tr("experiments.forget")}</button>}
      </li>)}
    </ul>
  </section>;
}
