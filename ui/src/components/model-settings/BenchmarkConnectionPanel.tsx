import { getLanguage, t as tr } from "../../../electron/i18n.mjs";
import { useEffect, useState } from "react";
import type { BenchmarkConnectionUpdate, RoutingSettings } from "../../routing-types";
import { modelGroups } from "./routing-options";

/** Compact data health and coverage; credentials stay in an explicit expanded form. */
export function BenchmarkConnectionPanel({ value, disabled, onSave }: {
  value: RoutingSettings; disabled: boolean; onSave: (update: BenchmarkConnectionUpdate) => Promise<void>;
}) {
  const [key, setKey] = useState("");
  const [access, setAccess] = useState<"free" | "pro">("free");
  const [hours, setHours] = useState(24);
  const benchmark = value.benchmark;
  const groups = modelGroups(value.candidates).filter(group => group.enabled);
  const matched = groups.filter(group => group.variants.some(item => item.referenceGrade === "exact")).length;
  const family = groups.filter(group => !group.variants.some(item => item.referenceGrade === "exact")
    && group.variants.some(item => item.referenceGrade === "family")).length;
  useEffect(() => {
    setAccess(benchmark.access ?? "free");
    setHours((benchmark.cacheTtlSeconds ?? 86400) / 3600);
  }, [value.revision, benchmark.access, benchmark.cacheTtlSeconds]);
  const save = async (clearKey = false) => {
    try { await onSave({ revision: value.revision, access, cacheTtlSeconds: Math.round(hours * 3600),
      ...(clearKey ? { clearKey: true } : key.trim() ? { apiKey: key.trim() } : {}) }); }
    finally { setKey(""); }
  };
  return <div className="benchmark-connection">
    <div className="benchmark-health"><span className="routing-dot" data-ready={benchmark.keyConfigured} />
      <strong>{tr(benchmark.keyConfigured ? "benchmark.connected" : "benchmark.not_connected")}</strong>
      <span>{benchmark.recordCount ? [tr(benchmark.stale ? "benchmark.expired" : "benchmark.cached"),
        tr("benchmark.count", { p0: benchmark.recordCount })].join(" · ") : tr("benchmark.empty")}</span>
      {benchmark.retrievedAt && <time dateTime={benchmark.retrievedAt}>{new Date(benchmark.retrievedAt).toLocaleString(getLanguage())}</time>}
    </div>
    <p className="benchmark-coverage">{tr("benchmark.coverage", {
      p0: groups.length, p1: matched, p2: family, p3: groups.length - matched - family,
    })}</p>
    {benchmark.error && !benchmark.error.startsWith("benchmark_cache_") && <p className="settings-error" role="status">
      {tr(benchmark.error === "aa_http_401" ? "benchmark.key_error" : benchmark.error === "aa_http_403" ? "benchmark.forbidden"
        : benchmark.error === "aa_http_429" ? "benchmark.quota" : "benchmark.error")}
    </p>}
    <details className="routing-details"><summary>{tr("benchmark.reference")}</summary>
      <div className="benchmark-models">{groups.map(group => {
        const exact = group.variants.find(item => item.referenceGrade === "exact");
        const variant = exact ?? group.variants.find(item => item.referenceGrade === "family");
        const record = variant?.referenceRecords?.length === 1 ? variant.referenceRecords[0] : undefined;
        return <div key={group.id} className="benchmark-model"><strong>{group.model}</strong><small>{group.connection}</small>
          <span>{tr(exact ? "benchmark.exact" : variant ? "benchmark.family" : "benchmark.unmatched")}</span>
          {record && <small>{tr("benchmark.scores", { p0: record.scores.artificial_analysis_intelligence_index ?? "—",
            p1: record.input_usd_per_million ?? "—", p2: record.output_usd_per_million ?? "—", p3: record.output_tokens_per_second ?? "—" })}</small>}
        </div>;
      })}</div>
    </details>
    <details className="routing-details"><summary>{tr("benchmark.connection")}</summary>
      <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>API Key<input type="password" autoComplete="off" aria-label="Artificial Analysis API Key" value={key} onChange={event => setKey(event.target.value)} placeholder={tr(benchmark.keyConfigured ? "benchmark.replace" : "benchmark.enter")} disabled={disabled} /></label>
        <div className="benchmark-connection-row"><label>{tr("benchmark.access")}<select value={access} disabled={disabled} onChange={event => setAccess(event.target.value as "free" | "pro")}><option value="free">Free</option><option value="pro">Pro / Commercial</option></select></label>
          <label>{tr("benchmark.cache")}<input type="number" min={1 / 60} max={720} step="any" required value={hours} disabled={disabled} onChange={event => setHours(Number(event.target.value))} /></label></div>
        <div className="benchmark-connection-row"><button type="submit" className="settings-action" disabled={disabled}>{tr("connectionwizard.save_connection")}</button>
          {benchmark.keyConfigured && <button type="button" className="settings-action" disabled={disabled} onClick={() => void save(true)}>{tr("benchmark.remove")}</button>}</div>
      </form>
    </details>
    <p className="benchmark-source"><a href="https://artificialanalysis.ai/data-api/docs" target="_blank" rel="noreferrer">{tr("benchmark.source")}</a></p>
  </div>;
}
