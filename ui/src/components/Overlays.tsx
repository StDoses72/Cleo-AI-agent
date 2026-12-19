import { getLanguage } from "../../electron/i18n.mjs";
import { t as tr } from "../../electron/i18n.mjs";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { UpdateVersionPicker, VersionRecovery } from "./UpdateVersionPicker";
import { RoutingSettingsPanel } from "./model-settings/RoutingSettingsPanel";
import { ComputerSettingsPage } from "./ComputerSettings";
import { handleDialogKeyDown, Modal } from "./Modal";
import { PermissionSelector } from "./PermissionSelector";
import { accessLabel, approvalLabel, projectLabel, projectPathLabel } from "../runtime-labels";
import {
  Archive,
  ArrowDownToLine,
  ArrowRight,
  Bell,
  Boxes,
  Brain,
  ChartNoAxesColumn,
  Check,
  CircleAlert,
  CircleDot,
  Code2,
  Command,
  Database,
  FileText,
  FolderOpen,
  GitPullRequest,
  MessageCircle,
  Moon,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  RotateCcw,
  RefreshCw,
  Save,
  Settings2,
  Keyboard,
  Network,
  Sparkles,
  Sun,
  Trash2,
  Wrench,
  Workflow,
  X,
  MonitorSmartphone,
} from "lucide-react";
import type {
  ArchivedItem,
  ArchivedItems,
  AgentInstructions,
  ApplyModelSettings,
  ModelSettings,
  Thread,
  Project,
  RuntimeProfile,
  RuntimeUpdate,
  UpdateState,
  StorageEntry,
  StorageEntryKind,
  StorageInventory,
  StorageReclaimResult,
  ConfigStatus,
  WorkspaceSpace,
} from "../types";
import { ModelSettingsPanel, type ModelsPage } from "./model-settings/ModelSettingsPanel";
import { HarnessImportPage } from "./HarnessImportPage";

export interface CommandAction {
  id: string;
  label: string;
  hint: string;
  icon: typeof Command;
  shortcut?: string;
  /** Secondary text shown after the label, e.g. a thread's project and harness. */
  detail?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  actions: CommandAction[];
  /** Conversations, newest first; searched by title, summary and detail. */
  threads?: CommandAction[];
  onClose: () => void;
}

/** Recent conversations listed before the user types anything. */
const RECENT_THREADS = 5;
const THREAD_MATCHES = 20;

/** Purpose: One place to jump anywhere: run a command or open any conversation by name.
 * Input: commands and conversations. Output: a keyboard-first list; with no query it shows the
 * commands and a few recent conversations, with a query the matching commands, then conversations.
 */
export function CommandPalette({ open, actions, threads = [], onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIndex(0);
    }
  }, [open]);
  const sections = useMemo(() => {
    const value = query.trim().toLocaleLowerCase();
    const matches = (action: CommandAction) => [action.label, action.hint, action.detail ?? ""]
      .some(text => text.toLocaleLowerCase().includes(value));
    if (!value) return [
      { id: "commands", label: tr("overlays.suggestions"), items: actions },
      { id: "threads", label: tr("overlays.recent_conversations"), items: threads.slice(0, RECENT_THREADS) },
    ].filter(section => section.items.length);
    return [
      { id: "commands", label: tr("overlays.commands"), items: actions.filter(matches) },
      { id: "threads", label: tr("overlays.conversations"), items: threads.filter(matches).slice(0, THREAD_MATCHES) },
    ].filter(section => section.items.length);
  }, [actions, threads, query]);
  const filtered = useMemo(() => sections.flatMap(section => section.items), [sections]);

  if (!open) return null;
  return (
    <Modal open={open} className="overlay-backdrop" label={tr("conversation.command_palette")} onClose={onClose}>
      <div className="command-palette" onMouseDown={(event) => event.stopPropagation()}>
        <label className="command-search">
          <Search size={18} />
          <input
            autoFocus
            value={query}
            aria-label={tr("overlays.search_commands")}
            role="combobox"
            aria-expanded="true"
            aria-controls="command-results"
            aria-activedescendant={filtered[selectedIndex] ? `command-${filtered[selectedIndex].id}` : undefined}
            onChange={(event) => { setQuery(event.target.value); setSelectedIndex(0); }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (!filtered.length) return;
                const next = (selectedIndex + (event.key === "ArrowDown" ? 1 : -1) + filtered.length) % filtered.length;
                setSelectedIndex(next);
                document.getElementById(`command-${filtered[next].id}`)?.scrollIntoView({ block: "nearest" });
              } else if (event.key === "Enter" && filtered[selectedIndex]) {
                event.preventDefault();
                filtered[selectedIndex].run();
                onClose();
              }
            }}
            placeholder={tr("overlays.enter_a_command_or_search")}
          />
          <kbd>Esc</kbd>
        </label>
        <div className="command-results" id="command-results" role="listbox" aria-label={tr("approvalprompt.command")}>
          {sections.map(section => (
            <div className="command-section" role="group" aria-label={section.label} key={section.id} data-section={section.id}>
              <span className="command-section-label">{section.label}</span>
              {section.items.map(({ id, label, detail, icon: Icon, shortcut, run }) => {
                const index = filtered.findIndex(item => item.id === id);
                return (
                  <button
                    className={index === selectedIndex ? "focused" : ""}
                    id={`command-${id}`}
                    role="option"
                    aria-selected={index === selectedIndex}
                    onMouseMove={() => setSelectedIndex(index)}
                    type="button"
                    key={id}
                    onClick={() => {
                      run();
                      onClose();
                    }}
                  >
                    <span className="command-icon"><Icon size={16} /></span>
                    <span className="command-label"><strong>{label}</strong>{detail ? <small>{detail}</small> : null}</span>
                    {shortcut ? <kbd>{shortcut}</kbd> : <ArrowRight size={14} />}
                  </button>
                );
              })}
            </div>
          ))}
          {!filtered.length ? <div className="command-empty">{tr("overlays.no_matching_commands")}</div> : null}
        </div>
        <footer><span><kbd>↑↓</kbd> {tr("overlays.select")}</span><span><kbd>↵</kbd> {tr("overlays.open")}</span></footer>
      </div>
    </Modal>
  );
}

export function RenameThreadDialog({ title, onSave, onClose }: {
  title: string;
  onSave: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const [name, setName] = useState(title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    inputRef.current?.select();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  return (
    <dialog ref={dialogRef} className="rename-dialog" aria-labelledby="rename-title" onKeyDown={handleDialogKeyDown} onCancel={(event) => {
      event.preventDefault();
      if (!savingRef.current) onClose();
    }}>
      <form onSubmit={async (event) => {
        event.preventDefault();
        if (!name.trim() || savingRef.current) return;
        savingRef.current = true;
        setSaving(true);
        setError(null);
        try {
          await onSave(name.trim());
          onClose();
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : tr("overlays.could_not_rename_try_again"));
        } finally {
          savingRef.current = false;
          setSaving(false);
        }
      }}>
        <h2 id="rename-title">{tr("overlays.rename_task")}</h2>
        <label htmlFor="rename-input">{tr("overlays.name")}</label>
        <input ref={inputRef} id="rename-input" autoFocus value={name} disabled={saving} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.preventDefault();
        }} />
        {error ? <p role="alert">{error}</p> : null}
        <footer>
          <button type="button" disabled={saving} onClick={onClose}>{tr("computerpanel.cancel")}</button>
          <button className="primary" type="submit" disabled={saving || !name.trim()}>{saving ? tr("backgroundmemorysettingspanel.saving") : tr("computerpanel.save")}</button>
        </footer>
      </form>
    </dialog>
  );
}

