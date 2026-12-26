import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, GitGraph, LoaderCircle, RefreshCw, Search, X } from "lucide-react";
import messages from "../../electron/git-graph-locales.json";
import { relativeTime } from "../../electron/i18n.mjs";
import { dateTime, getLanguage, useLanguage } from "../i18n";
import { cleoClient } from "../services/cleoClient";
import type { Project, Thread } from "../types";
import { graphSyncEvent, type GitSyncStatus } from "../git-pull-sync";
import { pullMark } from "./github/GitHubItems";
import { layoutGraph, pullsByCommit, type GraphPull, type GitDetail, type GitFile, type GitPatch, type GitRow, type GraphRow, type HistoryPage, type Track } from "./gitGraph";
import "./git-graph.css";

type Translate = (key: keyof typeof messages) => string;
const ROW = 52, OVERSCAN = 6;
const short = (sha: string) => sha.slice(0, 8);
const tint = (track: Track) => ({ "--line-color": track.color } as CSSProperties);
const x = (column: number) => 14 + 15 * column;

function age(time: number, text: Translate) {
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (!minutes) return text("justNow");
  if (Math.abs(minutes) < 60) return relativeTime(minutes, "minute");
  if (Math.abs(minutes) < 1440) return relativeTime(Math.round(minutes / 60), "hour");
  if (Math.abs(minutes) < 10080) return relativeTime(Math.round(minutes / 1440), "day");
  return new Date(time).toLocaleDateString(getLanguage(), { month: "short", day: "numeric" });
}

function PullBadge({ pull }: { pull: GraphPull }) {
  const { icon: Icon, tone, label } = pullMark(pull.state, pull.draft);
  return <b className="gg-pull" data-state={tone} title={pull.title}>
    <Icon size={11} aria-hidden="true" />#{pull.number} {label}
  </b>;
}

function Badges({ commit, history }: { commit: GitRow; history: HistoryPage }) {
  const current = history.head === commit.sha;
  // Keep release tags visible even when local and remote refs share a tip.
  const refs = commit.refs.filter(ref => !(current && ref.type === "branch" && ref.name === history.branch))
    .filter(ref => ref.type !== "remote" || !commit.refs.some(local => local.type === "branch" && ref.name.endsWith("/" + local.name)))
    .sort((a, b) => Number(b.type === "tag") - Number(a.type === "tag"));
  return <>
    {current && <b className="gg-ref head">HEAD{history.branch && " → " + history.branch}</b>}
    {refs.slice(0, current ? 1 : 2).map(ref => <b key={ref.type + ref.name} className={"gg-ref " + ref.type}>{ref.name}</b>)}
    {refs.length > (current ? 1 : 2) && <small>+{refs.length - (current ? 1 : 2)}</small>}
  </>;
}

function Rails({ row, width, highlighted, head }: { row: GraphRow; width: number; highlighted?: number; head: boolean }) {
  const cx = x(row.track.column);
  const path = (track: Track, d: string) => <path key={track.id + d} stroke={track.color} d={d}
    strokeWidth={highlighted === track.id ? 2.6 : 1.9} opacity={highlighted === undefined || highlighted === track.id ? 1 : 0.22} />;
  return <svg className="gg-rails" aria-hidden="true" width={width} height={ROW} fill="none">
    {row.through.map(track => path(track, `M${x(track.column)} 0V52`))}
    {row.incoming.map(track => path(track, `M${x(track.column)} 0 C${x(track.column)} 15 ${cx} 12 ${cx} 26`))}
    {row.outgoing.map(track => path(track, `M${cx} 26 C${cx} 40 ${x(track.column)} 37 ${x(track.column)} 52`))}
    {head && <circle cx={cx} cy={26} r={9} fill={row.track.color} fillOpacity=".18" stroke={row.track.color} strokeOpacity=".48" />}
    {row.outgoing.length > 1
      ? <><circle cx={cx} cy={26} r={5.3} fill="var(--canvas)" stroke={row.track.color} strokeWidth={2} />
        <circle cx={cx} cy={26} r={2} fill={row.track.color} /></>
      : <circle cx={cx} cy={26} r={4.5} fill={row.track.color} stroke="var(--canvas)" strokeWidth={1.6} />}
  </svg>;
}

