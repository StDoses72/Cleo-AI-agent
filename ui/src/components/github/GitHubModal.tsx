import { t as tr } from "../../../electron/i18n.mjs";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpDown, ChevronLeft, ExternalLink, FolderGit2, LoaderCircle, PanelRight, RefreshCw, Search, X } from "lucide-react";
import type { GitHubClient, GitHubItemKind, GitHubProject, GitHubPullRequest, GitHubRepositories, GitHubRepository, PullRequestState } from "../../github-types";
import { Modal } from "../Modal";
import { LabelChips, LabelFilter, Picker, type LabelChoice } from "./GitHubBar";
import { Detail, GroupedList, Row, isPull, issueTask, sectionLabel, type Item, type TaskLookup } from "./GitHubItems";
import { grouped, pullSection, pullSections, sortOrders, sorted, type SortOrder } from "./github-model";
import "./github.css";

interface Listing { items: Item[] | null; totals: Record<PullRequestState, number>; loading: boolean; error: string | null }
const noTotals = { open: 0, merged: 0, closed: 0 };

const kindTitle = (kind: GitHubItemKind) => kind === "pulls" ? "Pull requests" : "Issues";
/** The states a list can be narrowed to: an issue is open or closed; a pull request can also be merged. */
const kindStates = (kind: GitHubItemKind): PullRequestState[] => kind === "pulls" ? ["open", "merged", "closed"] : ["open", "closed"];
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const stateLabel = (state: PullRequestState) => state === "open" ? tr("review.pull_request_open")
  : state === "merged" ? tr("review.pull_request_merged") : tr("review.pull_request_closed");
const orderLabel = (order: SortOrder) => order === "updated" ? tr("github.sort_updated") : order === "created" ? tr("github.sort_created") : tr("github.sort_comments");
/** GitHub's own list of a repository's items in one state. */
const stateUrl = (slug: string, kind: GitHubItemKind, state: PullRequestState) => {
  const search = kind === "issues" ? `is:issue is:${state}` : state === "closed" ? "is:pr is:closed is:unmerged" : `is:pr is:${state}`;
  return `https://github.com/${slug}/${kind}?q=${encodeURIComponent(search)}`;
};

interface GitHubModalProps {
  client: GitHubClient;
  open: boolean;
  /** The page the entry opened: pull requests or issues. An item's link to the other kind changes it. */
  kind: GitHubItemKind;
  onKindChange: (kind: GitHubItemKind) => void;
  /** The user's projects: the repositories on offer are the ones their folders are checkouts of. */
  projects: GitHubProject[];
  /** The project on screen: its repository is the one shown first. */
  activeProjectId: string;
  taskOf: TaskLookup;
  /** Start a development task in a project with its first message written; for an issue, the
   * conversation that message starts becomes the issue's task. */
  onStartTask: (projectId: string, prompt: string, issue: { slug: string; number: number; url: string } | null) => void;
  onOpenThread: (threadId: string) => void;
  onClose: () => void;
}

/** Purpose: One page of a repository's pull requests or of its issues, each item a row, in a window laid
 * out the way a Mac window is. A toolbar stays on top: the window's close control on the leading
 * edge, then what is on show (repository and page), and on the trailing edge the actions on it, the
 * search, and the control that shows or hides the details. Nothing in it moves when the details
 * open. Under it, a bar that scrolls away with the rows narrows and orders them: state (open ones
 * unless asked otherwise), labels, order. Open pull requests are sorted by what happens next and who
 * it waits on. A row's details open beside the list, where the item can be handed to a new task,
 * followed to what was started for it, or opened on GitHub. */
export function GitHubModal({ open, onClose, ...props }: GitHubModalProps) {
  return (
    <Modal open={open} className="overlay-backdrop settings-backdrop" label={kindTitle(props.kind)} onClose={onClose}>
      {open ? <GitHubDialog {...props} onClose={onClose} /> : null}
    </Modal>
  );
}

