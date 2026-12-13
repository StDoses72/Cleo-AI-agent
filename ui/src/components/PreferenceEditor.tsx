import { LoaderCircle, Pencil, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { t as tr } from "../../electron/i18n.mjs";
import { cleoClient } from "../services/cleoClient";
import type { PreferenceEdit } from "../types";
import "./preference-editor.css";

export function PreferenceEditor({ space, project, original, onChanged }:
  Omit<PreferenceEdit, "replacement"> & { onChanged: () => void }) {
  const [action, setAction] = useState<"edit" | "remove" | null>(null);
  const [draft, setDraft] = useState(original);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const invalid = !draft.trim() || draft.trim() === original || /[\r\n]/.test(draft);
  const close = () => { setAction(null); setDraft(original); setError(""); };
  const save = async () => {
    if (saving.current || !action || (action === "edit" && invalid)) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      await cleoClient.editPreference({ space, project, original, replacement: action === "remove" ? null : draft.trim() });
      close();
      onChanged();
    } catch (error) {
      setError(error instanceof Error ? error.message : tr("preferences.invalid_change"));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  if (!action) return (
    <div className="preference-editor">
      <button type="button" onClick={() => setAction("edit")}><Pencil size={13} />{tr("preferences.edit")}</button>
      <button type="button" onClick={() => setAction("remove")}><Trash2 size={13} />{tr("preferences.remove")}</button>
    </div>
  );
  return (
    <div className="preference-editor" aria-busy={busy} onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !busy) close();
    }}>
      {action === "edit" ? (
        <textarea autoFocus rows={2} maxLength={2000} aria-label={tr("preferences.edit")} value={draft} disabled={busy}
          onChange={event => { setDraft(event.target.value); setError(""); }} />
      ) : <p>{tr("preferences.confirm", { p0: project })}</p>}
      {error ? <span role="alert">{error}</span> : /[\r\n]/.test(draft) && <small>{tr("preferences.one_line")}</small>}
      <button type="button" disabled={busy} autoFocus={action === "remove"} onClick={close}>{tr("preferences.cancel")}</button>
      <button type="button" className={action} disabled={busy || (action === "edit" && invalid)} onClick={() => void save()}>
        {busy && <LoaderCircle className="spin" size={13} />}
        {action === "edit" ? tr("preferences.save") : tr("preferences.confirm_remove")}
      </button>
    </div>
  );
}
