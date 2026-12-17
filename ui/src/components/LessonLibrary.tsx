import { useEffect, useState } from "react";
import { t as tr } from "../../electron/i18n.mjs";

import type { WorkflowClient, WorkflowLesson } from "../workflow-types";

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
  return <section className="lesson-list-section" data-testid="lesson-library">
    <p className="lesson-explanation">{tr("experiments.usage")}</p>
    {error && <p role="alert">{error}</p>}
    <div className="lesson-list">
      {lessons?.length === 0 && <p className="lesson-explanation">{tr("experiments.empty")}</p>}
      {lessons?.map(item => <article key={item.id}>
        <div className="lesson-scope project">{item.role}</div>
        <div className="lesson-copy">
          <h3>{item.text}</h3>
          <footer><span>{item.project} / {item.workflowName}</span><time>{new Date(item.createdAt).toLocaleDateString()}</time></footer>
          <div className="lesson-actions">
            {item.threadId && <button type="button" onClick={() => onOpenThread(item.threadId)}>{tr("experiments.source")}</button>}
            {removing === item.id ? <>
              <button type="button" disabled={busy} onClick={() => setRemoving(undefined)}>{tr("experiments.cancel")}</button>
              <button type="button" disabled={busy} data-testid="lesson-forget-confirm" onClick={() => void forget(item.id)}>{tr("experiments.confirm")}</button>
            </> : <button type="button" data-testid="lesson-forget" onClick={() => setRemoving(item.id)}>{tr("experiments.forget")}</button>}
          </div>
        </div>
      </article>)}
    </div>
  </section>;
}
