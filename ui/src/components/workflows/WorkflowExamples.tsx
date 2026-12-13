import { ArrowLeft, CircleAlert, Folder, LoaderCircle, Search, Sparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import { getLanguage, t as tr } from "../../../electron/i18n.mjs";
import type { Project } from "../../types";
import type { WorkflowClient } from "../../workflow-types";
import "./workflow-examples.css";

const MAX_EXAMPLES = 5;
type Examples = Awaited<ReturnType<WorkflowClient["examples"]>>;

interface ExamplePickerProps {
  client: WorkflowClient;
  onLearn: (projectId: string, sessionIds: string[], intent: string) => void;
}

/** Only titles, ids and timestamps are requested until the user chooses to send examples. */
export function WorkflowExamples({ client, projects, activeProjectId, onLearn, onBack }: ExamplePickerProps & {
  projects: Project[];
  activeProjectId: string | null;
  onBack: () => void;
}) {
  const available = projects.filter((item) => item.space === "productivity");
  const [selected, setSelected] = useState(activeProjectId);
  const project = available.find((item) => item.id === selected) ?? available[0];
  return (
    <main className="workflow-view" data-testid="workflow-view">
      <div className="wf-examples" data-testid="workflow-examples">
        <header>
          <button className="icon-button" type="button" onClick={onBack} aria-label={tr("workflows.title")}
            title={tr("workflows.title")} data-testid="examples-back"><ArrowLeft size={16} /></button>
          <h2>{tr("examples.title")}</h2>
        </header>
        {project ? (
          <>
            <label className="wf-example-project">
              <Folder size={15} />
              <select value={project.id} aria-label={tr("examples.project")} data-testid="examples-project"
                onChange={(event) => setSelected(event.target.value)}>
                {available.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
              {project.managed ? null : <small title={project.path}>{project.path}</small>}
            </label>
            {/* Switching projects discards all previous selections, search and drafting intent. */}
            <ExamplePicker key={project.id} projectId={project.id} client={client} onLearn={onLearn} />
          </>
        ) : <p className="wf-rule" role="status">{tr("examples.no_project")}</p>}
      </div>
    </main>
  );
}

function ExamplePicker({ projectId, client, onLearn }: ExamplePickerProps & { projectId: string }) {
  const [examples, setExamples] = useState<Examples | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Examples>([]);
  const [intent, setIntent] = useState("");
  useEffect(() => {
    let current = true;
    setError("");
    void client.examples(projectId).then((result) => {
      if (current) setExamples(result);
    }, (reason: unknown) => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { current = false; };
  }, [client, projectId, attempt]);

  if (error) return (
    <div className="wf-banner failed" role="alert">
      <CircleAlert size={16} /><div><span>{error}</span></div>
      <button type="button" className="wf-button" onClick={() => setAttempt((value) => value + 1)}>{tr("app.retry")}</button>
    </div>
  );
  if (!examples) return <div className="wf-loading" role="status"><LoaderCircle size={16} className="spin" />{tr("overlays.loading")}</div>;
  if (!examples.length) return <p className="wf-rule" role="status">{tr("examples.empty")}</p>;

  const search = query.trim().toLocaleLowerCase();
  const matches = examples.filter((item) => [item.title, item.id].some((text) => text.toLocaleLowerCase().includes(search)));
  const remove = (id: string) => setSelected((items) => items.filter((item) => item.id !== id));
  const date = new Intl.DateTimeFormat(getLanguage(), { dateStyle: "medium", timeStyle: "short" });
  return (
    <>
      <div className="wf-example-list">
        <label className="wf-example-search">
          <Search size={15} />
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
            aria-label={tr("examples.search")} placeholder={tr("examples.search")} />
          <small aria-live="polite">{tr("examples.count", { p0: selected.length, p1: MAX_EXAMPLES })}</small>
        </label>
        <div className="wf-example-rows" role="group" aria-label={tr("examples.title")}>
          {matches.length ? matches.map((item) => {
            const checked = selected.some(({ id }) => item.id === id);
            const timestamp = Date.parse(item.updatedAt);
            return (
              <label key={item.id} data-testid="example-row">
                <input type="checkbox" checked={checked} disabled={!checked && selected.length >= MAX_EXAMPLES}
                  onChange={() => checked ? remove(item.id) : setSelected((items) => [...items, item])} />
                <span title={[item.title, item.id].join("\n")}>{item.title || item.id}</span>
                {Number.isFinite(timestamp) ? <time dateTime={item.updatedAt}>{date.format(timestamp)}</time> : null}
              </label>
            );
          }) : <p className="wf-rule" role="status">{tr("examples.no_matches")}</p>}
        </div>
      </div>
      {selected.length ? (
        <div className="wf-example-selected" data-testid="examples-selected">
          {selected.map((item, index) => (
            <button key={item.id} type="button" aria-label={tr("examples.remove", { p0: item.title || item.id })}
              title={[item.title, item.id].join("\n")} onClick={() => remove(item.id)}>
              <b>{String.fromCharCode(65 + index)}</b><span>{item.title || item.id}</span><X size={12} />
            </button>
          ))}
        </div>
      ) : null}
      <textarea className="wf-card-text" rows={3} maxLength={2000} value={intent}
        onChange={(event) => setIntent(event.target.value)} data-testid="examples-intent"
        aria-label={tr("examples.intent")} placeholder={tr("examples.intent")} />
      <footer>
        <p>{tr("examples.disclosure")}</p>
        <button type="button" className="wf-button primary" disabled={!selected.length} data-testid="examples-submit"
          onClick={() => onLearn(projectId, selected.map((item) => item.id), intent.trim())}>
          <Sparkles size={14} />{selected.length ? tr("examples.submit", { p0: selected.length }) : tr("examples.draft")}
        </button>
      </footer>
    </>
  );
}
