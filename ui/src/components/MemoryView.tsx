import { getLanguage, relativeTime } from "../../electron/i18n.mjs";
import { t as tr } from "../../electron/i18n.mjs";
import { useEffect, useMemo, useRef, useState } from "react";
import { dreamStatusLabel } from "../memoryStatus";
import { Timing } from "./Timing";
import { LessonLibrary } from "./LessonLibrary";
import { PreferenceEditor } from "./PreferenceEditor";
import {
  Brain,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Database,
  FolderGit2,
  LoaderCircle,
  RotateCcw,
  Search,
} from "lucide-react";
import type {
  MemoryOverview,
  MemoryOverviewEntry,
  MemoryReviewDetails,
  MemoryReviewSource,
  MemoryViewMode,
} from "../types";

interface MemoryViewProps {
  overview: MemoryOverview;
  mode: MemoryViewMode;
  onOpenThread?: (id: string) => void;
  /** Switch between all memories, project memories and the consolidation queue. */
  onModeChange?: (mode: MemoryViewMode) => void;
  refreshError?: string | null;
  refreshing?: boolean;
  onRetryRefresh?: () => void;
  onLoadReviewDetails: (source: MemoryReviewSource) => Promise<MemoryReviewDetails>;
  /** Re-run consolidation for one failed source; distinct from refreshing the overview. */
  onRetrySource?: (source: MemoryReviewSource) => Promise<unknown>;
}

/** Mirrors MAX_AUTOMATIC_FAILURES in cleo/desktop/background_memory.py. */
const MAX_AUTOMATIC_FAILURES = 3;

const viewCopy = {
  get all() { return {
    title: tr("app.memory"),
    section: tr("memoryview.recently_updated"),
  }; },
  get projects() { return {
    title: tr("memoryview.project_memories"),
    section: tr("memoryview.project_entries"),
  }; },
  get lessons() { return { title: tr("experiments.lessons"), section: tr("experiments.lessons") }; },
  get pending() { return {
    title: tr("memoryview.pending_sources"),
    section: tr("memoryview.pending_sources"),
  }; },
} as const;