function Patch({ root, sha, file, text }: { root: string; sha: string; file: GitFile; text: Translate }) {
  const [patch, setPatch] = useState<GitPatch | null>();
  useEffect(() => {
    let live = true;
    void cleoClient.sourceControl<GitPatch>("gitPatch", { root, sha, path: file.path })
      .then(value => { if (live) setPatch(value); }, () => { if (live) setPatch(null); });
    return () => { live = false; };
  }, [root, sha, file.path]);
  if (!patch) return <p>{text(patch === null ? "patchFailed" : "loading")}</p>;
  return <div className="gg-patch">{patch.patch ? patch.patch.split("\n").map((line, i) =>
    <div key={i} className={line.startsWith("+") ? "gg-add" : line.startsWith("-") ? "gg-del" : line.startsWith("@@") ? "gg-hunk" : ""}>{line || " "}</div>)
    : text("emptyPatch")}{patch.truncated && <p>{text("shortened")}</p>}</div>;
}

function Detail({ sha, root, text, rows, pulls, jump }: {
  pulls?: GraphPull[]; sha: string; root: string; text: Translate; rows: GraphRow[]; jump: (sha: string) => void;
}) {
  const [detail, setDetail] = useState<GitDetail | null>();
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void cleoClient.sourceControl<GitDetail>("gitCommit", { root, sha })
      .then(value => { if (live) setDetail(value); }, () => { if (live) setDetail(null); });
    return () => { live = false; };
  }, [root, sha]);
  if (!detail) return <div className="gg-state" role="status">{text(detail === null ? "failed" : "loading")}</div>;
  const [subject, ...body] = detail.message.split("\n");
  const refs = rows.find(r => r.commit.sha === sha)?.commit.refs;
  return <div className="gg-info">
    <h3>{subject || short(sha)}</h3>
    <div className="gg-author">{detail.author} · {dateTime(detail.time)}</div>
    {!!pulls?.length && <div className="gg-details-refs">{pulls.map(pull =>
      <a className="gg-pull-link" key={pull.number} href={pull.url} target="_blank" rel="noreferrer">
        <PullBadge pull={pull} />{pull.title}
      </a>)}</div>}
    {!!refs?.length && <div className="gg-details-refs">{refs.map(ref =>
      <span className={"gg-ref " + ref.type} key={ref.type + ref.name}>{ref.name}</span>)}</div>}
    {body.join("\n").trim() && <p>{body.join("\n").trim()}</p>}
    {!!detail.parents.length && <h4>{text("parent")}</h4>}
    {detail.parents.map(parent => {
      const info = rows.find(r => r.commit.sha === parent);
      return <button type="button" key={parent} className="gg-parent" onClick={() => jump(parent)} title={info?.commit.subject || parent}>
        <i style={{ background: info?.track.color }} /><code>{short(parent)}</code>
        <span>{info?.commit.subject}</span><ChevronRight size={13} />
      </button>;
    })}
    <h4>{text("files")} · {detail.totalFiles} {detail.parents.length > 1 && <small>{text("firstParent")}</small>}</h4>
    {detail.files.map(f => {
      const expanded = files.includes(f.path);
      return <div className="gg-file" key={f.path}>
        <button type="button" className="gg-file-name" aria-expanded={expanded} title={f.path}
          onClick={() => setFiles(expanded ? files.filter(path => path !== f.path) : [...files, f.path])}>
          {expanded ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}
          <code className={f.status === "A" ? "gg-add" : f.status === "D" ? "gg-del" : ""}>{f.status}</code>
          <span>{f.path}</span>
          {f.binary ? <small>{text("binary")}</small> : <><code className="gg-add">+{f.additions}</code><code className="gg-del">−{f.deletions}</code></>}
        </button>
        {expanded && (f.binary ? <p>{f.path}</p> : <Patch file={f} sha={sha} root={root} text={text} />)}
      </div>;
    })}
    {detail.totalFiles > detail.files.length && <p>{text("limited")}</p>}
  </div>;
}

