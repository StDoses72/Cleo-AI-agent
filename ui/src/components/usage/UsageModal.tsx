import { getLanguage, t as tr } from "../../../electron/i18n.mjs";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowDownRight, ArrowUpRight, ChartLine, LoaderCircle, Table2, X } from "lucide-react";
import type { HarnessUsage, HarnessUsageWindow } from "../../types";
import type { UsageClient, UsageDay, UsageModel, UsageRange, UsageReport, UsageSource } from "../../usage-types";
import { resetTime, windowLabel } from "../ContextMeter";
import { Modal } from "../Modal";
import "./usage.css";

const ranges: UsageRange[] = [7, 30, 90];
/** The order sources are listed in, wherever they are listed. */
const sources: UsageSource[] = ["codex", "claude", "api", "other"];
const sourceLabel = (source: UsageSource) => source === "other" ? tr("usage.other") : { codex: "Codex", claude: "Claude", api: "API" }[source];
const modelName = (model: string | null) => model ?? tr("usage.unknown_model");

/** 1,284 in full; 41.8k and 4.82M from there on. */
const compact = (value: number) => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(2)}M`
  : value >= 10_000 ? `${(value / 1000).toFixed(1)}k` : Math.round(value).toLocaleString("en-US");
const tokens = (value: number | null) => value == null ? "—" : compact(value);
const usd = (value: number | null) => value == null ? "—" : value > 0 && value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`;
const axisTick = (value: number) => value >= 1_000_000 ? `${value / 1_000_000}M` : value >= 1000 ? `${value / 1000}k` : String(value);
const dayTotal = (day: UsageDay) => sources.reduce((sum, source) => sum + day.tokens[source], 0);
const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
const longDate = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString(getLanguage(), { month: "short", day: "numeric", weekday: "short" });

/** The change from the period before, in whole percent; null where there is nothing to compare with. */
function change(now: number | null, before: number | null) {
  if (now == null || !before) return null;
  return Math.round(((now - before) / before) * 100);
}
const signed = (percent: number) => `${percent > 0 ? "+" : percent < 0 ? "−" : ""}${Math.abs(percent)}%`;

interface UsageModalProps {
  client: UsageClient;
  open: boolean;
  /** The signed-in harnesses whose plan windows are shown above the report. */
  harnesses: { provider: string; label: string }[];
  onLoadHarnessUsage: (provider: string) => Promise<HarnessUsage>;
  /** Whether a task's conversation still exists to be opened. */
  canOpenThread: (threadId: string) => boolean;
  onOpenThread: (threadId: string) => void;
  onClose: () => void;
}

/** Purpose: What the accounts have left and what tasks consumed: each harness's plan windows as they
 * stand now, then one period against the one before it: headline figures with their change, tokens
 * per day as a line over the earlier period's, the split by model, and the largest tasks. The
 * period control scopes everything under it. */
export function UsageModal({ open, onClose, ...props }: UsageModalProps) {
  return (
    <Modal open={open} className="overlay-backdrop settings-backdrop" label={tr("contextmeter.usage")} onClose={onClose}>
      {open ? <UsageDialog {...props} onClose={onClose} /> : null}
    </Modal>
  );
}

type Quota = { provider: string; label: string; windows: HarnessUsageWindow[] }[];