export function MemoryView({
  overview,
  mode,
  onModeChange,
  onOpenThread,
  refreshError,
  refreshing,
  onRetryRefresh,
  onLoadReviewDetails,
  onRetrySource,
}: MemoryViewProps) {
  const { summary, dream_agent: dreamAgent } = overview;
  const [query, setQuery] = useState("");
  const [projectKey, setProjectKey] = useState("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [expandedReviewId, setExpandedReviewId] = useState<string | null>(null);
  const [reviewDetails, setReviewDetails] = useState<Record<string, MemoryReviewDetails>>({});
  const [reviewDetailsLoadingId, setReviewDetailsLoadingId] = useState<string | null>(null);
  const [reviewDetailsErrors, setReviewDetailsErrors] = useState<Record<string, string>>({});
  const [detailsRetry, setDetailsRetry] = useState(0);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryErrors, setRetryErrors] = useState<Record<string, string>>({});
  const retryingRef = useRef<string | null>(null);
  const copy = viewCopy[mode];
  const normalizedQuery = query.trim().toLocaleLowerCase();

  const visibleEntries = useMemo(() => {
    const entries = mode === "projects"
      ? overview.entries.filter((entry) => entry.scope === "project")
      : overview.entries;
    return entries.filter((entry) => {
      const key = entry.space && entry.project ? `${entry.space}:${entry.project}` : "project";
      if (mode === "projects" && projectKey !== "all" && key !== projectKey) return false;
      return !normalizedQuery || [entry.title, entry.content, entry.category, entry.project, ...entry.tags]
        .filter(Boolean)
        .some((value) => String(value).toLocaleLowerCase().includes(normalizedQuery));
    });
  }, [mode, normalizedQuery, overview.entries, projectKey]);

  const visibleReviewSources = useMemo(
    () => overview.review_sources.filter((source) =>
      !normalizedQuery || [source.title, source.project, source.session_id, source.last_error, spaceLabel(source.space)]
        .filter(Boolean)
        .some((value) => String(value).toLocaleLowerCase().includes(normalizedQuery)),
    ),
    [normalizedQuery, overview.review_sources],
  );

  const toggleReviewSource = (source: MemoryReviewSource) => {
    setExpandedReviewId(current => current === source.id ? null : source.id);
  };
  const retrySource = async (source: MemoryReviewSource) => {
    if (!onRetrySource || retryingRef.current !== null) return;
    retryingRef.current = source.id;
    setRetryingId(source.id);
    setRetryErrors(current => ({ ...current, [source.id]: "" }));
    try {
      await onRetrySource(source);
    } catch (error) {
      setRetryErrors(current => ({ ...current,
        [source.id]: error instanceof Error ? error.message : tr("memoryview.could_not_retry_consolidation") }));
    } finally {
      retryingRef.current = null;
      setRetryingId(current => current === source.id ? null : current);
    }
  };
  const expandedSource = overview.review_sources.find(source => source.id === expandedReviewId);
  useEffect(() => {
    const source = expandedSource;
    if (!source || (reviewDetails[source.id]?.source_version ?? -1) >= source.source_version) return;
    let current = true;
    setReviewDetailsLoadingId(source.id);
    setReviewDetailsErrors((current) => ({ ...current, [source.id]: "" }));
    void onLoadReviewDetails(source).then(details => {
      if (current) setReviewDetails(saved => ({ ...saved, [source.id]: details }));
    }).catch(error => {
      if (current) setReviewDetailsErrors(saved => ({ ...saved,
        [source.id]: error instanceof Error ? error.message : tr("memoryview.could_not_read_the_conversation") }));
    }).finally(() => {
      if (current) setReviewDetailsLoadingId(saved => saved === source.id ? null : saved);
    });
    return () => {
      current = false;
      setReviewDetailsLoadingId((current) => current === source.id ? null : current);
    };
  }, [expandedSource?.id, expandedSource?.source_version, detailsRetry]);

  const dreamStatus = retryingId ? tr("memoryview.consolidating") : dreamStatusLabel(dreamAgent);

  return (
    <main className="memory-view" data-testid="memory-view" data-mode={mode}>
      <header className="memory-view-header">
        <div>
          <h2>{tr("app.memory")}</h2>
          {onModeChange ? (
            <div className="memory-tabs" role="tablist" aria-label={tr("app.memory")}>
              {([
                ["all", tr("threadsidebar.all_memories"), summary.active_memories],
                ["projects", tr("memoryview.project_memories"), summary.project_memories],
                ["lessons", tr("experiments.lessons"), null],
                ["pending", tr("memoryview.pending_sources"), summary.pending_sources],
              ] as const).map(([value, label, count]) => (
                <button key={value} type="button" role="tab" aria-selected={mode === value}
                  className={mode === value ? "active" : ""} data-testid={`memory-nav-${value}`}
                  onClick={() => onModeChange(value)}>
                  {label}{count !== null && <small>{count}</small>}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <label className="memory-search">
          <Search size={15} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={mode === "pending" ? tr("memoryview.search_conversations_or_projects") : tr("memoryview.search_memories")}
            aria-label={mode === "pending" ? tr("memoryview.search_sources_awaiting_confirmation") : tr("memoryview.search_memories")}
          />
        </label>
      </header>

      {refreshError && <div className="memory-review-error" role="alert"><span>{refreshError}</span>
        <button disabled={refreshing} onClick={onRetryRefresh}>{tr("app.retry")}</button></div>}

      {overview.issues?.map((issue) => (
        <p role="status" key={`${issue.space}:${issue.project}`}>
          {issue.project}{tr("punctuation.colon")}{issue.error === "legacy_conflicts_excluded"
            ? tr("memorysources.legacy_excluded") : issue.questions?.join(" ") || issue.error}
        </p>
      ))}

      <div className="memory-summary" role="status">
        <span>{tr("memoryview.memory_consolidation")}{dreamStatus}</span>
        {dreamAgent.last_processed_at && <span>{tr("memoryview.last_consolidated")}{formatRelativeTime(dreamAgent.last_processed_at)}</span>}
      </div>

      {(overview.timingError || Boolean(overview.timings?.length)) && <details className="memory-timing-history">
        <summary>{tr("memoryview.consolidation_duration")}</summary>
        {overview.timingError ? <p role="alert">{overview.timingError}</p>
          : overview.timings?.map(timing => <div key={timing.id}>
            <span>{timing.title || timing.sessionId} · {timing.project} · {new Date(timing.createdAt).toLocaleString(getLanguage())}</span>
            <Timing summary={timing} />
          </div>)}
      </details>}

      {mode === "projects" ? (
        <nav className="memory-project-filter" aria-label={tr("memoryview.filter_memory_projects")}>
          <button
            type="button"
            className={projectKey === "all" ? "active" : ""}
            onClick={() => setProjectKey("all")}
          >
            <span>{tr("memoryview.all_projects")}</span><small>{summary.project_memories}</small>
          </button>
          {overview.project_summaries.map((project) => {
            const key = `${project.space}:${project.project}`;
            return (
              <button
                type="button"
                key={key}
                className={projectKey === key ? "active" : ""}
                onClick={() => setProjectKey(key)}
              >
                <span>{project.project}</span>
                <small>{spaceLabel(project.space)} · {project.memory_count}</small>
              </button>
            );
          })}
        </nav>
      ) : null}

      {mode === "lessons" ? (
        <LessonLibrary query={normalizedQuery} onOpenThread={onOpenThread} />
      ) : mode === "pending" ? (
        <ReviewQueue
          sources={visibleReviewSources}
          filtered={Boolean(normalizedQuery)}
          expandedId={expandedReviewId}
          details={reviewDetails}
          detailsLoadingId={reviewDetailsLoadingId}
          detailsErrors={reviewDetailsErrors}
          onToggle={(source) => void toggleReviewSource(source)}
          onRetryDetails={() => setDetailsRetry(value => value + 1)}
          retryingId={retryingId}
          retryErrors={retryErrors}
          onRetry={onRetrySource ? (source) => void retrySource(source) : undefined}
        />
      ) : (
        <MemoryLedger
          onChanged={onRetryRefresh}
          entries={visibleEntries}
          filtered={Boolean(normalizedQuery) || (mode === "projects" && projectKey !== "all")}
          title={copy.section}
          expandedId={expandedId}
          onToggle={(id) => setExpandedId((current) => current === id ? null : id)}
        />
      )}

    </main>
  );
}

function MemoryLedger({
  entries,
  filtered,
  title,
  expandedId,
  onToggle,
  onChanged,
}: {
  entries: MemoryOverviewEntry[];
  filtered: boolean;
  title: string;
  expandedId: string | null;
  onToggle: (id: string) => void;
  onChanged?: () => void;
}) {
  return (
    <section className="memory-list-section">
      <div className="memory-list-heading"><div><Brain size={16} /><span>{title}</span></div><small>{entries.length} {tr("memoryview.entries")}</small></div>
      <div className="memory-list" data-testid="memory-ledger">
        {entries.length ? entries.map((memory) => {
          const expanded = memory.id === expandedId;
          // A short entry's title is its own text (or the start of it): say it once.
          const plain = (text: string) => text.replace(/[\s。．.；;…]+$/u, "").trim();
          const repeats = plain(memory.content).startsWith(plain(memory.title));
          return (
            <article key={memory.id} className={expanded ? "expanded" : ""}>
              <div className={`memory-scope ${memory.scope}`}>
                {categoryLabel(memory.category)}
              </div>
              <div className="memory-copy">
                <button type="button" className="memory-entry-toggle" onClick={() => onToggle(memory.id)} aria-expanded={expanded}>
                  <span><h3>{repeats ? memory.content : memory.title}</h3>{repeats ? null : <p>{memory.content}</p>}</span>
                  <ChevronDown size={15} />
                </button>
                <footer>
                  <span>{`${spaceLabel(memory.space)} / ${memory.project}`}</span>
                  <time>{formatRelativeTime(memory.updated_at)}</time>
                </footer>
                {expanded ? <MemoryDetails memory={memory} onChanged={onChanged} /> : null}
              </div>
            </article>
          );
        }) : <EmptyMemoryState icon="memory" filtered={filtered} />}
      </div>
    </section>
  );
}

function MemoryDetails({ memory, onChanged }: { memory: MemoryOverviewEntry; onChanged?: () => void }) {
  if (memory.scope === "project") {
    return (
      <div className="memory-entry-details">
        {memory.project && memory.space && memory.category === "preference" && onChanged ? (
          <PreferenceEditor key={memory.content} space={memory.space} project={memory.project}
            original={memory.content} onChanged={onChanged} />
        ) : null}
        <small>{tr("preferences.project_history")}</small>
        {memory.history?.length ? memory.history.map((entry) => (
          <p key={entry.commit}>
            <code>{entry.commit.slice(0, 8)}</code> {entry.summary}
            <time>{formatDateTime(entry.created_at)}</time>
          </p>
        )) : <p>{tr("memoryview.no_committed_memory_changes_yet")}</p>}
      </div>
    );
  }
  return (
    <div className="memory-entry-details">
      <dl>
        <div><dt>{tr("memoryview.confidence")}</dt><dd>{Math.round(memory.confidence * 100)}%</dd></div>
        <div><dt>{tr("memoryview.importance")}</dt><dd>{memory.importance} / 5</dd></div>
        <div><dt>{tr("memoryview.evidence")}</dt><dd>{memory.evidence_count} {tr("memoryview.entries")}</dd></div>
      </dl>
      {memory.tags.length ? <div className="memory-tags">{memory.tags.map((tag) => <span key={tag}>{tag}</span>)}</div> : null}
    </div>
  );
}

function ReviewQueue({
  sources,
  filtered,
  expandedId,
  details,
  detailsLoadingId,
  detailsErrors,
  onToggle,
  onRetryDetails,
  retryingId,
  retryErrors,
  onRetry,
}: {
  sources: MemoryReviewSource[];
  filtered: boolean;
  expandedId: string | null;
  details: Record<string, MemoryReviewDetails>;
  detailsLoadingId: string | null;
  detailsErrors: Record<string, string>;
  onToggle: (source: MemoryReviewSource) => void;
  onRetryDetails: () => void;
  retryingId: string | null;
  retryErrors: Record<string, string>;
  onRetry?: (source: MemoryReviewSource) => void;
}) {
  return (
    <section className="memory-list-section memory-review-section">
      <div className="memory-list-heading"><div><CircleAlert size={16} /><span>{tr("memoryview.pending_sources")}</span></div><small>{sources.length} {tr("memoryview.items")}</small></div>
      <div className="memory-review-list" data-testid="memory-review-list">
        {sources.length ? sources.map((source) => {
          const expanded = expandedId === source.id;
          const retrying = retryingId === source.id;
          const retryError = retryErrors[source.id];
          return (
            <article key={source.id} data-status={source.status} className={expanded ? "expanded" : ""}>
              <span className="memory-review-icon">{source.status === "failed" ? <CircleAlert size={16} /> : <FolderGit2 size={16} />}</span>
              <div className="memory-review-copy">
                <button type="button" className="memory-review-toggle" onClick={() => onToggle(source)} aria-expanded={expanded}>
                  <span className="memory-review-summary">
                    <span className="memory-review-title"><strong>{source.title || tr("memoryview.conversations_in_value", { p0: source.project })}</strong><span>{source.status === "failed" ? tr("memoryview.consolidation_failed") : tr("memoryview.awaiting_consolidation")}</span></span>
                    {source.status === "failed" && source.last_error && <p>{source.last_error}</p>}
                    <footer><span>{source.project} · {spaceLabel(source.space)}</span><time>{formatRelativeTime(source.updated_at)}</time></footer>
                  </span>
                  <ChevronDown size={15} />
                </button>
                {source.status === "failed" && onRetry ? (
                  <div className="memory-review-actions">
                    <button type="button" className="secondary" data-testid="memory-review-retry"
                      disabled={retryingId !== null} aria-busy={retrying} onClick={() => onRetry(source)}>
                      {retrying ? <LoaderCircle className="spin" size={14} /> : <RotateCcw size={14} />}
                      {retrying ? tr("memoryview.retrying_consolidation") : tr("memoryview.retry_consolidation")}
                    </button>
                    {source.failure_count >= MAX_AUTOMATIC_FAILURES
                      ? <small>{tr("memoryview.automatic_retries_exhausted")}</small> : null}
                    {retryError ? <span className="memory-review-retry-error" role="alert"><CircleAlert size={14} />{retryError}</span> : null}
                  </div>
                ) : null}
              </div>
              {expanded ? (
                <MemoryReviewDetailsPanel
                  details={(details[source.id]?.source_version ?? -1) >= source.source_version ? details[source.id] : undefined}
                  loading={detailsLoadingId === source.id}
                  error={detailsErrors[source.id]}
                  onRetry={onRetryDetails}
                />
              ) : null}
            </article>
          );
        }) : <EmptyMemoryState icon="review" filtered={filtered} />}
      </div>
    </section>
  );
}

function MemoryReviewDetailsPanel({
  details,
  loading,
  error,
  onRetry,
}: {
  details?: MemoryReviewDetails;
  loading: boolean;
  error?: string;
  onRetry: () => void;
}) {
  if (loading) {
    return <div className="memory-review-details-status"><LoaderCircle className="spin" size={14} />{tr("memoryview.loading_conversation")}</div>;
  }
  if (error) {
    return <div className="memory-review-details-status error" role="alert"><CircleAlert size={14} />{error}<button onClick={onRetry}>{tr("app.retry")}</button></div>;
  }
  if (!details) return null;
  return (
    <div className="memory-review-details">
      <header>
        <strong>{tr("memoryview.conversation_content")}</strong>
      </header>
      <div className="memory-review-events">
        {details.events.length ? details.events.map((event) => {
          const content = formatReviewValue(event.content);
          const metadata = Object.keys(event.metadata).length
            ? formatReviewValue(event.metadata)
            : "";
          return (
            <div className="memory-review-event" key={event.id}>
              <header>
                <strong>{reviewEventLabel(event.type, event.metadata)}</strong>
                {event.created_at ? <time>{formatDateTime(event.created_at)}</time> : null}
              </header>
              {content ? typeof event.content === "string" && ["human", "ai"].includes(event.type)
                ? <p className="memory-review-text">{content}</p> : <pre>{content}</pre> : null}
              {metadata ? <details><summary>{tr("memoryview.technical_details")}</summary><pre className="metadata">{metadata}</pre></details> : null}
            </div>
          );
        }) : <p>{tr("memoryview.no_content_available_to_consolidate")}</p>}
      </div>
      {details.omitted_events.length ? (
        <details className="memory-review-omitted">
          <summary>{tr("memoryview.other_records")}</summary>
          {details.omitted_events.map((event) => (
            <div key={event.id}>
              <code>#{event.seq}</code>
              <strong>{event.type}</strong>
              <span>{event.actor}</span>
              {event.created_at ? <time>{formatDateTime(event.created_at)}</time> : null}
            </div>
          ))}
        </details>
      ) : null}
    </div>
  );
}

function EmptyMemoryState({ icon, filtered }: { icon: "memory" | "review"; filtered: boolean }) {
  return (
    <div className="memory-empty-state">
      {icon === "review" ? <CheckCircle2 size={20} /> : <Database size={20} />}
      <strong>{icon === "review" ? filtered ? tr("memoryview.no_matching_conversations") : tr("memoryview.no_sources_awaiting_confirmation") : filtered ? tr("memoryview.no_matching_memories") : tr("memoryview.no_memories_yet")}</strong>
    </div>
  );
}

function categoryLabel(category: string) {
  return {
    fact: tr("memoryview.fact"),
    decision: tr("memoryview.decision"),
    constraint: tr("memoryview.constraint"),
    correction: tr("memoryview.correction"),
    preference: tr("memoryview.preference"),
    action: tr("memoryview.action"),
    pattern: tr("memoryview.pattern"),
    artifact: tr("memoryview.artifact"),
    question: tr("memoryview.issue"),
  }[category] ?? tr("memoryview.project");
}

function reviewEventLabel(type: string, metadata: Record<string, unknown>) {
  if (type === "human") return tr("memoryview.user_message");
  if (type === "ai") return tr("memoryview.assistant_message");
  if (type === "tool_event") {
    const name = typeof metadata.name === "string" ? metadata.name : tr("memoryview.tool_call");
    return tr("memoryview.tool_value", { p0: name });
  }
  return type.replaceAll("_", " ");
}

function formatReviewValue(value: unknown) {
  if (value === null || value === undefined || value === "") return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function spaceLabel(space: MemoryOverviewEntry["space"] | MemoryReviewSource["space"]) {
  return space === "productivity" ? tr("memoryview.development_space") : space === "non_productivity" ? tr("memoryview.chat_space") : tr("memoryview.global");
}

function formatRelativeTime(value: string | null) {
  if (!value) return "—";
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return "—";
  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (elapsedMinutes < 1) return tr("memoryview.just_now");
  if (elapsedMinutes < 60) return getLanguage() === "en" ? relativeTime(elapsedMinutes, "minute") : tr("memoryview.value_minutes_ago", { p0: elapsedMinutes });
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return getLanguage() === "en" ? relativeTime(elapsedHours, "hour") : tr("memoryview.value_hours_ago", { p0: elapsedHours });
  return getLanguage() === "en" ? relativeTime(Math.floor(elapsedHours / 24), "day") : tr("memoryview.value_days_ago", { p0: Math.floor(elapsedHours / 24) });
}

function formatDateTime(value: string) {
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return "—";
  return new Intl.DateTimeFormat(getLanguage(), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}
