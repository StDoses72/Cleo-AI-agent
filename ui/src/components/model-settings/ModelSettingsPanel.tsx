import { t as tr } from "../../../electron/i18n.mjs";
import { useEffect, useState } from "react";
import { Check, MoreHorizontal } from "lucide-react";
import type { ApplyModelSettings, ModelProfileSummary, ModelSettings, RuntimeCatalog } from "../../types";
import { billingLabel, isAccount, profileLabel, profileModels, providerInfo } from "./catalog";
import { ConnectionDetails, type ConnectionStatus } from "./ConnectionDetails";
import { ConnectionWizard } from "./ConnectionWizard";
import { clientGuide } from "../../task-clients";
import "./model-settings.css";

export type ModelsPage = "current" | "add";

export function ModelSettingsPanel({ catalog, page, settings, busy, onApply, onNavigate, loadError, onRetry, active = true }: {
  catalog?: RuntimeCatalog | null;
  page: ModelsPage; settings: ModelSettings | null; busy: boolean; onApply: ApplyModelSettings;
  loadError?: string | null;
  onRetry?: () => void;
  active?: boolean;
  onNavigate: (page: ModelsPage) => void;
}) {
  const [details, setDetails] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Record<string, ConnectionStatus>>({});
  const [reconnect, setReconnect] = useState<ModelProfileSummary | null>(null);
  const [wizardOpen, setWizardOpen] = useState(page === "add");
  const [notice, setNotice] = useState("");
  useEffect(() => { if (page === "add") setWizardOpen(true); }, [page]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(""), 3000); return () => clearTimeout(timer); }, [notice]);
  if (!settings) return <div className="model-settings ms-loading" role={loadError ? "alert" : "status"}>
    {loadError || tr("modelsettingspanel.loading_model_configuration")}{loadError && <button className="ms-link" onClick={onRetry} disabled={busy}>{tr("app.retry")}</button>}
  </div>;
  const detail = settings.profiles.find(p => p.name === details);
  return <div className="model-settings" data-testid="model-settings">
    {loadError && <p className="ms-error" role="alert">{loadError}
      <button className="ms-link" onClick={onRetry} disabled={busy}>{tr("app.retry")}</button></p>}
    {page === "current" && <>
      <div className="ms-section-heading"><h3>{tr("modelsettingspanel.added_connections")}<span>{settings.profiles.length}</span></h3></div>
      <div className="ms-connections">{settings.profiles.map(profile => {
        const status = statuses[profile.name];
        return <div className="ms-connection-row" key={profile.name}>
          <span className="ms-mark">{providerInfo(profile).mark}</span><div className="ms-connection-body"><strong>{profileLabel(profile)}</strong><div className="ms-meta">{billingLabel(profile)}<span>· {profileModels(profile).length} {tr("modelsettingspanel.models")}</span></div></div>
          <span className={`ms-connection-status ${status?.state || ""}`}>{status?.state === "connected" ? (isAccount(profile) ? tr("connectiondetails.client_checks_passed") : tr("connectiondetails.verified")) : status?.state === "error" ? tr("connectiondetails.needs_checking") : status?.state === "checking" ? tr("connectiondetails.verifying") : tr("connectiondetails.configured")}</span>
          <button className="ms-icon" aria-label={tr("modelsettingspanel.manage_value", { p0: profileLabel(profile) })} title={tr("modelsettingspanel.manage_connections")} onClick={() => setDetails(profile.name)}><MoreHorizontal /></button>
        </div>;
      })}</div>
      {catalog && <details className="ms-task-clients" data-testid="task-clients">
        <summary>{tr("taskClients.title")} · {catalog.productivityProviders.length}</summary>
        <p className="ms-meta">{tr("taskClients.intro")}</p>
        {catalog.productivityProviders.map(provider => {
          const {label, help} = clientGuide(provider);
          return <div key={provider.id} className="ms-connection-row">
            <div className="ms-connection-body"><strong>{label}</strong>
              <div className="ms-meta">{help}</div></div>
            <span className="ms-meta">{provider.type === "acp" ? "ACP" : "SDK"}</span>
          </div>;
        })}
      </details>}
    </>}
    {wizardOpen && <div hidden={page !== "add"}><ConnectionWizard key={reconnect?.name || "new"} active={active && page === "add"} existing={reconnect} settings={settings} busy={busy} onApply={onApply} onDone={() => { setNotice(reconnect ? tr("modelsettingspanel.connection_updated") : tr("modelsettingspanel.connection_added")); setReconnect(null); setWizardOpen(false); onNavigate("current"); }} /></div>}
    {notice && <div className="ms-notice" role="status"><Check />{notice}</div>}
    {active && detail && <ConnectionDetails key={detail.name} profile={detail} settings={settings} busy={busy} status={statuses[detail.name]} onStatus={status => setStatuses(current => ({ ...current, [detail.name]: status }))} onApply={onApply} onClose={() => setDetails(null)} onReconnect={() => { setReconnect(detail); setDetails(null); onNavigate("add"); }} />}
  </div>;
}