function UsageDialog({ client, harnesses, onLoadHarnessUsage, canOpenThread, onOpenThread, onClose }: Omit<UsageModalProps, "open">) {
  const [range, setRange] = useState<UsageRange>(30);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [quota, setQuota] = useState<Quota | null>(null);
  const [now] = useState(() => Date.now());
  const reads = useRef(0);

  const harnessKey = harnesses.map(({ provider }) => provider).join();
  // The plan windows are read once per opening, and again if the harness list arrives late; a harness that cannot be read shows none.
  useEffect(() => {
    let current = true;
    void Promise.all(harnesses.map(({ provider, label }) => onLoadHarnessUsage(provider)
      .then((result) => result?.windows ?? [], () => [])
      .then((windows) => ({ provider, label, windows: windows.filter((window) => window.minutes != null && window.minutes > 0
        && (window.resetsAt == null || window.resetsAt * 1000 > now)) }))))
      .then((result) => { if (current) setQuota(result.filter((item) => item.windows.length)); });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [harnessKey]);

  const load = (target: UsageRange) => {
    const read = ++reads.current;
    setLoading(true); setError(null);
    client.report(target).then(
      (result) => { if (reads.current === read) { setReport(result); setLoading(false); } },
      (failure: unknown) => { if (reads.current === read) { setError(failure instanceof Error ? failure.message : String(failure)); setLoading(false); } },
    );
  };
  useEffect(() => load(range), [range, client]);

  const ready = quota !== null && (report !== null || error !== null);
  const empty = report !== null && !report.days.some((day) => dayTotal(day) > 0);
  return (
    <div className="usage-modal" data-testid="usage-modal" onMouseDown={(event) => event.stopPropagation()}>
      <button className="icon-button settings-close" aria-label={tr("usage.close")} onClick={onClose}><X size={17} /></button>
      <header className="usage-header"><h2>{tr("contextmeter.usage")}</h2></header>
      {!ready ? (
        <div className="usage-notice" role="status"><LoaderCircle className="spin" size={16} /><span>{tr("overlays.loading")}</span></div>
      ) : (
        <div className="usage-scroll">
          {quota.length ? (
            <section className="usage-quota" data-testid="usage-quota" aria-label={tr("usage.quota")}>
              <h3>{tr("usage.quota")}</h3>
              <div className="usage-quota-grid">
                {quota.map((item) => (
                  <div className="usage-card" key={item.provider}>
                    <strong>{item.label}</strong>
                    <dl className="usage-meters">
                      {item.windows.map((window, index) => (
                        <div key={`${window.minutes}:${window.scope ?? ""}:${index}`} className={window.percent >= 85 ? "high" : ""}>
                          <dt title={windowLabel(window)}>{windowLabel(window)}</dt>
                          <dd>
                            <span className="usage-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={window.percent}
                              aria-label={`${item.label} ${windowLabel(window)}`}><i style={{ width: `${Math.max(0, Math.min(100, window.percent))}%` }} /></span>
                            <b>{window.percent}%</b>
                            <small>{window.resetsAt != null ? tr("contextmeter.resets", { p0: resetTime(window.resetsAt, now) }) : ""}</small>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
          <div className="usage-filter">
            <div className="segmented-control" role="group" aria-label={tr("usage.period")}>
              {ranges.map((value) => (
                <button key={value} className={range === value ? "active" : ""} aria-pressed={range === value} type="button"
                  data-testid={`usage-range-${value}`} onClick={() => setRange(value)}>{tr("contextmeter.days", { p0: value })}</button>
              ))}
            </div>
            {loading && report ? <LoaderCircle className="spin" size={14} aria-label={tr("overlays.loading")} /> : null}
          </div>
          {error && !report ? (
            <div className="usage-notice" role="alert"><span>{error}</span>
              <button className="settings-action" type="button" onClick={() => load(range)}>{tr("app.retry")}</button></div>
          ) : report ? (
            // A period being read again keeps the last one on screen, dimmed, so nothing jumps.
            <div className="usage-report" data-stale={loading} aria-busy={loading}>
              {error ? <p className="usage-error" role="alert">{error}</p> : null}
              <Tiles report={report} />
              {empty ? <div className="usage-notice" role="status"><span>{tr("usage.empty")}</span></div> : (
                <>
                  <TrendChart days={report.days} previous={report.previousDays} />
                  <div className="usage-columns">
                    <ModelShare models={report.models} />
                    <Tasks report={report} canOpenThread={canOpenThread} onOpenThread={(threadId) => { onOpenThread(threadId); onClose(); }} />
                  </div>
                </>
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function Tiles({ report }: { report: UsageReport }) {
  const { totals, previous } = report;
  const average = (value: UsageReport["totals"]) => value.tokens != null && value.tasks ? value.tokens / value.tasks : null;
  const versus = tr("usage.vs_previous_value", { p0: report.range });
  const tiles = [
    { id: "tokens", label: tr("workflows.fact_tokens"), value: tokens(totals.tokens), delta: change(totals.tokens, previous.tokens),
      note: report.missingCalls ? tr("taskusage.calls_unreported", { p0: report.missingCalls }) : undefined },
    { id: "cost", label: tr("usage.reference_cost"), value: usd(totals.referenceUsd), delta: change(totals.referenceUsd, previous.referenceUsd) },
    { id: "tasks", label: tr("usage.tasks"), value: totals.tasks.toLocaleString("en-US"), delta: change(totals.tasks, previous.tasks) },
    { id: "average", label: tr("usage.per_task"), value: tokens(average(totals)), delta: change(average(totals), average(previous)) },
  ];
  return (
    <section className="usage-tiles" aria-label={tr("usage.totals")}>
      {tiles.map((tile) => (
        <div className="usage-tile" key={tile.id} data-testid={`usage-tile-${tile.id}`} title={tile.note}>
          <span>{tile.label}</span>
          <strong>{tile.value}</strong>
          {/* More or less is neither good nor bad here, so the change keeps the text ink; the arrow repeats its sign. */}
          <small>{tile.delta == null ? " " : (
            <>{tile.delta > 0 ? <ArrowUpRight size={12} aria-hidden="true" /> : tile.delta < 0 ? <ArrowDownRight size={12} aria-hidden="true" /> : null}
              <b>{signed(tile.delta)}</b> {versus}</>
          )}</small>
        </div>
      ))}
    </section>
  );
}

/** The largest tick step that keeps about four gridlines: 1, 2, 2.5 or 5 times a power of ten. */
function tickStep(max: number) {
  const raw = Math.max(max, 1) / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10) * power;
}

const PLOT_HEIGHT = 200;
const AXIS = { left: 46, right: 16, top: 12, bottom: 24 };

/** Purpose: Tokens per day as one line, over a quieter line for the same day of the period before, so the
 * change the tiles state can be seen day by day. Pointing at a day, or stepping through the days with
 * the arrow keys, reads out both periods and the day's sources; the table gives the same figures as text. */
function TrendChart({ days, previous }: { days: UsageDay[]; previous: UsageDay[] }) {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [focus, setFocus] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, [table]);
  useEffect(() => setFocus(null), [days]);

  const current = days.map(dayTotal);
  // Other harnesses get a column and a line only where one was used.
  const listed = sources.filter((source) => source !== "other" || days.some((day) => day.tokens.other > 0));
  // The earlier period is laid day for day under this one; a shorter history simply ends early.
  const before = previous.slice(-days.length).map(dayTotal);
  const offset = days.length - before.length;
  const peak = Math.max(1, ...current, ...before);
  const step = tickStep(peak);
  const top = Math.ceil(peak / step) * step;
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, index) => index * step);
  const plotWidth = Math.max(0, width - AXIS.left - AXIS.right);
  const last = days.length - 1;
  const x = (index: number) => AXIS.left + (last > 0 ? (plotWidth * index) / last : plotWidth / 2);
  const y = (value: number) => AXIS.top + PLOT_HEIGHT - (value / top) * PLOT_HEIGHT;
  const path = (values: number[], from = 0) => values.map((value, index) => `${index ? "L" : "M"}${x(index + from).toFixed(1)},${y(value).toFixed(1)}`).join("");
  // Labels along the days: every day for a week, then every fifth or fifteenth, counted back from today.
  const every = days.length <= 10 ? 1 : days.length <= 31 ? 5 : 15;
  const labelled = (index: number) => (last - index) % every === 0;
  const focused = focus != null ? days[focus] : null;
  const focusedBefore = focus != null && focus >= offset ? previous[previous.length - before.length + focus - offset] : null;
  const point = (event: PointerEvent<SVGRectElement>) => {
    const box = event.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const ratio = plotWidth > 0 ? (event.clientX - box.left - AXIS.left) / plotWidth : 0;
    setFocus(Math.max(0, Math.min(last, Math.round(ratio * last))));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setFocus((value) => Math.max(0, Math.min(last, (value ?? days.length) + (event.key === "ArrowLeft" ? -1 : 1))));
  };

  return (
    <figure className="usage-chart" data-testid="usage-chart">
      <figcaption>
        <strong>{tr("usage.daily_tokens")}</strong>
        <ul className="usage-legend">
          <li><i className="usage-key current" aria-hidden="true" />{tr("usage.this_period")}</li>
          {before.length ? <li><i className="usage-key before" aria-hidden="true" />{tr("usage.previous_period")}</li> : null}
        </ul>
        <button className={`icon-button ${table ? "active" : ""}`} type="button" aria-pressed={table} data-testid="usage-table-toggle"
          aria-label={table ? tr("usage.show_chart") : tr("usage.show_table")} title={table ? tr("usage.show_chart") : tr("usage.show_table")}
          onClick={() => setTable((value) => !value)}>{table ? <ChartLine size={15} /> : <Table2 size={15} />}</button>
      </figcaption>
      {table ? (
        <div className="usage-table-scroll">
          <table className="usage-table" data-testid="usage-day-table">
            <thead><tr><th scope="col">{tr("usage.date")}</th>{listed.map((source) => <th scope="col" key={source}>{sourceLabel(source)}</th>)}
              <th scope="col">{tr("usage.total")}</th><th scope="col">{tr("usage.previous_period")}</th></tr></thead>
            <tbody>
              {days.map((day, index) => ({ day, index })).reverse().map(({ day, index }) => (
                <tr key={day.date}><th scope="row">{longDate(day.date)}</th>
                  {listed.map((source) => <td key={source}>{day.tokens[source].toLocaleString("en-US")}</td>)}
                  <td>{current[index].toLocaleString("en-US")}</td>
                  <td>{index >= offset ? before[index - offset].toLocaleString("en-US") : "—"}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="usage-plot" ref={frame} tabIndex={0} role="group" aria-label={tr("usage.daily_tokens")} data-points={days.length}
          onKeyDown={onKeyDown} onBlur={() => setFocus(null)} onPointerLeave={() => setFocus(null)}>
          {width > 0 ? (
            <svg width={width} height={AXIS.top + PLOT_HEIGHT + AXIS.bottom} aria-hidden="true">
              {ticks.map((tick) => (
                <g key={tick}>
                  <line className={tick ? "usage-grid" : "usage-baseline"} x1={AXIS.left} x2={width - AXIS.right} y1={y(tick) + 0.5} y2={y(tick) + 0.5} />
                  <text className="usage-tick" x={AXIS.left - 8} y={y(tick) + 4} textAnchor="end">{axisTick(tick)}</text>
                </g>
              ))}
              {days.map((day, index) => labelled(index)
                ? <text key={day.date} className="usage-tick" x={x(index)} y={AXIS.top + PLOT_HEIGHT + 17} textAnchor="middle">{shortDate(day.date)}</text> : null)}
              {focus != null ? <line className="usage-crosshair" x1={x(focus)} x2={x(focus)} y1={AXIS.top} y2={AXIS.top + PLOT_HEIGHT} /> : null}
              {before.length > 1 ? <path className="usage-line before" d={path(before, offset)} /> : null}
              {last > 0 ? <path className="usage-area" d={`${path(current)}L${x(last).toFixed(1)},${y(0)}L${x(0).toFixed(1)},${y(0)}Z`} /> : null}
              {last > 0 ? <path className="usage-line current" d={path(current)} /> : null}
              {focus != null && focus >= offset ? <circle className="usage-dot before" cx={x(focus)} cy={y(before[focus - offset])} r={3.5} /> : null}
              {/* The line ends on a dot; while a day is pointed at, the dot marks that day instead. */}
              <circle className="usage-dot current" cx={x(focus ?? last)} cy={y(current[focus ?? last])} r={4} />
              <rect className="usage-hit" x={0} y={AXIS.top} width={width} height={PLOT_HEIGHT + AXIS.bottom} onPointerMove={point} onPointerDown={point} />
            </svg>
          ) : null}
          {focused && focus != null ? (
            <div className={`usage-tooltip surface-popover ${x(focus) > width / 2 ? "left" : ""}`} style={{ left: x(focus) }} role="status" data-testid="usage-tooltip">
              <span>{longDate(focused.date)}</span>
              <div><i className="usage-key current" aria-hidden="true" /><b>{dayTotal(focused).toLocaleString("en-US")}</b><span>{tr("usage.this_period")}</span></div>
              {focusedBefore ? <div><i className="usage-key before" aria-hidden="true" /><b>{dayTotal(focusedBefore).toLocaleString("en-US")}</b><span>{shortDate(focusedBefore.date)}</span></div> : null}
              <div className="usage-tooltip-sources">
                {listed.map((source) => <div key={source}><i aria-hidden="true" /><b>{focused.tokens[source].toLocaleString("en-US")}</b><span>{sourceLabel(source)}</span></div>)}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </figure>
  );
}

/** Slices that get a colour of their own; anything past them is folded into one grey slice. */
const SLICES = 5;
const RING = { size: 168, outer: 82, inner: 56 };

interface Share { key: string; name: string; note: string; tokens: number; referenceUsd: number | null; slot: number }

/** The models as parts of the whole, in an order that does not depend on their size (by source,
 * then by name), so a model keeps its place and its colour when the period changes. */
function shares(models: UsageModel[]): Share[] {
  const ordered = models.filter((model) => model.tokens > 0)
    .sort((a, b) => sources.indexOf(a.source) - sources.indexOf(b.source) || (a.model ?? "").localeCompare(b.model ?? ""));
  const largest = new Set([...ordered].sort((a, b) => b.tokens - a.tokens).slice(0, SLICES));
  const parts: Share[] = ordered.filter((model) => largest.has(model)).map((model, index) => ({
    key: `${model.source}:${model.model ?? ""}`, name: modelName(model.model), note: sourceLabel(model.source),
    tokens: model.tokens, referenceUsd: model.referenceUsd, slot: index + 1,
  }));
  const rest = ordered.filter((model) => !largest.has(model));
  if (rest.length) {
    parts.push({ key: "other", name: tr("usage.other"), note: tr("usage.models_value", { p0: rest.length }),
      tokens: rest.reduce((sum, model) => sum + model.tokens, 0),
      referenceUsd: rest.some((model) => model.referenceUsd == null) ? null : rest.reduce((sum, model) => sum + (model.referenceUsd ?? 0), 0), slot: 0 });
  }
  return parts;
}

/** A ring segment between two angles, measured clockwise from twelve o'clock. */
function ringPath(from: number, to: number) {
  const centre = RING.size / 2;
  const at = (radius: number, angle: number) => `${(centre + radius * Math.sin(angle)).toFixed(2)},${(centre - radius * Math.cos(angle)).toFixed(2)}`;
  // A part that is the whole stops just short of a full turn, or its arc would have no direction.
  const end = Math.min(to, from + Math.PI * 2 - 0.0001);
  const large = end - from > Math.PI ? 1 : 0;
  return `M${at(RING.outer, from)}A${RING.outer},${RING.outer} 0 ${large} 1 ${at(RING.outer, end)}L${at(RING.inner, end)}A${RING.inner},${RING.inner} 0 ${large} 0 ${at(RING.inner, from)}Z`;
}

/** Purpose: How the period's tokens split across models: a ring of at most six parts beside a list that
 * names each part and gives its share, tokens and reference cost, so no figure depends on hovering.
 * Pointing at a part or its row puts that part's share in the middle of the ring. */
function ModelShare({ models }: { models: UsageModel[] }) {
  const parts = useMemo(() => shares(models), [models]);
  const [active, setActive] = useState<string | null>(null);
  const total = parts.reduce((sum, part) => sum + part.tokens, 0);
  const percent = (part: Share) => total ? `${((part.tokens / total) * 100).toFixed(part.tokens / total < 0.1 ? 1 : 0)}%` : "—";
  const chosen = parts.find((part) => part.key === active) ?? null;
  let turned = 0;
  return (
    <section className="usage-panel" data-testid="usage-models">
      <h3>{tr("usage.by_model")}</h3>
      <div className="usage-share">
        <div className="usage-ring" style={{ width: RING.size, height: RING.size }}>
          <svg width={RING.size} height={RING.size} viewBox={`0 0 ${RING.size} ${RING.size}`} aria-hidden="true" onPointerLeave={() => setActive(null)}>
            {parts.map((part) => {
              const from = turned;
              turned += total ? (part.tokens / total) * Math.PI * 2 : 0;
              return <path key={part.key} className={`usage-slice slot-${part.slot}`} data-dim={active !== null && active !== part.key}
                d={ringPath(from, turned)} onPointerEnter={() => setActive(part.key)} />;
            })}
          </svg>
          <div className="usage-ring-label" data-testid="usage-ring-label">
            <strong>{chosen ? percent(chosen) : compact(total)}</strong>
            <span>{chosen ? chosen.name : tr("workflows.fact_tokens")}</span>
          </div>
        </div>
        <ul className="usage-share-list">
          {parts.map((part) => (
            <li key={part.key} tabIndex={0} data-testid="usage-share-row" data-active={active === part.key}
              onPointerEnter={() => setActive(part.key)} onPointerLeave={() => setActive(null)} onFocus={() => setActive(part.key)} onBlur={() => setActive(null)}>
              <i className={`usage-swatch slot-${part.slot}`} aria-hidden="true" />
              <span className="usage-model-name"><b>{part.name}</b><small>{part.note}</small></span>
              <span>{percent(part)}</span>
              <span>{compact(part.tokens)}</span>
              <span>{usd(part.referenceUsd)}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** The tasks that used the most; one whose conversation still exists opens it. */
function Tasks({ report, canOpenThread, onOpenThread }: { report: UsageReport; canOpenThread: (threadId: string) => boolean; onOpenThread: (threadId: string) => void }) {
  return (
    <section className="usage-panel" data-testid="usage-tasks">
      <h3>{tr("usage.top_tasks")}</h3>
      {report.tasks.length ? (
        <ul className="usage-tasks">
          {report.tasks.map((task, index) => {
            const openable = task.threadId != null && canOpenThread(task.threadId);
            const body = (
              <>
                <span className="usage-task-name"><b>{task.title}</b>
                  <small>{[task.project, sourceLabel(task.source), modelName(task.model)].filter(Boolean).join(" · ")}</small></span>
                <span>{tokens(task.tokens)}</span>
                <span>{usd(task.referenceUsd)}</span>
              </>
            );
            return (
              <li key={`${task.title}:${index}`}>
                {openable ? <button type="button" data-testid="usage-task" onClick={() => onOpenThread(task.threadId!)}>{body}</button> : <div>{body}</div>}
              </li>
            );
          })}
        </ul>
      ) : <p className="usage-quiet">{tr("usage.empty")}</p>}
    </section>
  );
}