function GitHubDialog({ client, kind, onKindChange, projects, activeProjectId, taskOf, onStartTask, onOpenThread, onClose }: Omit<GitHubModalProps, "open">) {
  const [repositories, setRepositories] = useState<GitHubRepositories | null>(null);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const [slug, setSlug] = useState<string | null>(null);
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [state, setState] = useState<PullRequestState>("open");
  const [labels, setLabels] = useState<string[]>([]);
  const [order, setOrder] = useState<SortOrder>("updated");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  // The details pane can be put away without giving up the chosen row; choosing a row brings it back.
  const [inspector, setInspector] = useState(true);
  // Rows have gone under the toolbar: it draws its edge.
  const [scrolled, setScrolled] = useState(false);
  // Only the latest read of a list may fill it: an older one that answers late is dropped.
  const reads = useRef<Record<string, number>>({});
  // An item to land on once the other page is on screen (an issue's pull request, or the reverse).
  const landing = useRef<number | null>(null);

  const loadRepositories = () => {
    setRepositoriesError(null);
    client.repositories(projects, activeProjectId).then((result) => {
      setRepositories(result);
      setSlug((current) => current ?? (result.repositories.find((item) => item.projectId === activeProjectId) ?? result.repositories[0])?.slug ?? null);
    }, (error: unknown) => setRepositoriesError(errorText(error)));
  };
  useEffect(loadRepositories, [client]);

  const key = slug ? `${slug}:${kind}` : "";
  const load = (target: string, targetKind: GitHubItemKind) => {
    const id = `${target}:${targetKind}`;
    const read = (reads.current[id] ?? 0) + 1;
    reads.current[id] = read;
    // A list read before stays on screen while it is read again.
    setListings((current) => ({ ...current, [id]: { items: current[id]?.items ?? null, totals: current[id]?.totals ?? noTotals, loading: true, error: null } }));
    const request: Promise<{ items: Item[]; totals: Record<PullRequestState, number> }> = targetKind === "pulls" ? client.pullRequests(target) : client.issues(target);
    request.then(
      ({ items, totals }) => { if (reads.current[id] === read) setListings((current) => ({ ...current, [id]: { items, totals, loading: false, error: null } })); },
      (error: unknown) => { if (reads.current[id] === read) setListings((current) => ({ ...current, [id]: { items: current[id]?.items ?? null, totals: current[id]?.totals ?? noTotals, loading: false, error: errorText(error) } })); },
    );
  };
  useEffect(() => {
    if (slug && !listings[key]) load(slug, kind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // Another page or repository starts on its open items with nothing chosen, unless it was opened for one item.
  useEffect(() => {
    setState("open");
    setSelected(landing.current);
    landing.current = null;
    setQuery("");
    setLabels([]);
  }, [key]);

  const repository: GitHubRepository | undefined = repositories?.repositories.find((item) => item.slug === slug);
  const viewer = repositories?.viewer ?? null;
  const listing: Listing | undefined = listings[key];
  const items = listing?.items ?? [];
  // How many GitHub has in each state, and how many of them this read brought.
  const totals = listing?.totals ?? noTotals;
  const brought = useMemo(() => {
    const count = { open: 0, merged: 0, closed: 0 };
    for (const item of items) count[item.state] += 1;
    return count;
  }, [items]);
  // What the labels menu offers: every label on the page's items, the most used first.
  const choices = useMemo<LabelChoice[]>(() => {
    const found = new Map<string, LabelChoice>();
    for (const item of items) for (const label of item.labels) found.set(label.name, { label, count: (found.get(label.name)?.count ?? 0) + 1 });
    return [...found.values()].sort((a, b) => b.count - a.count || a.label.name.localeCompare(b.label.name));
  }, [items]);
  const needle = query.trim().toLocaleLowerCase();
  const matches = (item: Item) => !needle || [`#${item.number}`, item.title, item.author, ...item.labels.map((label) => label.name),
    ...(isPull(item) ? [item.branch] : [...item.assignees, issueTask(item, taskOf)?.title ?? ""])].join(" ").toLocaleLowerCase().includes(needle);
  // A row shows when it is in the chosen state, carries any chosen label (none chosen passes all), and matches the search.
  const shown = sorted(items.filter((item) => item.state === state
    && (!labels.length || item.labels.some((label) => labels.includes(label.name))) && matches(item)), order);
  const detail = shown.find((item) => item.number === selected) ?? null;
  // An item opened from elsewhere may be in a state that is not on show (a closed issue, a merged pull request): the page turns to it.
  const landed = selected != null ? items.find((item) => item.number === selected) : undefined;
  useEffect(() => {
    if (landed && landed.state !== state) setState(landed.state);
  }, [landed]);
  const select = (number: number) => { setInspector(true); setSelected((current) => current === number && inspector ? null : number); };
  const showDetail = Boolean(detail) && inspector;
  const show = (target: GitHubItemKind, number: number) => {
    setInspector(true);
    if (target === kind) { setQuery(""); setLabels([]); setSelected(number); return; }
    landing.current = number;
    onKindChange(target);
  };
  const startTask = (item: Item) => {
    if (!repository) return;
    onStartTask(repository.projectId, tr(isPull(item) ? "github.review_prompt" : "github.issue_prompt", { p0: item.number, p1: item.title, p2: item.url }),
      isPull(item) ? null : { slug: repository.slug, number: item.number, url: item.url });
    onClose();
  };
  const nothing = needle || labels.length ? tr("github.no_matches")
    : tr(state === "open" ? "github.none_open" : state === "merged" ? "github.none_merged" : "github.none_closed", { p0: kindTitle(kind) });

  return (
    <div className={`github-modal ${showDetail ? "with-detail" : ""}`} data-testid="github-modal" onMouseDown={(event) => event.stopPropagation()}>
      <header className={`github-toolbar ${scrolled || showDetail ? "edged" : ""}`} data-testid="github-toolbar">
        <button className="github-close" type="button" aria-label={tr("github.close")} title={tr("github.close")} data-testid="github-close" onClick={onClose}><X size={13} /></button>
        {/* Where the details take the list's place, the way back to the list leads the toolbar. */}
        {showDetail ? <button className="icon-button github-back" type="button" aria-label={tr("github.back")} title={tr("github.back")} onClick={() => setInspector(false)}><ChevronLeft size={17} /></button> : null}
        <h2 className="github-bar-title">
          {repository && repositories ? (
            <>
              <Picker icon={<FolderGit2 size={15} />} label={tr("github.repositories")} value={repository.slug} strong testId="github-repository"
                options={repositories.repositories.map((item) => ({ value: item.slug, label: item.projectName, note: item.slug }))} onChange={setSlug} />
              <i aria-hidden="true">/</i>
            </>
          ) : null}
          <b>{kindTitle(kind)}</b>
        </h2>
        {slug ? (
          <div className="github-toolbar-end">
            <button className="icon-button" type="button" aria-label={tr("computerpanel.refresh")} title={tr("computerpanel.refresh")}
              disabled={listing?.loading} onClick={() => load(slug, kind)}>
              {listing?.loading ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
            </button>
            <a className="icon-button" href={`https://github.com/${slug}/${kind === "pulls" ? "pulls" : "issues"}`} target="_blank" rel="noreferrer"
              aria-label={tr("github.open_on_github")} title={tr("github.open_on_github")}><ExternalLink size={15} /></a>
            <button className={`icon-button github-inspector-toggle ${showDetail ? "active" : ""}`} type="button" aria-pressed={showDetail} disabled={!detail}
              aria-label={tr(showDetail ? "github.hide_details" : "github.show_details")} title={tr(showDetail ? "github.hide_details" : "github.show_details")}
              data-testid="github-inspector-toggle" onClick={() => setInspector((value) => !value)}><PanelRight size={16} /></button>
            <label className="github-search">
              <Search size={14} />
              <input type="search" value={query} placeholder={tr("sidebar.search")} aria-label={tr("sidebar.search")}
                onChange={(event) => { setQuery(event.target.value); setSelected(null); }} />
            </label>
          </div>
        ) : null}
      </header>
      <div className="github-body">
        {/* The filter bar is the first thing in what scrolls, so it leaves with the first screenful. */}
        <div className="github-scroll" data-testid="github-scroll" onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}>
          {slug ? (
            <div className="github-bar" data-testid="github-bar">
              <div className="segmented-control" role="group" aria-label={tr("github.state")}>
                {kindStates(kind).map((value) => (
                  <button key={value} className={state === value ? "active" : ""} aria-pressed={state === value} type="button"
                    data-testid={`github-filter-${value}`} onClick={() => { setState(value); setSelected(null); }}>
                    {stateLabel(value)}{listing?.items ? <small>{totals[value]}</small> : null}
                  </button>
                ))}
              </div>
              <LabelFilter choices={choices} labels={labels} onChange={(next) => { setLabels(next); setSelected(null); }} />
              <LabelChips choices={choices} labels={labels} onChange={(next) => { setLabels(next); setSelected(null); }} />
              <div className="github-bar-end">
                <Picker icon={<ArrowUpDown size={14} />} label={tr("github.sort")} value={order} testId="github-sort"
                  options={sortOrders.map((value) => ({ value, label: orderLabel(value) }))} onChange={setOrder} />
              </div>
            </div>
          ) : null}
          <div className="github-list" data-testid="github-list" aria-busy={Boolean(listing?.loading)} data-stale={Boolean(listing?.loading && listing.items)}>
            {repositoriesError ? (
              <Notice message={repositoriesError} onRetry={loadRepositories} />
            ) : !repositories ? (
              <Notice loading />
            ) : repositories.unavailable ? (
              <Notice message={tr(repositories.unavailable === "not_installed" ? "github.cli_missing" : "github.cli_signed_out")} onRetry={loadRepositories} />
            ) : !slug ? (
              <Notice message={tr("github.no_repositories")} />
            ) : listing?.error && !listing.items ? (
              <Notice message={listing.error} onRetry={() => load(slug, kind)} />
            ) : !listing?.items ? (
              <Notice loading />
            ) : (
              <>
                {listing.error ? <p className="github-stale" role="alert">{tr("review.pull_request_refresh_failed")}</p> : null}
                {!shown.length ? (
                  <Notice message={nothing} />
                ) : kind === "pulls" && state === "open" ? (
                  <GroupedList groups={grouped(shown as GitHubPullRequest[], pullSections, (pull) => pullSection(pull, viewer))} label={sectionLabel}
                    selected={selected} taskOf={taskOf} onSelect={select} />
                ) : (
                  <ul>{shown.map((item) => <Row key={item.number} item={item} active={item.number === selected} taskOf={taskOf} onSelect={() => select(item.number)} />)}</ul>
                )}
                {/* The read stops at the most recently updated: the rest is one step away on GitHub. */}
                {totals[state] > brought[state] ? (
                  <a className="github-more" href={stateUrl(slug, kind, state)} target="_blank" rel="noreferrer" data-testid="github-more">
                    {tr("github.view_all", { p0: totals[state] })}<ExternalLink size={13} />
                  </a>
                ) : null}
              </>
            )}
          </div>
        </div>
        {showDetail && detail ? (
          <Detail item={detail} taskOf={taskOf} onStartTask={() => startTask(detail)}
            onOpenTask={(threadId) => { onOpenThread(threadId); onClose(); }}
            onShowPull={(pull) => show("pulls", pull.number)} onShowIssue={(number) => show("issues", number)} />
        ) : null}
      </div>
    </div>
  );
}

/** What the list shows instead of rows: reading, a failed read with a way to repeat it, or nothing to list. */
function Notice({ message, loading = false, onRetry }: { message?: string; loading?: boolean; onRetry?: () => void }) {
  return (
    <div className="github-notice" role={onRetry ? "alert" : "status"} data-testid="github-notice">
      {loading ? <><LoaderCircle className="spin" size={16} /><span>{tr("overlays.loading")}</span></> : <span>{message}</span>}
      {onRetry ? <button className="settings-action" type="button" onClick={onRetry}>{tr("app.retry")}</button> : null}
    </div>
  );
}
