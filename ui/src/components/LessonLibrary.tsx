import { useEffect, useState } from "react";
import { BookOpen } from "lucide-react";
import { t as tr } from "../../electron/i18n.mjs";
import { cleoClient } from "../services/cleoClient";
import type { WorkflowLesson } from "../workflow-types";

export function LessonLibrary({ query, onOpenThread }: { query: string; onOpenThread?: (id: string) => void }) {
  const [lessons, setLessons] = useState<WorkflowLesson[]>();
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    void cleoClient.workflows?.lessons().then(items => { if (current) setLessons(items); })
      .catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, []);
  const forget = async (id: string) => {
    if (!cleoClient.workflows || busy) return;
    setBusy(true);
    setError("");
    try {
      await cleoClient.workflows.forget(id);
      setLessons(current => current?.filter(item => item.id !== id));
      setRemoving(undefined);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };
  const visible = lessons?.filter(item => [item.project, item.workflowName, item.role, item.text]
    .some(field => field.toLocaleLowerCase().includes(query)));
  return <section className="memory-list-section" data-testid="lesson-library">
    <div className="memory-list-heading"><div><BookOpen size={16}/>{tr("experiments.lessons")}</div><small>{visible?.length}</small></div>
    <p className="lesson-explanation">{tr("experiments.usage")}</p>
    {error && <p role="alert">{error}</p>}
    <div className="memory-list">
      {visible?.length === 0 && <p className="lesson-explanation">{tr("experiments.empty")}</p>}
      {visible?.map(item => <article key={item.id}>
        <div className="memory-scope project">{item.role}</div>
        <div className="memory-copy">
          <h3>{item.text}</h3>
          <footer><span>{item.project} / {item.workflowName}</span><time>{new Date(item.createdAt).toLocaleDateString()}</time></footer>
          <div className="lesson-actions">
            {item.threadId && onOpenThread && <button type="button" onClick={() => onOpenThread(item.threadId)}>{tr("experiments.source")}</button>}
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
