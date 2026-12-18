import { t as tr } from "../../../electron/i18n.mjs";
import { useState } from "react";
import type { BenchmarkRecord, RoutingCandidate } from "../../routing-types";

/** Purpose: Bind exact model variants to benchmark evidence. Input: candidate/cache. Output: edit. */
export function BenchmarkCalibration({ candidate, records, disabled, onChange }: {
  candidate: RoutingCandidate; records: BenchmarkRecord[]; disabled: boolean;
  onChange: (patch: Partial<RoutingCandidate>) => void;
}) {
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(candidate.modelVersion ?? "");
  const [recordId, setRecordId] = useState(candidate.benchmarkRecordId ?? "");
  const [confirmed, setConfirmed] = useState(false);
  const [search, setSearch] = useState("");
  const compatible = records.filter(record => record.family === "model" && record.version
    && record.effort === candidate.effort && `${record.name} ${record.slug}`.toLowerCase().includes(search.toLowerCase()));
  const record = records.find(item => item.id === candidate.benchmarkRecordId)
    ?? (candidate.referenceRecords?.length === 1 ? candidate.referenceRecords[0] : undefined);
  return <div className="benchmark-calibration">
    <button type="button" className="ms-link" disabled={disabled || !records.length} onClick={() => setOpen(!open)}>
      {tr(candidate.benchmarkRecordId ? "benchmark.edit" : "benchmark.match")}
    </button>
    {record && <p>{tr("benchmark.indices", { p0: record.scores.artificial_analysis_intelligence_index ?? "—",
      p1: record.scores.artificial_analysis_coding_index ?? "—", p2: record.output_tokens_per_second ?? "—" })}<br />
      {tr("benchmark.prices", { p0: record.input_usd_per_million ?? "—", p1: record.output_usd_per_million ?? "—" })}</p>}
    {candidate.referenceGrade === "family" && <p>{tr("benchmark.family")}</p>}
    {candidate.referenceRecords && candidate.referenceRecords.length > 1 && <p>{tr("benchmark.variants")}</p>}
    {open && <div className="benchmark-calibration-fields">
      <label>{tr("benchmark.version")}<input value={version} disabled={disabled}
        onChange={event => { setVersion(event.target.value); setConfirmed(false); }} /></label>
      <input aria-label={tr("benchmark.search")} value={search} onChange={event => setSearch(event.target.value)} placeholder={tr("benchmark.search")} />
      <label>{tr("benchmark.record")}<select value={recordId} disabled={disabled} onChange={event => { setRecordId(event.target.value); setConfirmed(false); }}>
        <option value="">{tr("benchmark.unmatched")}</option>
        {compatible.map(item => <option key={item.id} value={item.id}>{item.name} · {tr("benchmark.index", { p0: item.version ?? "—" })}</option>)}
      </select></label>
      <label className="routing-show-all"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={disabled} />{tr("benchmark.confirm")}</label>
      <div><button className="settings-action" disabled={disabled || !recordId || !version.trim() || !confirmed} onClick={() => { onChange({ modelVersion: version.trim(), benchmarkRecordId: recordId }); setOpen(false); }}>{tr("benchmark.apply")}</button>
        <button className="settings-action" disabled={disabled} onClick={() => { onChange({ modelVersion: null, benchmarkRecordId: null }); setOpen(false); }}>{tr("benchmark.clear")}</button></div>
    </div>}
  </div>;
}
