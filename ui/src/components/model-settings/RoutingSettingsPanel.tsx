import { useEffect, useState } from "react";
import { RefreshCw, Save } from "lucide-react";
import { t as tr } from "../../../electron/i18n.mjs";
import { cleoClient } from "../../services/cleoClient";
import type { RoutingCandidate, RoutingSettings } from "../../routing-types";
import "./routing-settings.css";
import { BenchmarkConnectionPanel } from "./BenchmarkConnectionPanel";
import { BenchmarkCalibration } from "./BenchmarkCalibration";
import { SearchablePicker } from "./SearchablePicker";
import { modelGroups, selectModels } from "./routing-options";

const label = (item: RoutingCandidate) => `${item.provider} / ${item.model}${item.effort ? ` · ${item.effort}` : ""}`;
const supportLabel = (item: RoutingCandidate) => item.statusReason === "model_unsupported" ? tr("routing.unsupported")
  : item.statusReason === "effort_unsupported" ? tr("routing.unsupported_effort")
  : item.available === true ? tr("routing.available")
  : item.available === null ? tr("routing.unknown") : tr("routing.unavailable");

export function RoutingSettingsPanel({ active, client = cleoClient, onSaved }: {
  active: boolean;
  onSaved?: (mode: "manual" | "auto") => void;
  client?: Pick<typeof cleoClient, "getRoutingSettings" | "saveRoutingSettings" | "refreshRoutingBenchmarks" | "saveBenchmarkConnection">;
}) {
  const [value, setValue] = useState<RoutingSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const run = async (operation: () => Promise<RoutingSettings>, saved = false) => {
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await operation();
      setValue(result); setDirty(false);
      if (saved) {
        setMessage(tr("overlays.saved"));
        onSaved?.(result.defaultMode ?? "auto");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : tr("routing.read_error"));
    } finally { setBusy(false); }
  };
  useEffect(() => { if (active) void run(() => client.getRoutingSettings()); }, [active, client]);
  const edit = (patch: Partial<RoutingSettings>) => {
    setValue(current => current && ({ ...current, ...patch })); setDirty(true); setMessage("");
  };
  const changeCandidate = (id: string, patch: Partial<RoutingCandidate>) => {
    if (value) edit({ candidates: value.candidates.map(item => item.id === id ? { ...item, ...patch } : item) });
  };
  const save = () => value && run(() => client.saveRoutingSettings({
    revision: value.revision, preference: value.preference, defaultMode: value.defaultMode ?? "auto",
    taskTrackingEnabled: value.taskTrackingEnabled,
    candidates: value.candidates.map(({ id, enabled, tier, modelVersion, benchmarkRecordId }) => ({ id, enabled, tier, modelVersion, benchmarkRecordId })),
  }), true);

  if (!value) return <div className="routing-panel" aria-busy={busy}>
    {error ? <><p className="settings-error" role="alert">{error}</p><button className="settings-action" onClick={() => void run(() => client.getRoutingSettings())}>{tr("routing.refresh")}</button></>
      : <p className="routing-note" role="status">{tr("overlays.loading")}</p>}
  </div>;
  const enabled = value.candidates.filter(item => item.enabled && item.available === true);
  const groups = modelGroups(value.candidates);
  const benchmark = value.benchmark;
  return <div className="routing-panel routing-compact" aria-busy={busy}>
    <div className="settings-row">
      <div><strong>{tr("routing.auto")}</strong><p>{tr("routing.auto_hint")}</p></div>
      <label className="switch"><input type="checkbox" aria-label={tr("routing.auto")} checked={value.defaultMode !== "manual"}
        disabled={busy} onChange={event => edit({ defaultMode: event.target.checked ? "auto" : "manual" })} /><span /></label>
    </div>
    <section className="routing-section">
      <div className="routing-section-heading">
        <h3>{tr("routing.reference")}</h3>
        <button className="settings-action" disabled={busy || dirty} onClick={() => void run(() => client.getRoutingSettings(true))}>
          <RefreshCw size={13} />{tr("routing.refresh_models")}
        </button>
      </div>
      <p>{tr("routing.reference_hint")}</p>
      <div className="settings-row routing-field"><strong>{tr("routing.models")}</strong>
        <SearchablePicker label={tr("routing.models")} multiple disabled={busy} selected={groups.filter(group => group.enabled).map(group => group.id)}
          options={groups.map(group => ({ value: group.id, label: group.model, group: `${group.connection} · ${group.backend}`, disabled: !group.available,
            detail: group.available ? undefined : supportLabel(group.variants[0]) }))}
          onChange={selected => edit({ candidates: selectModels(value.candidates, selected) })} />
      </div>
      <div className="settings-row routing-field"><label htmlFor="routing-preference">{tr("routing.preference")}</label>
        <select id="routing-preference" value={value.preference} disabled={busy}
          onChange={event => edit({ preference: event.target.value as RoutingSettings["preference"] })}>
          {(["quality", "cost", "latency"] as const).map(key => <option key={key} value={key}>{tr(`routing.${key}`)}</option>)}
        </select>
      </div>
    </section>
    <section className="routing-section" aria-label="Artificial Analysis">
      <div className="routing-section-heading"><h3>Artificial Analysis</h3>
        <button className="settings-action" disabled={busy || dirty || !benchmark.keyConfigured} onClick={() => void run(() => client.refreshRoutingBenchmarks())}>
          <RefreshCw size={13} />{tr("routing.refresh_data")}
        </button>
      </div>
      <BenchmarkConnectionPanel value={value} disabled={busy || dirty} onSave={update => run(() => client.saveBenchmarkConnection(update))} />
      <details className="disclosure"><summary>{tr("routing.calibrate")}</summary>
        <label className="routing-show-all"><input type="checkbox" checked={showAll} onChange={event => setShowAll(event.target.checked)} />{tr("routing.all")}</label>
        {(showAll ? value.candidates : enabled).map(item => <div className="routing-candidate" key={item.id}>
          <input type="checkbox" aria-label={tr("routing.enable", { p0: label(item) })} checked={item.enabled} disabled={busy || (item.available !== true && !item.enabled)} onChange={event => changeCandidate(item.id, { enabled: event.target.checked })} />
          <div><strong>{label(item)}</strong><small>{supportLabel(item)} · {tr(`routing.cost_${item.costType}`)}</small></div>
          <select aria-label={tr("routing.tier", { p0: label(item) })} value={item.tier} disabled={busy} onChange={event => changeCandidate(item.id, { tier: event.target.value as RoutingCandidate["tier"] })}>
            {(["economy", "balanced", "strong"] as const).map(key => <option key={key} value={key}>{tr(`routing.${key}`)}</option>)}
          </select>
          <BenchmarkCalibration key={`${item.id}:${item.benchmarkRecordId}`} candidate={item} records={benchmark.records ?? []} disabled={busy} onChange={patch => changeCandidate(item.id, patch)} />
        </div>)}
      </details>
      <p className="benchmark-source"><a href="https://artificialanalysis.ai/data-api/docs" target="_blank" rel="noreferrer">{tr("benchmark.source")}</a></p>
    </section>
    <section className="routing-section">
      <div className="settings-row">
        <div><strong>{tr("routing.track")}</strong></div>
        <label className="switch"><input type="checkbox" aria-label={tr("routing.track")} checked={value.taskTrackingEnabled ?? false}
          disabled={busy} onChange={event => edit({ taskTrackingEnabled: event.target.checked })} /><span /></label>
      </div>
      {!!value.recentTasks.length && <details className="disclosure">
        <summary>{tr("routing.history")}</summary>
        {value.recentTasks.map(task => <div className="routing-task" key={task.id}>
          <strong>{task.candidate || tr("routing.unknown")}</strong>
          <span>{task.status === "completed" ? tr("swarms.completed") : task.status} · {tr(task.acceptance === "unknown" ? "routing.unverified" : task.acceptance === "passed" ? "routing.passed" : "routing.failed")}</span>
          {!!task.reasons?.length && <p>{task.reasons.join(" · ")}</p>}
        </div>)}
      </details>}
    </section>
    <div className="routing-footer">
      <div aria-live="polite">{error ? <span className="settings-error" role="alert">{error}</span> : message || (dirty ? tr("modelsettingspanel.unsaved_changes") : null)}</div>
      <button className="settings-primary" disabled={busy || !dirty} onClick={() => void save()}><Save size={14} />{tr(busy ? "overlays.saving" : "modelsettingspanel.save_settings")}</button>
    </div>
  </div>;
}