const empty: HistoryPage = { repository: false, commits: [], cursor: null };
type GraphProps = { thread: Thread | null; project: Project | null; onCopyText: (value: string) => void };

export function GitGraphPanel({ thread, project, onCopyText }: GraphProps) {
  const language = useLanguage();
  const text: Translate = key => messages[key][language];
  const root = project?.managed ? null : thread?.cwd || project?.path;
  if (!root || !window.cleoDesktop?.git) return <div className="gg-state"><GitGraph size={18}/>{text(!root ? "noRepo" : "desktopOnly")}</div>;
  return <History key={JSON.stringify([thread?.id, project?.id, root, project?.branch])}
    root={root} name={project?.name || root} text={text} onCopyText={onCopyText} />;
}

function History({ root, name, text, onCopyText }: {
  root: string; name: string; text: Translate; onCopyText: GraphProps["onCopyText"];
}) {
  const [generation, setGeneration] = useState(0);
  const [pullRevision, setPullRevision] = useState(0);
  const [sync, setSync] = useState<GitSyncStatus | "pending">();
  const syncing = useRef(false);
  const [pulls, setPulls] = useState<GraphPull[]>([]);
  const [pullsFailed, setPullsFailed] = useState(false);
  const byCommit = useMemo(() => pullsByCommit(pulls), [pulls]);
  const [history, setHistory] = useState<HistoryPage>();
  const [error, setError] = useState<"failed" | "stale">();
  const [search, setSearch] = useState<string | null>(null);
  const [stack, setStack] = useState<string[]>([]);
  const [pinned, setPinned] = useState<number>();
  const [hovered, setHovered] = useState<number>();
  const [rowHover, setRowHover] = useState<string>();
  const [page, setPage] = useState(0);
  const [viewport, setViewport] = useState({ top: 0, height: 0, total: 0 });
  const scroll = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const sha = stack.at(-1);
  const filter = search?.toLowerCase().trim();
  const cursor = useRef<HistoryPage["cursor"]>(null);

  // Reload from page one after a fetch. A response for the old ref snapshot
  // cannot be appended to the new generation, even during a project switch.
  function reload() {
    setPinned(undefined);
    setHovered(undefined);
    setRowHover(undefined);
    cursor.current = null;
    setError(undefined);
    setHistory(undefined);
    setPage(0);
    setGeneration(value => value + 1);
    if (scroll.current) scroll.current.scrollTop = 0;
  }
  async function refresh(pullUrl?: string) {
    if (syncing.current) return;
    syncing.current = true;
    setSync("pending");
    const result = await cleoClient.sourceControl<{ status: GitSyncStatus }>("gitSync", { root, pullUrl })
      .catch(() => ({ status: "failed" as const }));
    syncing.current = false;
    setSync(result.status);
    if (!pullUrl) setPullRevision(value => value + 1);
    reload();
  }
  useEffect(() => {
    const updated = (event: Event) => {
      const detail = (event as CustomEvent<{ root: string; status: GitSyncStatus }>).detail;
      if (detail.root !== root || syncing.current) return;
      setSync(detail.status);
      setPullRevision(value => value + 1);
      reload();
    };
    window.addEventListener(graphSyncEvent, updated);
    return () => window.removeEventListener(graphSyncEvent, updated);
  }, [root]);

  useEffect(() => {
    let live = true;
    void cleoClient.sourceControl<HistoryPage>("gitHistory", { root, cursor: cursor.current })
      .then(next => {
        if (!live) return;
        if (next.stale) { setError("stale"); return; }
        cursor.current = next.cursor;
        setHistory(current => ({ ...next, commits: [...(current?.commits ?? []), ...next.commits] }));
      }, () => { if (live) setError("failed"); });
    return () => { live = false; };
  }, [root, page, generation]);

  // GitHub is optional. Its response must not block local history or cause a
  // network request on every page, search, file expansion or parent jump.
  useEffect(() => {
    let live = true;
    // Skip transient mounts when the user switches projects quickly.
    const timer = window.setTimeout(async () => {
      try {
        const result = await cleoClient.sourceControl<{ pulls: GraphPull[]; missingPullUrl?: string }>("gitGraphPulls", { root });
        if (!live) return;
        setPulls(result.pulls);
        setPullsFailed(false);
        if (!pullRevision && result.missingPullUrl) void refresh(result.missingPullUrl);
      } catch {
        if (live) { setPulls([]); setPullsFailed(true); }
      }
    }, 100);
    return () => { live = false; window.clearTimeout(timer); };
  }, [root, pullRevision]);

  useLayoutEffect(() => {
    const element = scroll.current!;
    const list = element.parentElement!;
    const measure = () => {
      const top = Math.floor(element.scrollTop / ROW) * ROW;
      const height = element.clientHeight, total = list.clientHeight;
      setViewport(old => old.top === top && old.height === height && old.total === total ? old : { top, height, total });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(list);
    element.addEventListener("scroll", measure);
    return () => { observer.disconnect(); element.removeEventListener("scroll", measure); };
  }, []);
  useEffect(() => {
    if (sha || filter || error || !history?.cursor || !viewport.height) return;
    if (viewport.top + viewport.height + ROW * 3 >= history.commits.length * ROW) setPage(history.cursor.offset);
  }, [viewport, history, filter, error, sha]);

  const { rows, width } = useMemo(() => layoutGraph(history?.commits ?? [], history?.head ?? null, history?.branch ?? null), [history]);
  const visible = filter ? rows.filter(({ commit, track }) =>
    [commit.subject, commit.author, commit.sha, track.name, ...commit.refs.map(r => r.name),
      ...(byCommit.get(commit.sha) ?? []).map(pull => `PR #${pull.number} ${pull.title}`)]
      .some(s => s.toLowerCase().includes(filter))) : rows;
  const offset = Math.floor(viewport.top / ROW);
  const size = Math.ceil(viewport.height / ROW) + 1;
  const start = Math.max(0, offset - OVERSCAN);
  const rendered = visible.slice(start, offset + size + OVERSCAN);
  const tracks = new Map<number, Track>();
  // Base legend membership on the whole panel. A wrapped legend must not
  // change its own membership by subtracting a row from the viewport.
  for (const row of visible.slice(offset, offset + Math.ceil(viewport.total / ROW) + 1)) {
    for (const line of [row.track, ...row.incoming, ...row.outgoing, ...row.through]) tracks.set(line.id, line);
  }
  const railWidth = filter ? 12 : x(Math.max(1, width - 1)) + 17;
  const current = hovered !== undefined && tracks.has(hovered) ? hovered : pinned !== undefined && tracks.has(pinned) ? pinned : undefined;
  const parents = rowHover ? rendered.find(r => r.commit.sha === rowHover)?.commit.parents : undefined;
  const active = stack.length ? rows.findIndex(r => r.commit.sha === sha) : -1;
  const goBack = () => setStack(old => old.slice(0, -1));
  function changeSearch(value: string | null) {
    setSearch(value); setPinned(undefined); setHovered(undefined); setRowHover(undefined);
    if (scroll.current) scroll.current.scrollTop = 0;
  }
  useLayoutEffect(() => {
    if (sha) back.current?.focus({ preventScroll: true });
  }, [sha]);

  return <section className="gg" data-testid="git-graph" aria-label={text("history")} onKeyDown={event => {
    if (event.key !== "Escape") return;
    if (sha) goBack();
    else if (search !== null) changeSearch(null);
    else setPinned(undefined);
  }}>
    <header className="gg-head">
      <strong title={root}>{name}</strong>
      {history?.repository && <code title={history.branch || text("detached")}>{history.branch || text("detached")}</code>}
      <button type="button" disabled={!!sha} className={"icon-button" + (search !== null ? " active" : "")} aria-label={text("search")} title={text("search")}
        onClick={() => changeSearch(search === null ? "" : null)}><Search size={14}/></button>
      <button type="button" className="icon-button" disabled={sync === "pending"}
        aria-label={text("refresh")} title={text(sync === "pending" ? "syncing" : "refresh")} onClick={() => void refresh()}>
        <RefreshCw className={sync === "pending" ? "spin" : undefined} size={14}/>
      </button>
    </header>
    {(sync === "failed" || sync === "no_remote" || pullsFailed) && <div className="gg-warning" role="status">
      {text(sync === "failed" ? "syncFailed" : sync === "no_remote" ? "noRemote" : "pullsFailed")}
    </div>}
    <div className="gg-view">
      <div className="gg-list" inert={!!sha}>
        {search !== null && <input className="gg-search" autoFocus value={search} placeholder={text("search")} aria-label={text("search")}
          onChange={e => changeSearch(e.target.value)} />}
        {!filter && !!tracks.size && <div className="gg-legend" role="group" aria-label={text("legend")}
          onMouseLeave={() => setHovered(undefined)}>
          {Array.from(tracks.values()).sort((a, b) => a.column - b.column || a.id - b.id).map(t =>
            <button key={t.id} type="button" style={tint(t)} aria-pressed={pinned === t.id}
              title={text("showLine") + " · " + t.name} onMouseEnter={() => setHovered(t.id)}
              onClick={() => setPinned(pinned === t.id ? undefined : t.id)}><i/><span>{t.name}</span></button>)}
        </div>}
        <div className="gg-scroll" ref={scroll} data-testid="git-graph-scroll">
          {visible.length > 0 && <div className="gg-canvas" style={{ height: visible.length * ROW, minWidth: railWidth + 184 }}>
            {rendered.map((row, i) => {
              const c = row.commit;
              const isHead = c.sha === history?.head;
              const linked = byCommit.get(c.sha);
              return <button key={c.sha} type="button" data-sha={c.sha}
                className={"gg-row" + (isHead ? " head" : "") + (parents?.includes(c.sha) ? " related" : "")}
                style={{ ...tint(row.track), top: (start + i) * ROW, paddingLeft: railWidth }}
                data-line={row.track.id} aria-pressed={current === row.track.id}
                onClick={() => setStack([c.sha])} onMouseEnter={() => setRowHover(c.sha)} onMouseLeave={() => setRowHover(undefined)}
                title={[c.subject, ...c.refs.map(ref => ref.name)].join("\n")}>
                {!filter && <Rails row={row} width={railWidth} highlighted={current} head={isHead} />}
                <span className="gg-subject">{c.subject || short(c.sha)}</span>
                <span className="gg-meta">
                  {linked && <PullBadge pull={linked[0]} />}
                  {linked && linked.length > 1 && <small>+{linked.length - 1}</small>}
                  <Badges commit={c} history={history ?? empty} />
                  <code>{short(c.sha)}</code><span>{c.author}</span><time title={dateTime(c.time)}>{age(c.time, text)}</time>
                </span>
              </button>;
            })}
          </div>}
          {error ? <div className="gg-state" role="status">{text(error)}<button type="button" onClick={reload}>{text("retry")}</button></div>
            : !history || (!filter && history.cursor) ? <div className="gg-state" role="status"><LoaderCircle className="spin" size={14}/>{text("loading")}</div>
              : !visible.length ? <div className="gg-state" role="status">{text(filter ? "nothing" : history.repository ? "noCommits" : "noRepo")}</div> : null}
        </div>
      </div>
      {sha && <section className="gg-detail">
        <div className="gg-nav">
          <button type="button" className="gg-back" ref={back} onClick={goBack}><ChevronLeft size={13}/>{text("back")}</button>
          <button type="button" className="gg-copy" title={text("copy")} onClick={() => onCopyText(sha)}><code>{short(sha)}</code><Copy size={11}/></button>
          <button type="button" className="icon-button" title={text("newer")} disabled={active <= 0} onClick={() => setStack([rows[active - 1].commit.sha])}><ChevronUp size={14}/></button>
          <button type="button" className="icon-button" title={text("older")} disabled={active < 0 || active >= rows.length - 1} onClick={() => setStack([rows[active + 1].commit.sha])}><ChevronDown size={14}/></button>
          <button type="button" className="icon-button" title={text("close")} onClick={() => setStack([])}><X size={14}/></button>
        </div>
        <Detail key={sha} root={root} sha={sha} text={text} rows={rows} pulls={byCommit.get(sha)} jump={next => setStack([...stack, next])} />
      </section>}
    </div>
  </section>;
}