/** Move an existing thread into another project of its space without creating a new thread. */
export function MoveThreadDialog({ thread, project, projects, running, onMove, onClose }: {
  thread: Pick<Thread, "id" | "space" | "projectId" | "title">;
  project: Pick<Project, "name" | "managed" | "path"> | null;
  projects: Project[];
  running: boolean;
  onMove: (projectId: string) => Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const movingRef = useRef(false);
  const [targetId, setTargetId] = useState(projects[0]?.id ?? "");
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  const target = projects.find((candidate) => candidate.id === targetId) ?? null;
  const productivity = thread.space === "productivity";
  // General projects have no name or visible folder; say so instead of printing blanks.
  const nameOf = (candidate: Pick<Project, "name" | "managed"> | null) =>
    projectLabel(candidate) || tr("overlays.general_no_project");
  const directoryOf = (candidate: Pick<Project, "name" | "managed" | "path"> | null) =>
    projectPathLabel(candidate) || tr("overlays.the_general_workspace");
  return (
    <dialog ref={dialogRef} className="rename-dialog move-thread-dialog" aria-labelledby="move-thread-title"
      data-testid="move-thread-dialog" onKeyDown={handleDialogKeyDown} onCancel={(event) => {
        event.preventDefault();
        if (!movingRef.current) onClose();
      }}>
      <form onSubmit={async (event) => {
        event.preventDefault();
        if (!target || running || movingRef.current) return;
        movingRef.current = true;
        setMoving(true);
        setError(null);
        try {
          await onMove(target.id);
          onClose();
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : tr("overlays.could_not_move_the_conversation"));
        } finally {
          movingRef.current = false;
          setMoving(false);
        }
      }}>
        <h2 id="move-thread-title">{tr("overlays.move_to_project")}</h2>
        <p className="move-thread-note">{tr("overlays.currently_in_value", { p0: nameOf(project) })}</p>
        {projects.length ? (
          <div className="move-thread-options" role="radiogroup" aria-label={tr("overlays.target_project")}>
            {projects.map((candidate) => (
              <label key={candidate.id} className="move-thread-option">
                <input type="radio" name="move-thread-target" value={candidate.id} checked={targetId === candidate.id}
                  disabled={moving} onChange={() => setTargetId(candidate.id)} />
                <span>
                  <strong>{nameOf(candidate)}</strong>
                  {projectPathLabel(candidate) ? <small>{projectPathLabel(candidate)}</small> : null}
                </span>
              </label>
            ))}
          </div>
        ) : <p className="move-thread-note">{tr("overlays.no_other_projects_in_this_space")}</p>}
        {target && productivity ? (
          <p className="move-thread-note" data-testid="move-thread-directory">
            {tr("overlays.move_task_directory_note", { p0: directoryOf(project), p1: directoryOf(target) })}
          </p>
        ) : null}
        <p className="move-thread-note">{tr("overlays.move_keeps_history_note")}</p>
        {running ? <p role="alert">{tr("overlays.wait_for_the_run_to_finish_before_moving")}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        <footer>
          <button type="button" disabled={moving} onClick={onClose}>{tr("computerpanel.cancel")}</button>
          <button className="primary" type="submit" data-testid="move-thread-confirm" disabled={moving || running || !target}>
            {moving ? tr("overlays.moving") : tr("overlays.move_to_project_confirm")}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

interface DeleteThreadDialogProps {
  threadTitle: string | null;
  deleting: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteThreadDialog({
  threadTitle,
  deleting,
  error,
  onCancel,
  onConfirm,
}: DeleteThreadDialogProps) {
  if (!threadTitle) return null;
  return (
    <Modal open className="overlay-backdrop delete-thread-backdrop" role="alertdialog"
      labelledBy="delete-thread-title" describedBy="delete-thread-detail" onClose={deleting ? undefined : onCancel}>
      <div
        className="delete-thread-dialog"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <span className="delete-thread-icon"><Trash2 size={18} /></span>
        <div>
          <h2 id="delete-thread-title">{tr("overlays.delete")}{threadTitle}”？</h2>
          <p id="delete-thread-detail">{tr("overlays.this_action_cannot_be_undone")}</p>
        </div>
        {error && <p className="dialog-error" role="alert">{error}</p>}
        <footer>
          <button autoFocus type="button" onClick={onCancel} disabled={deleting}>{tr("computerpanel.cancel")}</button>
          <button className="danger" type="button" onClick={onConfirm} disabled={deleting}>
            {deleting ? tr("overlays.deleting") : tr("overlays.delete_permanently")}
          </button>
        </footer>
      </div>
    </Modal>
  );
}

interface RemoveProjectDialogProps {
  project: Project | null;
  removing: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function RemoveProjectDialog({
  project,
  removing,
  error,
  onCancel,
  onConfirm,
}: RemoveProjectDialogProps) {
  if (!project) return null;
  return (
    <Modal open className="overlay-backdrop delete-thread-backdrop" role="alertdialog"
      labelledBy="remove-project-title" onClose={removing ? undefined : onCancel}>
      <div
        className="delete-thread-dialog"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <span className="delete-thread-icon"><Trash2 size={18} /></span>
        <div>
          <h2 id="remove-project-title">{tr("overlays.remove")}{projectLabel(project)}”？</h2>
        </div>
        {error && <p className="dialog-error" role="alert">{error}</p>}
        <footer>
          <button autoFocus type="button" onClick={onCancel} disabled={removing}>{tr("computerpanel.cancel")}</button>
          <button className="danger" type="button" onClick={onConfirm} disabled={removing}>
            {removing ? tr("overlays.removing") : tr("overlays.remove_project")}
          </button>
        </footer>
      </div>
    </Modal>
  );
}

interface SettingsModalProps {
  language: "zh-CN" | "en";
  onLanguageChange: (language: "zh-CN" | "en") => Promise<void>;
  notificationsOn?: boolean;
  onNotificationsChange?: (on: boolean) => void;
  open: boolean;
  theme: "dark" | "light";
  motionEnabled: boolean;
  onMotionChange: (enabled: boolean) => void;
  runtime: RuntimeProfile;
  runtimeThread?: { id: string; title: string } | null;
  onPermissionsChange?: (threadId: string, update: RuntimeUpdate) => Promise<void>;
  supportedEfforts: NonNullable<RuntimeProfile["effort"]>[];
  modelSettings: ModelSettings | null;
  modelSettingsLoading: boolean;
  modelSettingsError?: string | null;
  agentInstructions: AgentInstructions | null;
  agentInstructionsLoading: boolean;
  agentInstructionsError?: string | null;
  updateState: UpdateState;
  onThemeChange: (theme: "dark" | "light") => void;
  onRuntimeChange: (update: RuntimeUpdate) => void;
  onLoadModelSettings: () => Promise<ModelSettings>;
  onApplyModelSettings: ApplyModelSettings;
  onSwarmSettingsSaved: (mode: "manual" | "auto") => void;
  onLoadAgentInstructions: () => Promise<AgentInstructions>;
  onSaveAgentInstructions: (content: string) => Promise<AgentInstructions>;
  onCheckForUpdates: (tag?: string) => Promise<UpdateState | undefined>;
  onDownloadUpdate: () => void;
  onInstallUpdate: () => void;
  onStorageInventory?: () => Promise<StorageInventory>;
  onReclaimStorage?: (copies?: { id: string; instance: string }[]) => Promise<StorageReclaimResult>;
  onReclaimStorageEntry?: (id: string, instance?: string | null) => Promise<StorageReclaimResult>;
  /** Why cleanup cannot start right now (a running task); null when it can. */
  storageBlocked?: string | null;
  onRevealPath: (path: string) => void;
  onCopyConfigTemplate: (kind: "cleo" | "harnesses") => void;
  onResetWorkspace: () => void;
  /** Archived projects and conversations, restored or deleted from settings; absent where none are kept. */
  archive?: ArchiveActions;
  onClose: () => void;
}

export interface ArchiveActions {
  list: () => Promise<ArchivedItems>;
  restore: (kind: "project" | "thread", item: ArchivedItem) => Promise<unknown>;
  remove: (kind: "project" | "thread", item: ArchivedItem) => Promise<unknown>;
}

/* Settings hold application defaults only; per-task model, effort and permissions live in the composer. */
type SettingsPage = "appearance" | "instructions" | "models" | "models-add" | "routing" | "import" | "computer" | "updates" | "archived" | "data";
const settingsTitles: Record<SettingsPage, string> = {
  get appearance() { return tr("overlays.appearance"); }, get instructions() { return tr("overlays.chat_instructions"); }, get models() { return tr("settings.models_nav"); },
  get "models-add"() { return tr("overlays.new_connection"); }, get import() { return tr("settings.import_nav"); }, get updates() { return tr("settings.updates_nav"); }, get data() { return tr("settings.storage_nav"); },
  get archived() { return tr("settings.archived_nav"); },
  get routing() { return tr("routing.swarm"); }, get computer() { return tr("computersettings.nav"); },
};
const settingsGroups: { label: () => string; pages: { id: SettingsPage; icon: typeof Command; also?: SettingsPage[]; available?: () => boolean }[] }[] = [
  { label: () => tr("settings.group_general"), pages: [{ id: "appearance", icon: Sparkles }, { id: "updates", icon: RefreshCw },
    { id: "archived", icon: Archive }, { id: "data", icon: Database }] },
  { label: () => tr("settings.group_agent"), pages: [
    { id: "models", icon: Boxes, also: ["models-add"] }, { id: "routing", icon: Network },
    { id: "instructions", icon: FileText }, { id: "import", icon: ArrowDownToLine }, { id: "computer", icon: MonitorSmartphone, available: () => Boolean(window.cleoDesktop?.computer) },
  ] },
];

export function SettingsModal({
  language,
  onLanguageChange,
  notificationsOn = true,
  onNotificationsChange,
  open,
  theme,
  motionEnabled,
  onMotionChange,
  runtime,
  runtimeThread,
  onPermissionsChange,
  supportedEfforts,
  modelSettings,
  modelSettingsLoading,
  modelSettingsError,
  agentInstructions,
  agentInstructionsLoading,
  agentInstructionsError,
  updateState,
  onThemeChange,
  onRuntimeChange,
  onLoadModelSettings,
  onApplyModelSettings,
  onSwarmSettingsSaved,
  onLoadAgentInstructions,
  onSaveAgentInstructions,
  onCheckForUpdates,
  onDownloadUpdate,
  onInstallUpdate,
  onStorageInventory,
  onReclaimStorage,
  onReclaimStorageEntry,
  storageBlocked = null,
  onRevealPath,
  onCopyConfigTemplate,
  onResetWorkspace,
  archive,
  onClose,
}: SettingsModalProps) {
  const [languageSaving, setLanguageSaving] = useState(false);
  const [languageError, setLanguageError] = useState("");
  const changeLanguage = async (value: "zh-CN" | "en") => {
    setLanguageSaving(true); setLanguageError("");
    try { await onLanguageChange(value); }
    catch (error) { setLanguageError(error instanceof Error ? error.message : tr("settings.languageSaveFailed")); }
    finally { setLanguageSaving(false); }
  };
  const [page, setPage] = useState<SettingsPage>("appearance");
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => { scrollRef.current?.scrollTo(0, 0); }, [open, page]);
  useEffect(() => {
    if (open) {
      void onLoadModelSettings().catch(() => {});
      void onLoadAgentInstructions().catch(() => {});
    }
  }, [open]);
  const isModels = page === "models" || page === "models-add";
  const modelPage: ModelsPage = page === "models-add" ? "add" : "current";
  return (
    <Modal open={open} className="overlay-backdrop settings-backdrop" label={tr("overlays.settings")} onClose={onClose}>
      <div className="settings-modal" onMouseDown={(event) => event.stopPropagation()}>
        <button className="icon-button settings-close" aria-label={tr("overlays.close_settings")} onClick={onClose}><X size={17} /></button>
        <aside>
          <div className="settings-brand"><span aria-hidden="true" /><strong>{tr("overlays.settings")}</strong></div>
          <nav aria-label={tr("overlays.settings_navigation")}>
            {settingsGroups.map(group => (
              <div className="settings-nav-group" key={group.label()}>
                <span className="settings-nav-label">{group.label()}</span>
                {group.pages.filter(({ id, available }) => (id !== "archived" || archive) && (available?.() !== false || page === id)).map(({ id, icon: Icon, also = [] }) => {
                  const current = page === id || also.includes(page);
                  return <button key={id} className={current ? "active" : ""} aria-current={current ? "page" : undefined} type="button"
                    onClick={() => setPage(id)}><Icon size={15} />{settingsTitles[id]}</button>;
                })}
              </div>
            ))}
          </nav>
          {window.cleoDesktop?.setup && <button className="settings-setup-link" type="button"
            onClick={() => { onClose(); window.dispatchEvent(new Event("cleo:open-setup")); }}><Wrench size={16} />{tr("overlays.check_runtime_environment")}</button>}
        </aside>
        <section className="settings-content">
          <header className="settings-header">
            <div className="settings-heading"><h2>{settingsTitles[page]}</h2>{page === "models" && <button className="settings-primary" onClick={() => setPage("models-add")}><Plus size={15} />{tr("overlays.new_connection")}</button>}</div>
          </header>
          <div className="settings-scroll" ref={scrollRef}>
          {page === "routing" && <RoutingSettingsPanel active={open} onSaved={onSwarmSettingsSaved} />}
          {page === "computer" && <ComputerSettingsPage />}
          {page === "archived" && archive && <ArchivedSettings active={open} actions={archive} />}
          <div hidden={page !== "instructions"} className="settings-instructions-container">
            {agentInstructionsError && <p className="settings-error" role="alert">{agentInstructionsError}
              <button type="button" onClick={() => void onLoadAgentInstructions().catch(() => {})}>{tr("app.retry")}</button></p>}
            <AgentInstructionsPage instructions={agentInstructions} loading={agentInstructionsLoading}
              onSave={onSaveAgentInstructions} onRevealPath={onRevealPath} />
          </div>
          <div hidden={page !== "import"}>
            <HarnessImportPage active={open && page === "import"} onRevealPath={onRevealPath} />
          </div>
          <div hidden={!isModels}>
            <ModelSettingsPanel page={modelPage} settings={modelSettings} busy={modelSettingsLoading}
              loadError={modelSettingsError} onRetry={() => void onLoadModelSettings().catch(() => {})}
              active={open && isModels} activeProfileId={runtime.profileId} onApply={onApplyModelSettings}
              onNavigate={next => setPage(next === "current" ? "models" : "models-add")} />
          </div>
          {page === "appearance" ? (
            <div className="settings-page">
              <SettingsRow title={tr("settings.language")}><select aria-label={tr("settings.language")} value={language} disabled={languageSaving}
                onChange={event => void changeLanguage(event.target.value as "zh-CN" | "en")}>
                <option value="zh-CN">{tr("overlays.label")}</option><option value="en">English</option>
              </select></SettingsRow>
              {languageError && <p className="settings-error" role="alert">{languageError}</p>}
              <SettingsRow title={tr("overlays.theme")}>
                <div className="theme-options">
                  <button className={theme === "dark" ? "active" : ""} type="button" onClick={() => onThemeChange("dark")}><span className="theme-preview dark"><Moon size={16} /></span><span>{tr("overlays.dark")}</span>{theme === "dark" ? <Check size={14} /> : null}</button>
                  <button className={theme === "light" ? "active" : ""} type="button" onClick={() => onThemeChange("light")}><span className="theme-preview light"><Sun size={16} /></span><span>{tr("overlays.light")}</span>{theme === "light" ? <Check size={14} /> : null}</button>
                </div>
              </SettingsRow>
              {onNotificationsChange ? <SettingsRow title={tr("settings.notifications")}>
                <label className="switch"><input type="checkbox" aria-label={tr("settings.notifications")} checked={notificationsOn}
                  onChange={(event) => onNotificationsChange(event.target.checked)} /><span /></label>
              </SettingsRow> : null}
              <SettingsRow title={tr("overlays.motion_effects")}><label className="switch"><input type="checkbox" aria-label={tr("overlays.motion_effects")} checked={motionEnabled} onChange={(event) => onMotionChange(event.target.checked)} /><span /></label></SettingsRow>
            </div>
          ) : page === "instructions" || page === "import" || page === "routing" || page === "computer" || page === "archived" || isModels ? null : page === "updates" ? (
            <UpdateSettingsPage
              active={open}
              state={updateState}
              onCheck={onCheckForUpdates}
              onDownload={onDownloadUpdate}
              onInstall={onInstallUpdate}
            />
          ) : (
            <div className="settings-page">
              {onStorageInventory ? <StorageSettings active={open} onInventory={onStorageInventory} onReclaim={onReclaimStorage} onReclaimEntry={onReclaimStorageEntry}
                blocked={storageBlocked} onRevealPath={onRevealPath} />
                // The explanation is the row's description: as a control it could not wrap and ran over the title.
                : <div className="settings-row"><div><strong>{tr("overlays.storage_usage")}</strong>
                  <p data-testid="storage-unavailable">{tr("overlays.storage_usage_desktop_only")}</p></div></div>}
              {/* Maintenance actions are listed, not hidden behind a disclosure: this page exists for them. */}
              <h3 className="settings-subheading">{tr("overlays.maintenance")}</h3>
              <SettingsRow title={tr("overlays.configuration_templates")}><div className="settings-actions"><button type="button" onClick={() => onCopyConfigTemplate("cleo")}>{tr("overlays.copy_cleo_configuration")}</button><button type="button" onClick={() => onCopyConfigTemplate("harnesses")}>{tr("overlays.copy_runtime_configuration")}</button></div></SettingsRow>
              <SettingsRow title={tr("overlays.reset_workspace")}><button className="settings-action danger" type="button" onClick={() => { if (window.confirm(tr("overlays.reset_the_repository_to_local_main_and_remove_untracked_files_this_action_cannot_be_u"))) onResetWorkspace(); }}>{tr("overlays.reset")}</button></SettingsRow>
            </div>
          )}
          </div>
        </section>
      </div>
    </Modal>
  );
}

/** Purpose: What was archived, newest first, each with a way back and a way to let it go.
 * Projects bring their conversations back with them; a conversation, its subtasks. */
function ArchivedSettings({ active, actions }: { active: boolean; actions: ArchiveActions }) {
  const [items, setItems] = useState<ArchivedItems | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const load = () => actions.list().then(setItems, (cause: unknown) => setError(cause instanceof Error ? cause.message : tr("app.operation_failed")));
  // Settings stay mounted while closed: what was archived meanwhile is read on each opening.
  useEffect(() => { if (active) void load(); }, [active]);
  const act = async (kind: "project" | "thread", item: ArchivedItem, remove: boolean) => {
    if (remove && !window.confirm(kind === "project" ? tr("settings.archived_remove_project_confirm", { p0: item.title })
      : tr("settings.archived_delete_confirm", { p0: item.title }))) return;
    setBusy(item.id); setError("");
    try { await (remove ? actions.remove : actions.restore)(kind, item); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : tr("app.operation_failed")); }
    finally { setBusy(null); }
  };
  const when = (value: string) => new Date(value).toLocaleDateString(getLanguage(), { year: "numeric", month: "short", day: "numeric" });
  const groups = items ? ([["project", tr("settings.archived_projects"), items.projects], ["thread", tr("overlays.conversations"), items.threads]] as const)
    .filter(([, , list]) => list.length) : [];
  return (
    <div className="settings-page archived-settings">
      {error && <p className="settings-error" role="alert">{error}</p>}
      {items && !groups.length ? <p className="settings-scope">{tr("settings.archived_empty")}</p> : null}
      {groups.map(([kind, label, list]) => (
        <section key={kind} aria-label={label}>
          <h3 className="settings-subheading">{label}</h3>
          {list.map(item => (
            <SettingsRow key={item.id} title={item.title}
              description={[kind === "thread" ? (item.space === "chat" ? tr("app.chat") : item.project) : "", when(item.archivedAt)].filter(Boolean).join(" · ")}>
              <div className="settings-actions">
                <button type="button" disabled={busy !== null} aria-label={tr("settings.archived_restore_value", { p0: item.title })}
                  onClick={() => void act(kind, item, false)}>{tr("settings.archived_restore")}</button>
                <button type="button" className="danger" disabled={busy !== null}
                  aria-label={kind === "project" ? tr("threadsidebar.remove_project_value", { p0: item.title }) : tr("threadsidebar.delete_value", { p0: item.title })}
                  onClick={() => void act(kind, item, true)}>{kind === "project" ? tr("settings.archived_remove") : tr("settings.archived_delete")}</button>
              </div>
            </SettingsRow>
          ))}
        </section>
      ))}
    </div>
  );
}

/** Purpose: The approval choice of a harness that offers no permission presets (ACP), which has no
 * control in the composer. Every other task chooses its permissions from the composer's preset alone,
 * and this renders nothing. */
export function RuntimePermissions({ runtime, threadId, onChange }: {
  runtime: RuntimeProfile;
  threadId?: string;
  onChange?: (threadId: string, update: RuntimeUpdate) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const pending = runtime.pendingPermissions;
  const sameProvider = !pending || pending.provider === runtime.provider;
  const change = async (update: RuntimeUpdate) => {
    if (!threadId || !onChange || inFlight.current) return;
    inFlight.current = true;
    setSaving(true); setError("");
    try { await onChange(threadId, { ...update, permissionProvider: runtime.provider }); }
    catch (error) { setError(error instanceof Error ? error.message : tr("overlays.permission_changes_were_not_saved_try_again")); }
    finally { inFlight.current = false; setSaving(false); }
  };
  if (runtime.permissionOptions?.presets?.length) return null;
  return <>
    {(["access", "approval"] as const).map(field => {
      const title = field === "access" ? tr("overlays.file_access") : tr("overlays.approval_policy");
      const label = field === "access" ? accessLabel : approvalLabel;
      const choices = runtime.permissionOptions?.[field] ?? [];
      const value = (sameProvider && pending?.[field]) || runtime[field];
      const choice = choices.find(choice => choice.value === value);
      return <SettingsRow key={field} title={title}>
        {threadId && onChange && choices.length ? <select aria-label={title} title={choice?.description} value={value} disabled={saving}
          onChange={event => void change({ [field]: event.target.value })}>
          {!choice && <option value={value}>{label(value)}</option>}
          {choices.map(choice => <option key={choice.value} value={choice.value} disabled={Boolean(choice.disabledReason)}
            title={choice.disabledReason ?? choice.description}>{choice.label}{choice.disabledReason ? tr("overlays.unavailable") : ""}</option>)}
        </select> : <span className="settings-value">{label(runtime[field])}</span>}
      </SettingsRow>;
    })}
    {pending && <div className="settings-permission-pending" role="status">
      <p>{sameProvider ? tr("overlays.applies_next_run_current_value_value", { p0: accessLabel(runtime.access), p1: approvalLabel(runtime.approval) })
        : tr("overlays.pending_permissions_belong_to_the_previous_provider_choose_them_again_or_discard_the_")}</p>
      <button className="settings-action" disabled={saving} onClick={() => void change({ discardPendingPermissions: true })}>{tr("backgroundmemorysettingspanel.discard_changes")}</button>
    </div>}
    {saving && <p className="settings-scope" role="status">{tr("overlays.saving")}</p>}
    {error && <p className="settings-error" role="alert">{error}</p>}
  </>;
}

function formatStorage(value: number) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(value >= 1024 ** 3 * 10 ? 1 : 2)} GB`;
  return formatBytes(value);
}

const storageKindLabels: Record<StorageEntryKind, string> = {
  get "runtime-namespace"() { return tr("overlays.dependency_snapshots"); }, get "online-runtime"() { return tr("dependencysetup.runtime_setup"); }, get "package-cache"() { return tr("overlays.download_cache"); }, get "install-scratch"() { return tr("overlays.temporary_installation_directories"); },
  get "release-download"() { return tr("overlays.installation_packages"); }, get build() { return tr("overlays.retained_programs"); }, get backup() { return tr("overlays.data_backups"); }, get "user-data"() { return tr("overlays.user_data"); }, get unknown() { return tr("overlays.other"); },
};
const storageKindOrder = Object.keys(storageKindLabels) as StorageEntryKind[];

/** Deleted sizes are scanned file sizes, not measured disk space; the measured change is added when known (#141). */
function cleanupNotice(result: StorageReclaimResult) {
  const disk = typeof result.diskFreedBytes === "number" ? tr("overlays.disk_gained_value", { p0: formatStorage(result.diskFreedBytes) }) : "";
  const retry = result.failed.length ? tr("overlays.value_items_pending_retry", { p0: result.failed.length }) : "";
  return tr("overlays.deleted_about_value", { p0: formatStorage(result.estimatedBytes ?? result.freedBytes), p1: disk + retry });
}

const ownershipLabels = {
  get "in-use"() { return tr("overlays.ownership_in_use"); }, get retired() { return tr("overlays.ownership_retired"); },
  get unknown() { return tr("overlays.ownership_unknown"); },
};

/** Purpose: Say why an entry stays or goes; an online runtime also names its status and the programs or observations behind it. */
function StorageEntryBasis({ entry }: { entry: StorageEntry }) {
  if (entry.kind !== "online-runtime" || !entry.ownership) return <span className="storage-reason">{entry.reason}</span>;
  const basis = entry.ownership === "in-use" ? (entry.owners ?? []).map(owner => owner.label) : (entry.evidence ?? []).map(item => item.detail);
  // Unknown ownership may still carry facts about registered users: they are shown as such, not as retirement.
  const summary = entry.ownership !== "unknown" ? entry.reason
    : entry.evidence?.length ? tr("overlays.registered_users_retired") : tr("overlays.no_program_found_that_uses_it");
  return <span className="storage-reason" data-ownership={entry.ownership}>
    <b>{ownershipLabels[entry.ownership]}</b>{" · "}{summary}
    {basis.length ? <span className="storage-basis">{basis.map(line => <span key={line}>{line}</span>)}</span> : null}
    {entry.elsewhere ? <span className="storage-where">{tr("overlays.in_another_runtime_folder_reclaim_it_from_a_cleo_that_runs_from_there")}</span> : null}
  </span>;
}

/** Purpose: Show how much Cleo occupies, what can be reclaimed and why the rest stays; cleanup only on request. */
function StorageSettings({ active, onInventory, onReclaim, onReclaimEntry, blocked, onRevealPath }: {
  active: boolean;
  onInventory: () => Promise<StorageInventory>;
  onReclaim?: (copies?: { id: string; instance: string }[]) => Promise<StorageReclaimResult>;
  onReclaimEntry?: (id: string, instance?: string | null) => Promise<StorageReclaimResult>;
  blocked: string | null;
  onRevealPath: (path: string) => void;
}) {
  const [inventory, setInventory] = useState<StorageInventory | null>(null);
  const [busy, setBusy] = useState<"inventory" | "reclaim" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = useRef({ onInventory, onReclaim, onReclaimEntry });
  current.current = { onInventory, onReclaim, onReclaimEntry };
  const load = async () => {
    if (busy) return;
    setBusy("inventory"); setError("");
    try { setInventory(await current.current.onInventory()); }
    catch (cause) { setError(cause instanceof Error ? cause.message : tr("overlays.could_not_calculate_storage_usage")); }
    finally { setBusy(null); }
  };
  useEffect(() => { if (active && !inventory && !busy) void load(); }, [active]);
  const reclaim = async () => {
    if (busy || !inventory || !current.current.onReclaim) return;
    const confirmed = window.confirm(tr("overlays.delete_about_value_unused_snapshots_runtimes_installers_caches_and_old_data_copies", { p0: formatStorage(inventory.reclaimableBytes) }));
    if (!confirmed) return;
    setBusy("reclaim"); setError(""); setNotice("");
    try {
      // Confirm only the backup and system directory instances shown here.
      const copies = inventory.entries.filter(entry => (entry.kind === "backup" || entry.requiresAdmin) && entry.action === "reclaim" && entry.instance)
        .map(entry => ({ id: entry.id, instance: entry.instance! }));
      const result = await current.current.onReclaim(copies);
      setInventory(result.inventory);
      setNotice(cleanupNotice(result));
      if (result.adminError) setError(result.adminError);
    } catch (cause) { setError(cause instanceof Error ? cause.message : tr("overlays.cleanup_failed_try_again")); }
    finally { setBusy(null); }
  };
  const reclaimEntry = async (entry: StorageEntry) => {
    if (busy || !current.current.onReclaimEntry) return;
    if (!window.confirm(tr("overlays.reclaim_this_runtime_value_no_program_was_found_using_it_value", { p0: formatStorage(entry.bytes), p1: entry.path }))) return;
    setBusy("reclaim"); setError(""); setNotice("");
    try {
      const result = await current.current.onReclaimEntry(entry.id, entry.instance);
      setInventory(result.inventory);
      const failed = result.failed.find(item => item.id === entry.id);
      if (failed) setError(failed.error);
      else setNotice(cleanupNotice(result));
    } catch (cause) { setError(cause instanceof Error ? cause.message : tr("overlays.cleanup_failed_try_again")); }
    finally { setBusy(null); }
  };
  const groups = useMemo(() => {
    if (!inventory) return [];
    const totals = new Map<StorageEntryKind, { bytes: number; count: number; reclaim: number }>();
    for (const entry of inventory.entries) {
      const group = totals.get(entry.kind) ?? { bytes: 0, count: 0, reclaim: 0 };
      group.bytes += entry.bytes; group.count += 1;
      if (entry.action === "reclaim") group.reclaim += entry.bytes;
      totals.set(entry.kind, group);
    }
    return storageKindOrder.filter(kind => totals.has(kind)).map(kind => ({ kind, ...totals.get(kind)! }));
  }, [inventory]);
  const listed = useMemo(() => inventory ? [...inventory.entries]
    .filter(entry => entry.kind !== "user-data")
    .sort((a, b) => Number(b.action === "reclaim") - Number(a.action === "reclaim") || b.bytes - a.bytes) : [], [inventory]);
  const description = !inventory ? (busy === "inventory" ? tr("overlays.calculating_storage_used_by_cleo_owned_files") : undefined)
    : tr("overlays.total_value_reclaimable_about_valuevalue", { p0: formatStorage(inventory.totalBytes), p1: formatStorage(inventory.reclaimableBytes), p2: inventory.pending.length ? tr("overlays.value_items_could_not_be_deleted_last_time_and_will_be_retried_automatically", { p0: inventory.pending.length }) : "" });
  return (
    <section className="storage-settings" aria-label={tr("overlays.storage_usage")}>
      <SettingsRow title={tr("overlays.storage_usage")} description={description}>
        <div className="settings-actions">
          <button type="button" onClick={() => void load()} disabled={Boolean(busy)}>{busy === "inventory" ? tr("overlays.calculating") : inventory ? tr("overlays.recalculate") : tr("overlays.calculate_usage")}</button>
          {inventory && onReclaim && inventory.reclaimableBytes > 0 && (
            <button type="button" onClick={() => void reclaim()} disabled={Boolean(busy) || Boolean(blocked)}
              title={blocked ?? undefined}>{busy === "reclaim" ? tr("overlays.cleaning") : tr("overlays.reclaim_value", { p0: formatStorage(inventory.reclaimableBytes) })}</button>
          )}
        </div>
      </SettingsRow>
      {blocked && inventory && inventory.reclaimableBytes > 0 && <p className="settings-scope">{blocked}</p>}
      {error && <p className="settings-error" role="alert">{error}</p>}
      {notice && <p className="settings-scope" role="status">{notice}</p>}
      {inventory && inventory.lastCleanup && !notice && <p className="settings-scope">{tr("overlays.last_cleanup")}{new Date(inventory.lastCleanup.at).toLocaleString(getLanguage())} {tr("overlays.deleted_about")}{formatStorage(inventory.lastCleanup.estimatedBytes ?? inventory.lastCleanup.freedBytes)}{inventory.lastCleanup.failed ? tr("overlays.value_items_awaiting_retry", { p0: inventory.lastCleanup.failed }) : ""}</p>}
      {inventory && (
        <details className="settings-advanced storage-details">
          <summary>{tr("overlays.storage_breakdown")}</summary>
          <table className="storage-table">
            <thead><tr><th>{tr("overlays.category")}</th><th>{tr("overlays.entries")}</th><th>{tr("overlays.reclaimable")}</th><th>{tr("overlays.used")}</th></tr></thead>
            <tbody>{groups.map(group => <tr key={group.kind}><td>{storageKindLabels[group.kind]}</td><td>{group.count}</td><td>{group.reclaim ? formatStorage(group.reclaim) : "—"}</td><td>{formatStorage(group.bytes)}</td></tr>)}</tbody>
          </table>
          <ul className="storage-entries">
            {listed.map(entry => (
              <li key={entry.id} className={entry.action}>
                <strong>{entry.action === "reclaim" ? tr("overlays.reclaimable") : tr("overlays.retained")} · {storageKindLabels[entry.kind]}{entry.version ? ` ${entry.version}` : ""} · {formatStorage(entry.bytes)}</strong>
                <StorageEntryBasis entry={entry} />
                <button type="button" onClick={() => onRevealPath(entry.path)}><code>{entry.path}</code></button>
                {entry.confirmable && entry.action === "keep" && onReclaimEntry
                  ? <button type="button" className="storage-entry-reclaim" disabled={Boolean(busy) || Boolean(blocked)}
                    onClick={() => void reclaimEntry(entry)}>{tr("overlays.reclaim")}</button> : null}
              </li>
            ))}
          </ul>
          <p className="settings-scope">{tr("overlays.data_directory")}{inventory.dataHome} {tr("overlays.program_directory")}{inventory.controlRoot}</p>
        </details>
      )}
    </section>
  );
}

function formatBytes(value: number) {
  if (!value) return "0 MB";
  return `${(value / (1024 * 1024)).toFixed(value >= 1024 * 1024 * 100 ? 0 : 1)} MB`;
}

/** The stage of an installation after its download, so 100% is never the last thing the window says (#190). */
function installDescription(state: UpdateState) {
  const detail = state.installDetail ?? {};
  const counted = detail.total ? ` ${detail.done ?? 0}/${detail.total}` : "";
  const sized = detail.totalBytes ? ` ${formatBytes(detail.bytes ?? 0)} / ${formatBytes(detail.totalBytes)}` : "";
  switch (state.installStage) {
    case "restarting": return tr("overlays.starting_the_new_version");
    case "downloading": return tr("overlays.downloading_value_value", { p0: formatBytes(state.downloadedBytes), p1: formatBytes(state.totalBytes) });
    case "verifying": return tr("overlays.verifying_the_update");
    case "extracting": return tr("overlays.extracting_the_update");
    case "runtime": switch (detail.stage) {
      case "python-download": return tr("overlays.downloading_python_value", { p0: sized });
      case "node-download": return tr("overlays.downloading_node_js_value", { p0: sized });
      case "runtime-reuse": return tr("overlays.reusing_unchanged_runtime_parts");
      case "python-packages": return tr("overlays.installing_python_packages_value", { p0: counted });
      case "cleo-package": return tr("overlays.installing_cleo");
      case "browser-components": return tr("overlays.installing_browser_components");
      case "backend-validation": return tr("overlays.validating_the_backend");
      case "runtime-ready": case "done": return tr("overlays.runtime_ready");
      default: return tr("overlays.checking_the_runtime");
    }
    default: return tr("overlays.preparing_the_update");
  }
}

/** Input: update state while installing. Output: completed fraction (0..100), or null when only the stage is known. */
function installPercent(state: UpdateState) {
  const detail = state.installDetail ?? {};
  if (state.installStage === "downloading" && state.totalBytes) return Math.min(100, Math.round(state.downloadedBytes / state.totalBytes * 100));
  if (state.installStage !== "runtime") return null;
  if (detail.totalBytes) return Math.min(100, Math.round((detail.bytes ?? 0) / detail.totalBytes * 100));
  if (detail.total) return Math.min(100, Math.round((detail.done ?? 0) / detail.total * 100));
  return null;
}

function updateDescription(state: UpdateState) {
  if (state.phase === "ready" && state.installBlocked) return state.installBlocked;
  if (state.phase === "ready" && state.error) return state.error;
  if (state.operationBusy && !["checking", "downloading", "installing"].includes(state.phase)) return tr("overlays.another_version_operation_is_in_progress");
  switch (state.phase) {
    case "unsupported": return state.error || tr("overlays.development_builds_do_not_check_for_updates");
    case "idle": return tr("overlays.loading_version_information");
    case "checking": return tr("overlays.checking_for_updates");
    case "up-to-date": return state.selectedTag ? tr("overlays.you_are_using_the_selected_version_value", { p0: state.latestVersion }) : state.latestVersion ? tr("overlays.you_have_the_latest_version_value", { p0: state.latestVersion }) : tr("overlays.you_have_the_latest_version");
    case "available": return `${state.selectedTag ? tr("overlays.selected") : tr("overlays.update_available")} ${state.latestVersion}${state.selectedPrerelease ? tr("overlays.pre_release") : ""}`;
    case "downloading": return tr("overlays.downloading_value_value", { p0: formatBytes(state.downloadedBytes), p1: formatBytes(state.totalBytes) });
    case "ready": return tr("overlays.cleo_value_is_ready_click_to_restart_and_install", { p0: state.latestVersion });
    case "installing": return installDescription(state);
    case "updated": return tr("overlays.cleo_value_updated_successfully", { p0: state.currentVersion });
    case "install-failed": return state.error || tr("overlays.installation_did_not_complete_check_for_updates_again");
    case "error": return state.error || tr("overlays.could_not_check_for_or_download_updates");
  }
}

function UpdateSettingsPage({
  active,
  state,
  onCheck,
  onDownload,
  onInstall,
}: {
  active: boolean;
  state: UpdateState;
  onCheck: (tag?: string) => Promise<UpdateState | undefined>;
  onDownload: () => void;
  onInstall: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState("");
  const inFlight = useRef(false);
  const lastAttempt = useRef(0);
  const failures = useRef(0);
  const current = useRef({ state, onCheck });
  current.current = { state, onCheck };
  useEffect(() => { if (!state.error) setCheckError(""); }, [state.checkedAt]);
  const check = async (tag?: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    lastAttempt.current = Date.now();
    setChecking(true); setCheckError("");
    try {
      const result = await current.current.onCheck(tag);
      if (result?.phase === "error") failures.current += 1;
      else failures.current = 0;
    } catch (error) {
      failures.current += 1;
      setCheckError(error instanceof Error ? error.message : tr("overlays.could_not_read_the_version_try_again"));
    } finally { inFlight.current = false; setChecking(false); }
  };
  useEffect(() => {
    if (!active) return;
    const refresh = () => {
      const latest = current.current.state;
      if (document.hidden || latest.operationBusy || inFlight.current
          || !["idle", "available", "up-to-date", "updated", "error"].includes(latest.phase)) return;
      const retryAfter = failures.current || latest.phase === "error"
        ? Math.min(300000, 60000 * 2 ** Math.max(0, failures.current - 1)) : 300000;
      if (Date.now() - Math.max(latest.checkedAt ?? 0, lastAttempt.current) < retryAfter) return;
      void check();
    };
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, 30000);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.clearInterval(timer);
    };
  }, [active, state.phase, state.operationBusy]);
  const percent = state.totalBytes
    ? Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100))
    : 0;
  const busy = checking || state.operationBusy || state.phase === "checking" || state.phase === "downloading" || state.phase === "installing";
  let action: { label: string; run: () => void } | null = null;
  if (checkError || ["error", "install-failed"].includes(state.phase)) action = { label: tr("app.retry"), run: () => void check() };
  else if (state.phase === "available") action = { label: tr("overlays.download_update"), run: onDownload };
  else if (state.phase === "ready") action = { label: tr("overlays.restart_and_install"), run: onInstall };
  else if (state.phase === "downloading") action = { label: tr("overlays.downloading"), run: onDownload };
  else if (state.phase === "installing") action = { label: tr("overlays.installing"), run: onInstall };
  return (
    <div className="settings-page update-settings-page">
      <div className="update-hero">
        <div><h3>Cleo {state.currentVersion}{state.currentPrerelease ? tr("overlays.pre_release") : ""}</h3>
          <p role={checkError || ["error", "install-failed"].includes(state.phase) ? "alert" : "status"}>{checkError || updateDescription(state)}</p></div>
      </div>
      {state.phase === "downloading" ? <div className="update-progress" aria-label={tr("overlays.update_download_progress_value", { p0: percent })}><i style={{ width: `${percent}%` }} /></div> : null}
      {state.phase === "installing" ? (() => {
        const stepPercent = installPercent(state);
        return <div className={`update-progress${stepPercent === null ? " indeterminate" : ""}`} aria-label={installDescription(state)}>
          <i style={stepPercent === null ? undefined : { width: `${stepPercent}%` }} /></div>;
      })() : null}
      {action && <div className="update-actions">
        <button type="button" disabled={busy || (state.phase === "ready" && Boolean(state.installBlocked))} onClick={action.run}>{action.label}</button>
      </div>}
      <UpdateVersionPicker state={state} busy={Boolean(busy)} onSelect={tag => void check(tag)} />
      <VersionRecovery busy={Boolean(busy)} />
      {state.dependencies && <details className="settings-advanced"><summary>{tr("overlays.runtime_dependencies")}{state.dependencies.phase === "error" ? tr("overlays.update_incomplete") : ""}</summary><p>{
        state.dependencies.phase === "ready" ? tr("overlays.runtime_dependencies_were_updated_and_verified_they_will_take_effect_on_the_next_laun")
          : state.dependencies.phase === "error" ? tr("overlays.dependency_update_did_not_complete_continuing_with_the_current_version_value", { p0: state.dependencies.error || "" })
            : ["checking", "updating"].includes(state.dependencies.phase) ? tr("overlays.checking_and_updating_sdks_and_browser_tools_in_the_background")
              : tr("overlays.using_verified_runtime_dependencies")
      }</p></details>}
    </div>
  );
}

export function ConfigNotice({ status, onRecheck }: { status: ConfigStatus | null; onRecheck: () => void }) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (!status || (!status.error && !status.restartRequired)) return null;
  const key = `${status.version}:${status.error}:${status.restartRequired}`;
  if (dismissed === key) return null;
  return (
    <aside className="update-notice config-notice" role="status">
      <span className="update-notice-icon"><CircleAlert size={16} /></span>
      <div>
        <strong>{status.error ? tr("overlays.configuration_was_not_fully_applied") : tr("overlays.restart_cleo_to_apply_changes")}</strong>
        {status.error ? <small title={status.error}>{status.error}</small> : null}
      </div>
      <button type="button" onClick={onRecheck}>{tr("dependencysetup.check_again")}</button>
      <button type="button" className="config-notice-close" aria-label={tr("overlays.dismiss_configuration_notice")} title={tr("overlays.dismiss_configuration_notice")} onClick={() => setDismissed(key)}><X size={14} /></button>
    </aside>
  );
}

export function UpdateNotice({
  state,
  onDownload,
  onInstall,
}: {
  state: UpdateState;
  onDownload: () => void;
  onInstall: () => void;
}) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [minimized, setMinimized] = useState(false);
  const result = state.phase === "updated" || state.phase === "install-failed";
  const resultKey = `${state.phase}:${state.latestVersion}:${state.error}`;
  if (result && dismissed === resultKey) return null;
  if (!(["available", "downloading", "ready", "installing", "updated", "install-failed"] as UpdateState["phase"][]).includes(state.phase)) return null;
  const percent = state.totalBytes
    ? Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100))
    : 0;
  const titles: Partial<Record<UpdateState["phase"], string>> = {
    available: tr("overlays.cleo_value_is_available", { p0: state.latestVersion }), ready: tr("overlays.update_ready"),
    installing: tr("overlays.preparing_installation"), updated: tr("overlays.update_successful"), "install-failed": tr("overlays.update_incomplete_2"),
  };
  return (
    <aside className={`update-notice${minimized ? " update-notice-minimized" : ""}`} role="status">
      {minimized ? <button type="button" aria-label={tr("overlays.expand_update_notice")} aria-expanded={false} onClick={() => setMinimized(false)}>
        <RefreshCw size={14} />{titles[state.phase] ?? tr("overlays.download_update_value", { p0: percent })}
      </button> : <>
      <span className="update-notice-icon"><RefreshCw size={16} /></span>
      <div>
        <strong>{titles[state.phase] ?? tr("overlays.downloading_update_value", { p0: percent })}</strong>
        {state.phase !== "available" || state.operationBusy ? <small>{result || state.phase === "installing" || state.phase === "ready" || state.operationBusy ? updateDescription(state) : `${formatBytes(state.downloadedBytes)} / ${formatBytes(state.totalBytes)}`}</small> : null}
      </div>
      {state.phase === "available" ? <button type="button" disabled={state.operationBusy} onClick={onDownload}>{tr("computerpanel.downloads")}</button> : null}
      {state.phase === "ready" ? <button type="button" disabled={state.operationBusy || Boolean(state.installBlocked)} onClick={onInstall}>{tr("overlays.restart_to_install")}</button> : null}
      {result ? <button type="button" onClick={() => setDismissed(resultKey)}>{tr("app.close")}</button> : null}
      <button type="button" aria-label={tr("overlays.minimize_update_notice")} title={tr("overlays.minimize_update_notice")} aria-expanded={true} onClick={() => setMinimized(true)}>−</button>
      </>}
    </aside>
  );
}

function AgentInstructionsPage({
  instructions,
  loading,
  onSave,
  onRevealPath,
}: {
  instructions: AgentInstructions | null;
  loading: boolean;
  onSave: (content: string) => Promise<AgentInstructions>;
  onRevealPath: (path: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [baseline, setBaseline] = useState("");
  const baselineRef = useRef("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!instructions) return;
    const previousBaseline = baselineRef.current;
    setDraft(current => current === previousBaseline ? instructions.content : current);
    baselineRef.current = instructions.content;
    setBaseline(instructions.content);
    setError(null);
  }, [instructions]);
  const dirty = draft !== baseline;
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dirty || loading) return;
    setError(null);
    try {
      const result = await onSave(draft);
      setBaseline(result.content);
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : tr("overlays.could_not_save_chat_instructions"));
    }
  };
  return (
    <form className="settings-page agent-instructions-page" onSubmit={submit}>
      <div className="agent-instructions-intro">
        <code className="agent-instructions-path">{instructions?.path ?? (loading ? tr("overlays.loading") : tr("overlays.instructions_have_not_loaded"))}</code>
        <button type="button" disabled={!instructions?.path} onClick={() => instructions?.path && onRevealPath(instructions.path)}><FolderOpen size={14} />{tr("overlays.open_location")}</button>
      </div>
      <textarea
        aria-label={tr("overlays.chat_instruction_content")}
        spellCheck={false}
        value={draft}
        disabled={!instructions && loading}
        placeholder={loading ? tr("overlays.loading") : tr("overlays.write_agents_md_instructions_here")}
        onChange={(event) => { setDraft(event.target.value); setSaved(false); }}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <footer>
        <span className={error ? "error" : ""}>{error ?? (saved ? tr("overlays.saved") : dirty ? tr("overlays.unsaved_changes") : "")}</span>
        <div>
          <button type="button" disabled={!dirty || loading} onClick={() => { setDraft(baseline); setError(null); setSaved(false); }}><RotateCcw size={14} />{tr("overlays.discard_edits")}</button>
          <button className="primary" type="submit" disabled={!dirty || loading}><Save size={14} />{loading ? tr("backgroundmemorysettingspanel.saving") : tr("computerpanel.save")}</button>
        </div>
      </footer>
    </form>
  );
}

function SettingsRow({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return <div className="settings-row"><div><strong>{title}</strong>{description && <p>{description}</p>}</div><div className="settings-control">{children}</div></div>;
}

// A launch stage this long without progress offers to restart the backend (#183, #162).
const STARTUP_SLOW_MS = 15_000;
const STARTUP_STAGES = {
  runtime: "overlays.startup_runtime", backend: "overlays.startup_backend",
  workspace: "overlays.startup_workspace", interface: "overlays.startup_interface",
} as const;

export function LoadingScreen({ error, onRetry }: { error: string | null; onRetry?: () => void }) {
  type Startup = Awaited<ReturnType<NonNullable<NonNullable<Window["cleoDesktop"]>["startup"]>>>;
  const [startup, setStartup] = useState<Startup | null>(null);
  const [restarting, setRestarting] = useState(false);
  useEffect(() => {
    const read = window.cleoDesktop?.startup;
    if (error || !read) return;
    let active = true;
    const poll = () => void read("state").then(state => { if (active) setStartup(state); }).catch(() => {});
    poll();
    const timer = window.setInterval(poll, 500);
    return () => { active = false; window.clearInterval(timer); };
  }, [error]);
  const stage = startup && startup.stage !== "ready" ? tr(STARTUP_STAGES[startup.stage]) : tr("overlays.opening_the_local_workspace");
  const slow = Boolean(startup && startup.stage !== "ready" && startup.stageMs >= STARTUP_SLOW_MS);
  const restart = () => {
    setRestarting(true);
    void window.cleoDesktop?.startup?.("retry").catch(() => {}).finally(() => { setRestarting(false); onRetry?.(); });
  };
  return (
    <div className="loading-screen">
      <div className="loading-brand" role="img" aria-label="Cleo" />
      {error ? <><strong>{tr("overlays.could_not_open_the_workspace")}</strong><p>{error}</p><button onClick={onRetry}>{tr("app.retry")}</button></>
        : <><div className="loading-line"><i /></div><span>{stage}</span>
          {slow && <><p>{tr("overlays.startup_slow", { p0: Math.floor(startup!.stageMs / 1000) })}</p>
            <button disabled={restarting} onClick={restart}>{tr("overlays.restart_and_retry")}</button></>}</>}
    </div>
  );
}

/** A passing notice; `action` offers one way back, such as undoing what it reports. */
export function Toast({ message, tone = "success", action }: {
  message: string;
  tone?: "success" | "error";
  action?: { label: string; run: () => void };
}) {
  return (
    <div className={`toast ${tone}`} role={tone === "error" ? "alert" : "status"}>
      {tone === "error" ? <CircleAlert size={14} /> : <Check size={14} />}
      <span>{message}</span>
      {action ? <button type="button" className="toast-action" onClick={action.run}>{action.label}</button> : null}
    </div>
  );
}

export const commandIcons = {
  plus: Plus,
  chat: MessageCircle,
  code: Code2,
  folder: FolderOpen,
  workflow: Workflow,
  inspector: PanelRight,
  sidebar: PanelLeft,
  light: Sun,
  bell: Bell,
  next: ArrowRight,
  dark: Moon,
  settings: Settings2,
  pulls: GitPullRequest,
  issues: CircleDot,
  usage: ChartNoAxesColumn,
  keyboard: Keyboard,
};

export const spaceLabels: Record<WorkspaceSpace, string> = {
  get chat() { return tr("app.chat"); },
  get productivity() { return tr("app.development"); },
};
