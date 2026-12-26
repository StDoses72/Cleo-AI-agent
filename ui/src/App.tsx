import { t as tr } from "../electron/i18n.mjs";
import { DependencySetup } from "./components/DependencySetup";
import { modifierKey } from "./platform";
import { QuestionDialog } from "./components/QuestionDialog";
import { useInspectorResize } from "./useInspectorResize";
import { useEffect, useMemo, useRef, useState } from "react";
import { renderBadge } from "./badge";
import { harnessLabel, projectLabel } from "./runtime-labels";
import { useSubtaskBoard } from "./components/useSubtaskBoard";
import { SessionDeck } from "./components/SessionDeck";
import { Conversation } from "./components/Conversation";
import { Inspector, noteVersion, type InspectorTab } from "./components/Inspector";
import { reviewCommentsPrompt, type BranchHold, type ReviewComment } from "./components/ReviewActions";
import { isComputerTool, useComputerState } from "./components/ComputerPanel";
import { changeRoot, type FileReveal } from "./components/FilesPanel";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import {
  CommandPalette,
  DeleteThreadDialog,
  LoadingScreen,
  RemoveProjectDialog,
  SettingsModal,
  Toast,
  ConfigNotice,
  UpdateNotice,
  commandIcons,
  type CommandAction,
} from "./components/Overlays";
import { ThreadSidebar } from "./components/ThreadSidebar";
import { GitHubModal } from "./components/github/GitHubModal";
import { useIssueTask } from "./components/github/useIssueTask";
import { UsageModal } from "./components/usage/UsageModal";
import type { GitHubItemKind } from "./github-types";
import { WorkflowView, workflowHome, type WorkflowScreen } from "./components/workflows/WorkflowView";
import { latestWorkflowRun } from "./components/workflows/WorkflowRun";
import type { WorkflowDefinition, WorkflowRun } from "./workflow-types";
import { CREATE_WORKFLOW_SKILL } from "./workflow-command";
import { projectBranchName, useCleoWorkspace } from "./useCleoWorkspace";
import { cleoClient } from "./services/cleoClient";
import { usageHarnesses } from "./task-clients";
import { useLanguage, setLanguage, type UiLanguage } from "./i18n";
import type { ConfigStatus, Project, RepositoryFiles, Thread, UpdateState } from "./types";

export function App() {
  const language = useLanguage();
  const changeLanguage = async (value: UiLanguage) => {
    setLanguage(await cleoClient.setUiLanguage(value));
    await workspace.refreshLanguage();
  };
  const workspace = useCleoWorkspace();
  // Handlers that outlive this render (system notifications) act on the latest workspace.
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  // The workflows page takes the main pane without changing which conversation is selected, so
  // closing it returns to where the user was. Where it stands (an unsaved edit, a run) is kept.
  const workflowClient = cleoClient.workflows;
  const [workflowsOpen, setWorkflowsOpen] = useState(false);
  const [workflowScreen, setWorkflowScreen] = useState<WorkflowScreen>(workflowHome);
  const showWorkflows = workflowsOpen && Boolean(workflowClient);
  // The saved workflows, by name, for the composer's `/workflow` menu.
  const [workflowChoices, setWorkflowChoices] = useState<{ id: string; name: string }[]>([]);
  const refreshWorkflowChoices = () => {
    void workflowClient?.library().then((library) => setWorkflowChoices(library.workflows.map(({ id, name }) => ({ id, name })))).catch(() => {});
  };
  useEffect(refreshWorkflowChoices, [workflowClient]);
  // A workflow started from the library runs in a conversation: a new task opens with the
  // workflow chosen, waiting for the task it should be started with.
  // A workflow an agent wrote in a conversation opens built on the canvas, where the user keeps
  // it or not: as the saved copy if the library has it by now, otherwise as a new one.
  const openWorkflow = (definition: WorkflowDefinition) => {
    void workflowClient?.library().then((library) => {
      const saved = library.workflows.find((item) => item.id === definition.id);
      setWorkflowScreen({ name: "editor", definition: saved ?? definition, baseline: saved ? JSON.stringify(saved) : null });
      setWorkflowsOpen(true);
    }).catch((error: unknown) => notify(error instanceof Error ? error.message : String(error), "error"));
  };
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const [examples, setExamples] = useState<{projectId: string; prompt: string} | null>(null);
  useEffect(() => {
    if (!examples || showWorkflows || workspace.activeThreadId || workspace.activeProjectId !== examples.projectId) return;
    setExamples(null);
    // The selection is a complete request. Leave the project's unsent composer draft alone.
    void workspace.sendPrompt(examples.prompt, undefined, { attachments: [], preserveDraft: true });
  }, [examples, showWorkflows, workspace.activeThreadId, workspace.activeProjectId]);
  const newTask = (projectId?: string) => {
    setWorkflowsOpen(false);
    // A browser can cover the draft without changing its backing thread id.
    if (!workspace.activeThreadId) window.dispatchEvent(new Event("cleo:reveal-session"));
    workspace.createThread(projectId);
  };
  const startTaskWith = (prompt: string, projectId?: string) => {
    newTask(projectId);
    setPendingPrompt(prompt);
  };
  const runWorkflow = (workflowId: string) => startTaskWith(`/workflow ${workflowId} `);
  // Asking AI for a workflow is a conversation with the skill that writes one: it opens with the
  // skill called, in the user's language, and waits for what they need.
  const askForWorkflow = () => startTaskWith(`${CREATE_WORKFLOW_SKILL} ${tr("workflows.ask_prompt")}`);
  useEffect(() => {
    if (!pendingPrompt || workspace.activeThreadId !== null || showWorkflows) return;
    workspace.setPrompt(pendingPrompt);
    setPendingPrompt(null);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-pane-focus="true"] .composer [data-testid="composer-input"]')?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPrompt, workspace.activeThreadId, workspace.activeProjectId, showWorkflows]);
  /** Open a conversation from anywhere, leaving the workflows page if it is on screen. */
  const openThread = (threadId: string) => {
    setWorkflowsOpen(false);
    if (threadId === workspace.activeThreadId) window.dispatchEvent(new Event("cleo:reveal-session"));
    workspace.selectThread(threadId);
  };
  useEffect(() => {
    // Tells the version switcher this program started; otherwise it rolls back to the previous one.
    if (workspace.snapshot) void window.cleoDesktop?.confirmHealthy().catch(() => {});
  }, [Boolean(workspace.snapshot)]);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [compactColumns, setCompactColumns] = useState(() => window.matchMedia("(max-width: 1010px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1010px)");
    const changed = () => setCompactColumns(media.matches);
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, []);
  // The details panel's open/closed choice is remembered (kept in the shape earlier versions wrote).
  const [savedInspectorOpen, setSavedInspectorOpen] = useState(() => {
    try { return JSON.parse(localStorage.getItem("cleo-inspector") ?? "{}")?.productivity !== false; } catch { return true; }
  });
  // An unsent draft has nothing to inspect, so it starts with the panel closed; opening it there
  // does not change the remembered choice for saved tasks.
  const drafting = Boolean(workspace.snapshot) && !workspace.activeThread;
  const [draftInspectorOpen, setDraftInspectorOpen] = useState(false);
  useEffect(() => { if (drafting) setDraftInspectorOpen(false); }, [drafting, workspace.activeProjectId]);
  const computer = useComputerState();
  const [pageGroups, setPageGroups] = useState<Record<string, string | null>>({});
  const [showingWeb, setShowingWeb] = useState(false);
  const split = workspace.tabs.panes.length > 1 || (showingWeb && !showWorkflows);
  // Opening a split gives both conversations space. Merging brings the user's
  // regular Inspector preference back, without overwriting it.
  const [splitInspector, setSplitInspector] = useState(false);
  useEffect(() => { if (!split) setSplitInspector(false); }, [split]);
  const inspectorOpen = split ? splitInspector : drafting ? draftInspectorOpen : savedInspectorOpen;
  const setInspectorOpen = (value: boolean | ((open: boolean) => boolean)) => {
    if (split) { setSplitInspector(value); return; }
    if (drafting) {
      setDraftInspectorOpen((current) => typeof value === "function" ? value(current) : value);
      return;
    }
    setSavedInspectorOpen((current) => {
      const next = typeof value === "function" ? value(current) : value;
      // Only the user's own open/close is remembered; automatic changes (compact windows) are not.
      try { localStorage.setItem("cleo-inspector", JSON.stringify({ productivity: next })); } catch { /* per-viewer convenience */ }
      return next;
    });
  };
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("changes");
  // Each conversation opens on what matters for it: its changes if it has any, otherwise its run details.
  const inspectedThreadId = workspace.activeThread?.id ?? null;
  const inspectedChanges = workspace.activeThread?.changes.length ?? 0;
  // A tab the user picked for this conversation is kept; otherwise new changes bring Changes forward.
  const tabChosenFor = useRef<string | null>(null);
  const activeRunRef = useRef<WorkflowRun | null>(null);
  const chooseInspectorTab = (tab: InspectorTab) => { tabChosenFor.current = inspectedThreadId; setInspectorTab(tab); };
  useEffect(() => {
    tabChosenFor.current = null;
    setInspectorTab(current => current === "graph" || (current === "computer" && computerRunRef.current) ? current
      // Going between a workflow's conversation and its node sessions keeps the run's graph in view.
      : current === "workflow" && activeRunRef.current ? current
      : workspace.activeThread?.changes.length ? "changes" : "details");
  }, [inspectedThreadId]);
  useEffect(() => {
    if (inspectedChanges && tabChosenFor.current !== inspectedThreadId) setInspectorTab(current => current === "details" ? "changes" : current);
  }, [inspectedChanges]);
  const [fileReveal, setFileReveal] = useState<FileReveal | null>(null);
  const [changeReveal, setChangeReveal] = useState<{ path: string; nonce: number } | null>(null);
  const previewOpenedFor = useRef<string | null>(null);
  const computerEntry = computer.state?.threads[inspectedThreadId ?? ""];
  const externalComputer = computerEntry?.mode === "user" || computerEntry?.mode === "host";
  const computerRun = (!computer.state?.browser.contexts || externalComputer) && workspace.running && workspace.activeThread?.items.some(
    item => isComputerTool(item) && item.status === "running",
  ) ? `${workspace.activeThread.id}:${workspace.activeThread.activeRunId ?? workspace.activeThread.items.filter(item => item.type === "message" && item.role === "user").at(-1)?.id}` : null;
  const computerRunRef = useRef(computerRun);
  computerRunRef.current = computerRun;
  useEffect(() => {
    if (!computerRun || previewOpenedFor.current === computerRun) return;
    let cancelled = false;
    // The shared browser opens in the workspace. External control still uses the Inspector.
    void window.cleoDesktop?.computer?.("state").then(() => {
      if (cancelled) return;
      previewOpenedFor.current = computerRun;
      setInspectorTab("computer");
      if (split) setSplitInspector(true); else setSavedInspectorOpen(true);
    }).catch(() => { /* The task timeline reports connection failures. */ });
    return () => { cancelled = true; };
  }, [computerRun]);
  const showInspector = inspectorOpen && !showWorkflows;
  // A conversation's workflow run brings its graph forward once: a run that is going opens the
  // pane beside the conversation; one that has ended takes the tab unless the user picked another.
  // A node session shows the run it belongs to: the latest copy any loaded conversation holds.
  const seenRuns = useRef(new Map<string, WorkflowRun>());
  for (const thread of workspace.snapshot?.threads ?? []) {
    for (const item of thread.items) if (item.type === "workflow") seenRuns.current.set(item.run.id, item.run);
  }
  const [selectedRun, setSelectedRun] = useState<string>();
  const latestRun = latestWorkflowRun(workspace.activeThread?.items);
  useEffect(() => { setSelectedRun(undefined); }, [workspace.activeThreadId, latestRun?.id]);
  const selectedCard = workspace.activeThread?.items.find(item => item.type === "workflow" && item.run.id === selectedRun);
  const activeRun = (selectedCard?.type === "workflow" ? selectedCard.run : latestRun)
    ?? (workspace.activeThread?.workflowSession ? seenRuns.current.get(workspace.activeThread.workflowSession.runId) ?? null : null);
  activeRunRef.current = activeRun;
  const shownRun = useRef<string | null>(null);
  useEffect(() => {
    if (!activeRun || shownRun.current === activeRun.id) return;
    if (activeRun.status !== "running" && tabChosenFor.current === inspectedThreadId) return;
    shownRun.current = activeRun.id;
    tabChosenFor.current = inspectedThreadId;
    setInspectorTab("workflow");
    if (activeRun.status === "running") (split ? setSplitInspector : setSavedInspectorOpen)(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRun?.id, activeRun?.status]);
  const sidebarHidden = sidebarCollapsed || ((compactColumns || split) && showInspector);
  const inspectorResize = useInspectorResize(String(sidebarHidden), showInspector, split);
  const [commandOpen, setCommandOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Pull requests and issues share one dialog; the entry that opened it says which list it shows.
  const githubClient = cleoClient.github;
  const [githubOpen, setGitHubOpen] = useState(false);
  const [githubKind, setGitHubKind] = useState<GitHubItemKind>("pulls");
  const openGitHub = (kind: GitHubItemKind) => { setGitHubKind(kind); setGitHubOpen(true); };
  const issueTasks = useIssueTask(githubClient, { threadId: workspace.activeThreadId, projectId: workspace.activeProjectId }, workspace.snapshot?.threads);
  const usageClient = cleoClient.usage;
  const [usageOpen, setUsageOpen] = useState(false);
  const [threadPendingDeletion, setThreadPendingDeletion] = useState<Thread | null>(null);
  const [deletingThread, setDeletingThread] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [projectPendingRemoval, setProjectPendingRemoval] = useState<Project | null>(null);
  const [removingProject, setRemovingProject] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [undoingChanges, setUndoingChanges] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    (window.cleoWindow?.theme ?? localStorage.getItem("cleo-theme")) === "dark" ? "dark" : "light",
  );
  // A launch can run without the window's saved storage (an update still holds it), so a chosen
  // theme is kept by the desktop as well (#231).
  const chooseTheme = (value: "dark" | "light") => {
    setTheme(value);
    void cleoClient.setUiTheme?.(value).catch(() => {});
  };
  const [motionEnabled, setMotionEnabled] = useState(() => localStorage.getItem("cleo-motion") !== "reduced");
  const [toast, setToast] = useState<{ message: string; tone: "success" | "error"; action?: { label: string; run: () => void } } | null>(null);
  // Review notes per conversation, kept until they are sent to the agent or discarded.
  // Review notes survive a restart on this device (they are the reviewer's drafts, not shared data).
  const [reviewComments, setReviewComments] = useState<Record<string, ReviewComment[]>>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem("cleo-review-notes") ?? "{}");
      return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, ReviewComment[]> : {};
    } catch { return {}; }
  });
  useEffect(() => {
    try {
      const kept = Object.fromEntries(Object.entries(reviewComments).filter(([, notes]) => notes.length));
      localStorage.setItem("cleo-review-notes", JSON.stringify(kept));
    } catch { /* a convenience only; notes still work for this session */ }
  }, [reviewComments]);
  // Whether the unsent draft should start in a new git worktree.
  const [isolateDraft, setIsolateDraft] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateState>({
    phase: window.cleoDesktop ? "idle" : "unsupported",
    currentVersion: "dev",
    latestVersion: null,
    downloadedBytes: 0,
    totalBytes: 0,
    error: null,
  });
  const displayedUpdateState: UpdateState = { ...updateState,
    installBlocked: workspace.anyRunning ? tr("app.wait_for_the_running_tasks_to_finish") : null,
  };
  const toastTimerRef = useRef<number | null>(null);
  // Configuration edits apply live; surface the ones that did not load or need a restart.
  const [configStatus, setConfigStatus] = useState<ConfigStatus | null>(null);
  const snapshotConfig = workspace.snapshot?.backend?.config;
  const hotReload = workspace.snapshot?.backend?.hotReload === true;
  useEffect(() => {
    setConfigStatus(snapshotConfig ?? null);
  }, [snapshotConfig?.version, snapshotConfig?.error, snapshotConfig?.restartRequired]);
  const refreshConfigStatus = () => {
    void cleoClient.getConfigStatus().then(setConfigStatus).catch(() => {});
  };
  useEffect(() => {
    if (!hotReload) return;
    // Returning to Cleo after editing a configuration file applies and checks the edit.
    const refresh = () => { if (!document.hidden) refreshConfigStatus(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [hotReload]);

  const notify = (message: string, tone: "success" | "error" = "success", action?: { label: string; run: () => void }) => {
    setToast({ message, tone, action });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    // An offer to undo stays long enough to be taken.
    toastTimerRef.current = window.setTimeout(() => setToast(null), action ? 6000 : 2600);
  };
  // A conversation brought back by "Undo" opens again once the refreshed list holds it.
  const [reopenThreadId, setReopenThreadId] = useState<string | null>(null);
  useEffect(() => {
    if (!reopenThreadId || !workspace.snapshot?.threads.some(thread => thread.id === reopenThreadId)) return;
    setReopenThreadId(null);
    openThread(reopenThreadId);
  }, [reopenThreadId, workspace.snapshot]);
  const failed = (error: unknown) => notify(error instanceof Error ? error.message : tr("app.operation_failed"), "error");
  /** Archive a conversation or project: it leaves the sidebar at once, and the notice can bring it back. */
  const archive = (kind: "project" | "thread", id: string, title: string) => {
    const wasOpen = kind === "thread" ? workspace.activeThreadId === id : workspace.activeProjectId === id;
    const done = kind === "thread" ? workspace.archiveThread(id) : workspace.archiveProject(id);
    void done.then(() => notify(tr("sidebar.archived_value", { p0: title }), "success", {
      label: tr("sidebar.undo"),
      run: () => {
        setToast(null);
        void (kind === "thread" ? workspace.unarchiveThread(id) : workspace.unarchiveProject(id))
          .then(() => { if (wasOpen && kind === "thread") setReopenThreadId(id); })
          .catch(failed);
      },
    })).catch(failed);
  };


  // Finished replies the user has not opened yet show as a count on the app icon.
  useEffect(() => {
    const count = workspace.unreadThreadIds.length;
    window.cleoWindow?.setBadge?.(count, count ? renderBadge(count) : null);
  }, [workspace.unreadThreadIds]);
  // A system notification when a task you are not looking at finishes or starts waiting on you.
  const [notificationsOn, setNotificationsOn] = useState(() => {
    try { return localStorage.getItem("cleo-notify") !== "off"; } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem("cleo-notify", notificationsOn ? "on" : "off"); } catch { /* per-viewer convenience */ }
  }, [notificationsOn]);
  const threadStates = useRef(new Map<string, string>());
  useEffect(() => {
    for (const thread of workspace.snapshot?.threads ?? []) {
      const state = thread.waitingFor ? `waiting:${thread.waitingFor}` : thread.status;
      const before = threadStates.current.get(thread.id);
      threadStates.current.set(thread.id, state);
      if (before !== "running" || state === "running" || !notificationsOn || typeof Notification === "undefined") continue;
      const watching = !document.hidden && document.hasFocus() && workspace.tabs.panes.some(p => p.selected === thread.id);
      if (watching) continue;
      const body = state === "waiting:approval" ? tr("notify.needs_approval") : state === "waiting:question" ? tr("notify.needs_answer")
        : state === "attention" ? tr("notify.needs_attention") : tr("notify.finished");
      const show = () => {
        const notice = new Notification(thread.title, { body, tag: `cleo-${thread.id}` });
        notice.onclick = () => { window.focus(); setWorkflowsOpen(false); workspaceRef.current.selectThread(thread.id); };
      };
      if (Notification.permission === "granted") show();
      else if (Notification.permission === "default") void Notification.requestPermission().then(result => { if (result === "granted") show(); });
    }
  }, [workspace.snapshot?.threads, notificationsOn]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("cleo-theme", theme);
    window.cleoWindow?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    // Hand a theme chosen in an earlier version, kept only by the window, to the desktop once.
    const kept = localStorage.getItem("cleo-theme");
    if (!window.cleoWindow?.theme && (kept === "dark" || kept === "light")) void cleoClient.setUiTheme?.(kept).catch(() => {});
  }, []);

  useEffect(() => {
    const motion = motionEnabled ? "full" : "reduced";
    document.documentElement.dataset.motion = motion;
    localStorage.setItem("cleo-motion", motion);
  }, [motionEnabled]);

  useEffect(() => {
    // Start compact windows with space for the conversation, but let an opened
    // inspector stay available when resizing the window or dragging its boundary.
    if (window.matchMedia("(max-width: 1180px)").matches)
      setSavedInspectorOpen(false);
  }, []);

  useEffect(() => {
    const desktop = window.cleoDesktop;
    if (!desktop) return;
    let active = true;
    void desktop.getUpdateState().then((state) => {
      if (active) setUpdateState(state);
    });
    const unsubscribe = desktop.onUpdateState((state) => {
      if (active) setUpdateState(state);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const runUpdateAction = (action: "download" | "install") => {
    const desktop = window.cleoDesktop;
    if (!desktop) return;
    const operation: Promise<UpdateState | boolean> = action === "download"
      ? desktop.downloadUpdate() : desktop.installUpdate();
    void operation
      .then((result) => {
        if (typeof result !== "boolean" && result.phase === "error") {
          notify(result.error || tr("app.update_failed"), "error");
        }
      })
      .catch((error: unknown) => {
        notify(error instanceof Error ? error.message : tr("app.update_failed"), "error");
      });
  };

  const toggleSidebar = () => {
    if ((compactColumns || split) && showInspector) { setInspectorOpen(false); setSidebarCollapsed(false); }
    else setSidebarCollapsed(collapsed => !collapsed);
  };
  /** Cycle open conversations, falling back to the sidebar order with a single tab. */
  const cycleThread = (step: number) => {
    const open = workspace.tabs.panes.flatMap(p => p.ids).filter(Boolean);
    const ids = open.length > 1 ? open : (workspace.snapshot?.threads ?? []).map(thread => thread.id);
    if (!ids.length) return;
    const index = ids.indexOf(workspace.activeThreadId ?? "");
    const next = ids[(index + step + ids.length) % ids.length] ?? ids[0];
    openThread(next);
  };
  const openComposerMenu = (selector: string) => {
    const trigger = document.querySelector<HTMLButtonElement>(`[data-pane-focus="true"] .composer ${selector}`);
    if (!trigger) { notify(tr("app.open_a_task_first"), "error"); return; }
    if (trigger.disabled) return;
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
  };
  const focusComposer = () => {
    const input = document.querySelector<HTMLTextAreaElement>('[data-pane-focus="true"] .composer [data-testid="composer-input"]');
    if (!input) { notify(tr("app.open_a_task_first"), "error"); return; }
    input.focus();
  };
  // The global shortcuts always call this render's handlers, so they never act on a stale view.
  const shortcuts = useRef<Record<string, () => void>>({});
  shortcuts.current = {
    palette: () => setCommandOpen((open) => !open),
    task: newTask,
    sidebar: toggleSidebar,
    details: () => setInspectorOpen((open) => !open),
    settings: () => setSettingsOpen(true),
    next: () => cycleThread(1),
    previous: () => cycleThread(-1),
    shortcuts: () => setShortcutsOpen(true),
    // The composer's own menus, from anywhere: model and effort, then file access and approval. Where
    // no composer is on screen (settings) the shortcut says so instead of doing nothing.
    model: () => openComposerMenu('[data-testid="runtime-selector"]'),
    access: () => openComposerMenu('[data-testid="permission-selector"]'),
    composer: focusComposer,
  };
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLocaleLowerCase();
      const action = key === "k" && !event.shiftKey ? "palette"
        : key === "/" && !event.shiftKey ? "shortcuts"
        : key === "n" && !event.shiftKey ? "task"
        : key === "b" && !event.shiftKey ? "sidebar"
        : key === "d" && event.shiftKey ? "details"
        : key === "m" && event.shiftKey ? "model"
        : key === "a" && event.shiftKey ? "access"
        : key === "l" && !event.shiftKey ? "composer"
        : key === "," && !event.shiftKey ? "settings"
        : key === "tab" ? (event.shiftKey ? "previous" : "next") : null;
      if (!action) return;
      event.preventDefault();
      shortcuts.current[action]?.();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const showInspectorTab = (tab: InspectorTab) => {
    chooseInspectorTab(tab);
    setInspectorOpen(true);
  };
  /** Revert the latest reply's file changes after confirmation; changes that predate it stay. */
  const undoLatestTurn = (target: typeof workspace.panes[number]) => {
    if (!target.activeProject?.branch) {
      notify(tr("app.the_working_directory_is_not_a_git_repository_so_changes_cannot_be_reverted"), "error");
      return;
    }
    if (!window.confirm(tr("app.revert_the_file_changes_made_by_the_latest_reply_while_preserving_changes_that_existe"))) return;
    setUndoingChanges(true);
    void target.undoChanges()
      .then((result) => {
        notify(result.restoredFiles > 0
          ? tr("app.reverted_this_reply_s_changes_to_value_files", { p0: result.restoredFiles })
          : tr("app.the_latest_reply_made_no_file_changes"));
      })
      .catch((error: unknown) => {
        notify(error instanceof Error ? error.message : tr("app.could_not_revert_git_changes"), "error");
      })
      .finally(() => setUndoingChanges(false));
  };

  const commandActions = useMemo<CommandAction[]>(
    () => [
      {
        id: "new",
        label: tr("app.new_task"),
        hint: tr("app.create_a_task_in_the_current_project"),
        icon: commandIcons.plus,
        shortcut: `${modifierKey} N`,
        run: newTask,
      },
      {
        id: "workspace",
        label: tr("app.add_project"),
        hint: tr("app.choose_a_local_folder_tasks_run_in_that_directory"),
        icon: commandIcons.folder,
        run: () => void workspace.chooseWorkspace().catch((error: unknown) => notify(error instanceof Error ? error.message : tr("app.could_not_open_the_working_directory"), "error")),
      },
      ...(workflowClient ? [{
        id: "workflows",
        label: tr("workflows.open"),
        hint: tr("workflows.open_hint"),
        icon: commandIcons.workflow,
        run: () => setWorkflowsOpen(true),
      }] : []),
      {
        id: "inspector",
        label: inspectorOpen ? tr("app.close_inspector") : tr("app.open_inspector"),
        hint: tr("app.view_file_changes_context_and_execution_output"),
        icon: commandIcons.inspector,
        shortcut: `${modifierKey} Shift D`,
        run: () => setInspectorOpen((open) => !open),
      },
      {
        id: "focus-composer",
        label: tr("app.focus_composer"),
        hint: tr("app.focus_composer_hint"),
        icon: commandIcons.keyboard,
        shortcut: `${modifierKey} L`,
        // After the palette closes, so its own focus restore does not take the cursor back.
        run: () => requestAnimationFrame(focusComposer),
      },
      {
        id: "show-changes",
        label: tr("app.show_changes_tab"),
        hint: tr("app.show_changes_tab_hint"),
        icon: commandIcons.inspector,
        run: () => showInspectorTab("changes"),
      },
      ...(window.cleoDesktop?.files ? [{
        id: "show-files",
        label: tr("app.show_files_tab"),
        hint: tr("app.show_files_tab_hint"),
        icon: commandIcons.folder,
        run: () => showInspectorTab("files"),
      }] : []),
      {
        id: "model-menu",
        label: tr("shortcuts.model_menu"),
        hint: tr("app.composer_menu_hint"),
        icon: commandIcons.settings,
        shortcut: `${modifierKey} Shift M`,
        run: () => requestAnimationFrame(() => openComposerMenu('[data-testid="runtime-selector"]')),
      },
      {
        id: "access-menu",
        label: tr("shortcuts.access_menu"),
        hint: tr("app.composer_menu_hint"),
        icon: commandIcons.settings,
        shortcut: `${modifierKey} Shift A`,
        run: () => requestAnimationFrame(() => openComposerMenu('[data-testid="permission-selector"]')),
      },
      {
        id: "sidebar",
        label: sidebarHidden ? tr("conversation.expand_sidebar") : tr("conversation.collapse_sidebar"),
        hint: tr("app.toggle_sidebar_hint"),
        icon: commandIcons.sidebar,
        shortcut: `${modifierKey} B`,
        run: toggleSidebar,
      },
      {
        id: "theme",
        label: theme === "dark" ? tr("app.switch_to_light_theme") : tr("app.switch_to_dark_theme"),
        hint: tr("overlays.appearance"),
        icon: theme === "dark" ? commandIcons.light : commandIcons.dark,
        run: () => chooseTheme(theme === "dark" ? "light" : "dark"),
      },
      {
        id: "next-thread",
        label: tr("app.next_conversation"),
        hint: tr("app.switch_conversation_hint"),
        icon: commandIcons.next,
        shortcut: `${modifierKey} Tab`,
        run: () => cycleThread(1),
      },
      {
        id: "notifications",
        label: notificationsOn ? tr("app.turn_off_notifications") : tr("app.turn_on_notifications"),
        hint: tr("app.notifications_hint"),
        icon: commandIcons.bell,
        run: () => setNotificationsOn((value) => !value),
      },
      {
        id: "settings",
        label: tr("app.open_settings"),
        hint: tr("app.change_appearance_models_and_data_settings"),
        icon: commandIcons.settings,
        shortcut: `${modifierKey} ,`,
        run: () => setSettingsOpen(true),
      },
      ...(githubClient ? [
        { id: "pull-requests", label: "Pull requests", hint: tr("github.pull_requests_hint"), icon: commandIcons.pulls, run: () => openGitHub("pulls") },
        { id: "issues", label: "Issues", hint: tr("github.issues_hint"), icon: commandIcons.issues, run: () => openGitHub("issues") },
      ] : []),
      ...(usageClient ? [
        { id: "usage", label: tr("contextmeter.usage"), hint: tr("usage.hint"), icon: commandIcons.usage, run: () => setUsageOpen(true) },
      ] : []),
      {
        id: "shortcuts",
        label: tr("shortcuts.title"),
        hint: tr("app.keyboard_shortcuts_hint"),
        icon: commandIcons.keyboard,
        shortcut: `${modifierKey} /`,
        run: () => setShortcutsOpen(true),
      },
    ],
    [inspectorOpen, sidebarHidden, theme, workspace, notificationsOn, language],
  );
  // Every conversation is reachable from the palette by name, newest first.
  const threadCommands = useMemo<CommandAction[]>(() => {
    const snapshot = workspace.snapshot;
    if (!snapshot) return [];
    // A workflow node's session is reached from its run or under its conversation, not by name:
    // "规划者 · 第 2 轮" says nothing without the workflow it belongs to.
    return snapshot.threads.filter(thread => !thread.workflowSession).map(thread => {
      const project = snapshot.projects.find(item => item.id === thread.projectId);
      return {
        id: `thread-${thread.id}`,
        label: thread.title,
        hint: thread.summary,
        detail: [projectLabel(project), harnessLabel(thread.runtime)].filter(Boolean).join(" · "),
        icon: commandIcons.code,
        run: () => openThread(thread.id),
      };
    });
  }, [workspace.snapshot?.threads, workspace.snapshot?.projects, workspace.selectThread, language]);

  // Recorded once per launch, when the workspace and its composer are on screen (#183).
  const inputReported = useRef(false);
  useEffect(() => {
    if (!workspace.snapshot || inputReported.current) return;
    inputReported.current = true;
    requestAnimationFrame(() => void window.cleoDesktop?.startup?.("input-ready").catch(() => {}));
  }, [workspace.snapshot]);

  const left = workspace.panes[0];
  const right = workspace.panes[1];
  const showingDetails = inspectorOpen && inspectorTab === "details";
  const boards = [
    useSubtaskBoard(left.activeThread, workspace.snapshot?.threads ?? [], left.running, showingDetails && workspace.tabs.focus === 0),
    useSubtaskBoard(right?.activeThread ?? null, workspace.snapshot?.threads ?? [], Boolean(right?.running), showingDetails && workspace.tabs.focus === 1),
  ];
  const board = boards[workspace.tabs.focus];
  if (!workspace.snapshot) return <><DependencySetup /><LoadingScreen error={workspace.loadingError} onRetry={workspace.retryLoading} /></>;

  const activeRuntime = workspace.activeThreadRuntime ?? workspace.draftRuntime;
  const conversationThread = workspace.activeThread;
  const conversationProject: Project | null = workspace.activeProject;
  // Git actions and worktrees are offered for development tasks in a real repository folder.
  const gitProject = Boolean(conversationProject && !conversationProject.managed && conversationProject.branch);
  // Review notes belong to a task in one repository and on one branch: a task moved elsewhere, or a
  // checkout switched to another branch, does not show them on unrelated code (they come back).
  // When git reports another branch than the workspace's record (a checkout switched outside Cleo),
  // notes wait until the workspace has caught up: none shown, sent or added on the wrong branch.
  const liveBranch = conversationProject ? workspace.liveBranches[conversationProject.id] : undefined;
  const branchSettled = liveBranch === undefined || liveBranch === projectBranchName(conversationProject?.branch);
  const threadComments = conversationThread && branchSettled ? (reviewComments[conversationThread.id] ?? [])
    .filter((comment) => (!comment.repository || comment.repository === conversationProject?.path)
      && (!comment.branch || comment.branch === conversationProject?.branch)) : [];
  // While they wait, the Changes tab says why the notes are gone and offers to check again.
  const branchHold: BranchHold | undefined = conversationThread && gitProject && !branchSettled ? {
    live: liveBranch ?? null,
    recorded: projectBranchName(conversationProject?.branch),
    kept: (reviewComments[conversationThread.id] ?? []).filter((comment) => !comment.repository || comment.repository === conversationProject?.path).length,
    onRetry: workspace.recheckBranch,
  } : undefined;
  const updateThreadComments = (update: (comments: ReviewComment[]) => ReviewComment[]) => {
    if (!conversationThread) return;
    const threadId = conversationThread.id;
    setReviewComments((current) => ({ ...current, [threadId]: update(current[threadId] ?? []) }));
  };
  /** Send the review notes to the agent as one message (queued if a turn is running); the draft is kept. */
  const sendReviewComments = () => {
    if (!threadComments.length || !conversationThread) return;
    // A running delegated subtask belongs to its parent's run: notes wait, like its composer does.
    if (conversationThread.routingTaskId && conversationThread.status === "running" && !workspace.running) {
      notify(tr("conversation.subtask_runs_in_parent"), "error");
      return;
    }
    const sent = threadComments;
    // Notes written on an earlier version of the change say so in the message.
    const text = reviewCommentsPrompt(sent, (comment) =>
      noteVersion(comment, conversationThread.changes.find((file) => file.path === comment.path)?.diff));
    // The composer's own draft and attachments stay where they are; the notes are cleared only
    // once the message is accepted, so a failed send leaves them to retry.
    const threadId = conversationThread.id;
    const clearSent = (accepted: boolean) => {
      if (accepted) setReviewComments((current) => ({ ...current,
        [threadId]: (current[threadId] ?? []).filter(comment => !sent.some(item => item.id === comment.id)) }));
      else notify(tr("review.comments_not_sent"), "error");
    };
    if (workspace.running) clearSent(workspace.queueMessage(text, { fromDraft: false }));
    else void workspace.sendPrompt(text, conversationThread, { preserveDraft: true }).then(clearSent, () => clearSent(false));
  };
  const selectedRuntimeModel = workspace.productivityModels[activeRuntime.provider]?.models.find(
    (model) => model.id === activeRuntime.model,
  );
  const supportedEfforts = selectedRuntimeModel?.supportedEfforts ?? [];
  const settingsRuntime = activeRuntime.effort || !selectedRuntimeModel?.defaultEffort
    ? activeRuntime
    : { ...activeRuntime, effort: selectedRuntimeModel.defaultEffort };
  const root = workspace;
  const snapshot = workspace.snapshot;
  const renderPane = (index: number) => {
    const workspace = { ...root, ...root.panes[index], snapshot };
    const focused = index === root.tabs.focus;
    const conversationThread = workspace.activeThread;
    const conversationProject = workspace.activeProject;
    const activeRuntime = workspace.activeThreadRuntime ?? workspace.draftRuntime;
    const drafting = !conversationThread;
    const gitProject = Boolean(conversationProject && !conversationProject.managed && conversationProject.branch);
    const board = boards[index];
    let composerBlocked: string | null = workspace.harnessSwitchStatus || null;
    if (!composerBlocked && updateState.blocksTasks) composerBlocked = tr("app.wait_for_the_current_version_operation_to_finish");
    if (!composerBlocked && workspace.startingRun) composerBlocked = tr("app.submitting_please_wait");
    if (!composerBlocked && drafting && workspace.creatingWorktree) composerBlocked = tr("sourcecontrol.creating_worktree");
    // A delegated subtask that is running belongs to its parent's run: it is stopped or continued
    // from the parent, so its own composer waits instead of starting a second, unrelated run.
    if (!composerBlocked && conversationThread?.routingTaskId && conversationThread.status === "running" && !workspace.running) {
      composerBlocked = tr("conversation.subtask_runs_in_parent");
    }
    return (
      <Conversation
        prompt={workspace.prompt}
        skills={workspace.skills}
        onPromptChange={workspace.setPrompt}
        sendError={workspace.sendError}
        harnessSwitchStatus={workspace.harnessSwitchStatus}
        pendingHarnessSwitch={workspace.pendingHarnessSwitch}
        sendBlocked={composerBlocked}
        checkout={gitProject && conversationProject ? {
          run: workspace.runSourceControl,
          switchWorktree: async path => {
            await workspace.switchWorktree(path);
            if (drafting) setIsolateDraft(false);
          },
          locked: Boolean(conversationThread?.workflowSession || conversationThread?.routingTaskId
            || conversationThread?.backgroundRunId || workspace.creatingWorktree),
          checkoutBusy: workspace.checkoutBusy(conversationProject.id),
          branch: workspace.liveBranches[conversationProject.id] === undefined
            ? projectBranchName(conversationProject.branch) : workspace.liveBranches[conversationProject.id],
        } : undefined}
        onRename={workspace.renameThread}
        onMoveToProject={conversationThread ? async (projectId) => {
          const target = workspace.snapshot?.projects.find((project) => project.id === projectId);
          await workspace.moveThread(conversationThread.id, projectId);
          notify(tr("app.conversation_moved_to_value", { p0: target ? projectLabel(target) : projectId }));
        } : undefined}
        thread={conversationThread}
        project={conversationProject}
        projects={workspace.snapshot.projects}
        activeProjectId={workspace.activeProjectId}
        onSelectProject={workspace.retargetDraft}
        onChooseWorkspace={() => void workspace.chooseWorkspace().catch((error: unknown) => notify(error instanceof Error ? error.message : tr("app.could_not_open_the_working_directory"), "error"))}
        choosingWorkspace={workspace.choosingWorkspace}
        runtime={activeRuntime}
        runtimeCatalog={workspace.runtimeCatalog}
        productivityModels={workspace.productivityModels}
        runtimeModelsLoading={workspace.runtimeModelsLoading}
        runtimeModelsError={workspace.runtimeModelsError}
        running={workspace.running || Boolean(conversationThread?.workflowSession && conversationThread.status === "running")}
        waitingForAnswer={Boolean(workspace.questions.current)}
        undoing={undoingChanges}
        sidebarCollapsed={sidebarHidden}
        inspectorOpen={showInspector}
        onToggleSidebar={toggleSidebar}
        onOpenSettings={() => setSettingsOpen(true)}
        onToggleInspector={() => setInspectorOpen((open) => !open)}
        onOpenCommand={() => setCommandOpen(true)}
        onSend={(prompt, onSubmitted) => void (workspace.running ? (workspace.queueMessage(prompt) && onSubmitted?.())
          : (issueTasks.sending(prompt), drafting && isolateDraft && gitProject) ? workspace.sendInWorktree(prompt).then((sent) => {
            // The worktree choice belongs to this one draft; the next new task starts in the folder again.
            if (sent) { setIsolateDraft(false); onSubmitted?.(); }
          }).catch((error: unknown) => {
            notify(error instanceof Error ? error.message : tr("app.operation_failed"), "error");
          })
          : workspace.sendPrompt(prompt, undefined, { onSubmitted }))}
        worktree={drafting && gitProject
          ? { enabled: isolateDraft, onToggle: () => setIsolateDraft((value) => !value) } : undefined}
        onListFiles={gitProject
          ? () => workspace.runSourceControl<RepositoryFiles>("listFiles").then((result) => result.files) : undefined}
        onSteerDraft={(text) => void workspace.steerDraft(text)}
        board={board}
        // A workflow node's session is driven by the workflow: it is read, and shows as at work while its node runs.
        readOnly={Boolean(conversationThread?.workflowSession)}
        parentThread={conversationThread?.parentId && (conversationThread.routingTaskId || conversationThread.workflowSession)
          ? workspace.snapshot.threads.find((thread) => thread.id === conversationThread.parentId) ?? null : null}
        onOpenThread={(threadId) => workspace.selectThread(threadId)}
        changesVisible={focused && showInspector && inspectorTab === "changes"}
        queuedMessages={workspace.queuedMessages}
        onSteerQueued={id => void workspace.steerQueued(id)}
        onSendQueued={workspace.sendQueued}
        onEditQueued={workspace.editQueued}
        onRemoveQueued={workspace.removeQueued}
        onEditMessage={workspace.editMessage}
        onRetrySteer={receipt => void workspace.retrySteer(receipt)}
        onRestoreSteer={workspace.restoreSteer}
        steeringBusy={workspace.steeringBusy}
        onCancel={workspace.cancelRun}
        onCancelBackground={workspace.cancelBackground}
        onUndo={() => undoLatestTurn(workspace)}
        onLoadProductivityModels={(provider, refresh, background) => workspace.loadProductivityModels(
          provider, conversationProject?.path, refresh, background,
        )}
        onSelectProductivityRuntime={(provider, model) => {
          void workspace.selectProductivityRuntime(provider, model);
        }}
        onEffortChange={(effort) => workspace.updateRuntime({ effort })}
        onServiceTierChange={(serviceTier) => workspace.updateRuntime({ serviceTier })}
        onPermissionChange={workspace.activeThread?.id ? (update) => workspace.updatePermissions(workspace.activeThread!.id, update)
          : workspace.setDraftPermissions}
        attachments={workspace.attachments}
        onPickAttachments={workspace.pickAttachments}
        onPrepareAttachments={workspace.prepareAttachments}
        onRemoveAttachment={workspace.removeAttachment}
        onShowContext={() => showInspectorTab("details")}
        onShowChanges={() => showInspectorTab("changes")}
        onShowChangeFile={(path) => { setChangeReveal({ path, nonce: Date.now() }); showInspectorTab("changes"); }}
        onRevealPath={(path) => void workspace.revealPath(path)}
        onOpenPath={(href, workspacePath) => {
          void (async () => {
            // Files inside the task workspace open in the Files sidebar; others use the system app.
            const located = workspacePath && window.cleoDesktop?.files
              ? await window.cleoDesktop.files<{ path: string; line: number | null } | null>("locate", { root: workspacePath, href }).catch(() => null)
              : null;
            if (located) {
              if (workspaceRef.current.activeThreadId !== conversationThread?.id) return;
              setFileReveal({ ...located, nonce: Date.now() });
              setInspectorTab("files");
              setInspectorOpen(true);
              return;
            }
            await workspace.openLocalPath(href, workspacePath);
          })().catch((error: unknown) => {
            notify(error instanceof Error ? error.message : tr("app.could_not_open_the_local_file"), "error");
          });
        }}
        onLinkMenu={workspace.showLinkMenu && ((href, workspacePath) => void workspace.showLinkMenu!(href, workspacePath)
          .catch((error: unknown) => notify(error instanceof Error ? error.message : tr("app.could_not_open_the_local_file"), "error")))}
        onThreadCommand={(command) => void workspace.sendPrompt(command, undefined, { preserveDraft: true })}
        commands={workspace.snapshot.backend?.commands.productivity ?? []}
        workflows={workflowChoices}
        onShowWorkflow={id => { setSelectedRun(id); showInspectorTab("workflow"); }}
        onOpenWorkflow={workflowClient ? openWorkflow : undefined}
        history={workspace.history}
        questionUI={<QuestionDialog questions={workspace.questions} />}
        approvalRequest={workspace.activeApproval}
        approvalPending={workspace.approvalPendingId !== null}
        approvalError={workspace.approvalError}
        onResolveApproval={(decision) => void workspace.resolveApproval(decision)}
      />
    );
  };
  const appClasses = [
    "app-shell",
    split && !showWorkflows ? "split-open" : "",
    sidebarHidden ? "sidebar-collapsed" : "",
    showInspector ? "inspector-open" : "inspector-closed",
    inspectorResize.dragging ? "inspector-resizing" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div ref={inspectorResize.setShell} className={appClasses} style={inspectorResize.style} data-theme={theme}>
      <TitleBar />
      {workspace.loadingError && <div className="workspace-error" role="alert">
        <span>{workspace.loadingError}</span><button onClick={workspace.retryLoading}>{tr("app.retry")}</button>
        <button onClick={workspace.clearLoadingError}>{tr("app.close")}</button>
      </div>}
      <DependencySetup />
      <ThreadSidebar
        view={showWorkflows ? "workflows" : "tasks"}
        projects={workspace.snapshot.projects}
        threads={workspace.snapshot.threads}
        activeProjectId={workspace.activeProjectId}
        activeThreadId={workspace.activeThreadId}
        onStartThread={newTask}
        onRemoveProject={project => { setRemoveError(null); setProjectPendingRemoval(project); }}
        onRemoveWorktree={project => {
          if (!window.confirm(tr("sidebar.remove_worktree_confirm", { p0: project.branch ?? project.name }))) return;
          void workspace.removeWorktreeProject(project).then(() => notify(tr("sidebar.worktree_removed")))
            .catch((error: unknown) => {
              // git refuses a worktree with uncommitted work; a second, explicit confirmation discards it.
              const message = error instanceof Error ? error.message : tr("app.operation_failed");
              if (!(project.dirtyFiles ?? 0) && !/modified|untracked|uncommitted|contains/i.test(message)) { notify(message, "error"); return; }
              if (!window.confirm(tr("sidebar.remove_dirty_worktree_confirm", { p0: project.branch ?? project.name }))) return;
              void workspace.removeWorktreeProject(project, true).then(() => notify(tr("sidebar.worktree_removed")))
                .catch((forced: unknown) => notify(forced instanceof Error ? forced.message : tr("app.operation_failed"), "error"));
            });
        }}
        visibleSessions={split && !showWorkflows ? workspace.tabs.panes.map(p => p.selected) : []}
        onSelectThread={openThread}
        onDeleteThread={thread => { setDeleteError(null); setThreadPendingDeletion(thread); }}
        onArchiveThread={thread => archive("thread", thread.id, thread.title)}
        onArchiveProject={project => archive("project", project.id, projectLabel(project))}
        onCreateThread={() => newTask()}
        onOpenSearch={() => setCommandOpen(true)}
        onOpenWorkflows={workflowClient ? () => setWorkflowsOpen(true) : undefined}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenGitHub={githubClient ? openGitHub : undefined}
        onOpenUsage={usageClient ? () => setUsageOpen(true) : undefined}
        backendMode={workspace.snapshot.backend?.mode ?? "mock"}
        unreadThreadIds={workspace.unreadThreadIds}
      />
      {showWorkflows && workflowClient ? (
        <WorkflowView
          onOpenThread={openThread}
          client={workflowClient}
          projects={workspace.snapshot.projects}
          activeProjectId={workspace.activeProjectId}
          onLearn={(projectId, ids, intent) => {
            newTask(projectId);
            setExamples({ projectId, prompt: `${CREATE_WORKFLOW_SKILL} @examples ${ids.join(",")} ${intent}`.trim() });
          }}
          screen={workflowScreen}
          onScreenChange={setWorkflowScreen}
          onRun={(definition) => runWorkflow(definition.id)}
          onAsk={askForWorkflow}
          onLibraryChange={refreshWorkflowChoices}
          onNotify={notify}
        />
      ) : (
        <SessionDeck tabs={workspace.tabs} onChange={workspace.changeTabs} onNew={workspace.createThread}
          assignments={pageGroups} setAssignments={setPageGroups}
          pullRequests={workspace.tabPullRequests} computer={computer} onWeb={setShowingWeb}
          threads={workspace.snapshot.threads} projects={workspace.snapshot.projects}
          unread={workspace.unreadThreadIds} renderPane={renderPane} />
      )}
      {showInspector ? (
        <Inspector
          groups={board.groups}
          onKeepVariant={workflowClient ? openWorkflow : undefined}
          onSwarmModeChange={async routingMode => workspace.updateRuntime({ routingMode })}
          onWorkflowCommand={command => workspace.sendPrompt(command, undefined, { preserveDraft: true, attachments: [] })}
          running={workspace.running}
          onStop={() => void workspace.cancelRun()}
          resizeHandle={<div className="inspector-resize-handle" {...inspectorResize.handleProps} />}
          wide={inspectorResize.wide}
          onToggleWide={inspectorResize.toggleWide}
          // The snapshot copy carries waitingFor, so the details header can say "waiting" rather than "running".
          thread={workspace.snapshot.threads.find((thread) => thread.id === conversationThread?.id) ?? conversationThread}
          workflowRun={activeRun}
          onOpenThread={openThread}
          project={conversationProject}
          runtime={activeRuntime}
          activeTab={inspectorTab}
          onTabChange={chooseInspectorTab}
          onClose={() => setInspectorOpen(false)}
          onNotify={notify}
          onCopyText={(value) => void workspace.copyText(value)}
          onRevealPath={(value) => void workspace.revealPath(value)}
          fileReveal={fileReveal}
          changeReveal={changeReveal}
          onOpenExternalPath={(path) => void workspace.openLocalPath(path, conversationProject?.path ?? "").catch((error: unknown) => {
            notify(error instanceof Error ? error.message : tr("app.could_not_open_the_local_file"), "error");
          })}
          onOpenFile={path => {
            const cwd = conversationThread?.cwd || conversationProject?.path;
            if (!cwd || !conversationThread) return;
            const threadId = conversationThread.id;
            void changeRoot(cwd).then(root => {
              if (workspaceRef.current.activeThreadId !== threadId) return;
              setFileReveal({ path, line: null, nonce: Date.now(), checkout: { threadId, cwd, root } });
              setInspectorTab("files");
            }).catch(() => notify(tr("app.could_not_open_the_local_file"), "error"));
          }}
          onUndo={conversationThread?.space === "productivity" && conversationThread.canUndo ? () => undoLatestTurn(workspace) : undefined}
          undoing={undoingChanges}
          computerAvailable={Boolean(window.cleoDesktop?.computer && (!computer.state?.browser.contexts || externalComputer))}
          sourceBusy={Boolean(conversationProject && workspace.checkoutBusy(conversationProject.id) && !workspace.running)}
          runSourceControl={gitProject && conversationThread?.space === "productivity" ? workspace.runSourceControl : undefined}
          reviewComments={threadComments}
          branchHold={branchHold}
          onAddReviewComment={conversationThread && branchSettled ? (comment) => updateThreadComments((comments) => [...comments,
            { ...comment, id: crypto.randomUUID(), repository: conversationProject?.path ?? "", branch: conversationProject?.branch ?? "" }]) : undefined}
          onRemoveReviewComment={(id) => updateThreadComments((comments) => comments.filter((comment) => comment.id !== id))}
          onSendReviewComments={sendReviewComments}
          // Only the notes on screen: notes kept for another branch or folder of this task stay.
          onClearReviewComments={() => updateThreadComments((comments) => comments.filter((comment) => !threadComments.some((shown) => shown.id === comment.id)))}
          onPermissionsChange={workspace.updatePermissions}
        />
      ) : null}
      <CommandPalette open={commandOpen} actions={commandActions} threads={threadCommands} onClose={() => setCommandOpen(false)} />
      <ShortcutsDialog open={shortcutsOpen} modifierKey={modifierKey} onClose={() => setShortcutsOpen(false)} />
      <SettingsModal
        language={language}
        onLanguageChange={changeLanguage}
        notificationsOn={notificationsOn}
        onNotificationsChange={setNotificationsOn}
        open={settingsOpen}
        theme={theme}
        motionEnabled={motionEnabled}
        onMotionChange={setMotionEnabled}
        runtime={settingsRuntime}
        runtimeCatalog={workspace.runtimeCatalog}
        runtimeThread={conversationThread}
        onPermissionsChange={workspace.updatePermissions}
        supportedEfforts={supportedEfforts}
        modelSettings={workspace.modelSettings}
        modelSettingsLoading={workspace.modelSettingsLoading}
        modelSettingsError={workspace.modelSettingsError}
        updateState={displayedUpdateState}
        onThemeChange={chooseTheme}
        onRuntimeChange={workspace.updateRuntime}
        onLoadModelSettings={workspace.loadModelSettings}
        onApplyModelSettings={workspace.applyModelSettings}
        onSwarmSettingsSaved={workspace.refreshSwarmMode}
        onCheckForUpdates={async (tag) => {
          return window.cleoDesktop?.checkForUpdates(tag);
        }}
        onDownloadUpdate={() => runUpdateAction("download")}
        onInstallUpdate={() => runUpdateAction("install")}
        onStorageInventory={window.cleoDesktop?.storageInventory ? () => window.cleoDesktop!.storageInventory!() : undefined}
        onReclaimStorage={window.cleoDesktop?.reclaimStorage ? (copies?: { id: string; instance: string }[]) => window.cleoDesktop!.reclaimStorage!(copies) : undefined}
        onReclaimStorageEntry={window.cleoDesktop?.reclaimStorageEntry ? (id: string, instance?: string | null) => window.cleoDesktop!.reclaimStorageEntry!(id, instance) : undefined}
        storageBlocked={workspace.anyRunning ? tr("app.wait_for_running_tasks_to_finish_before_reclaiming_storage") : null}
        onRevealPath={(path) => void workspace.revealPath(path)}
        onCopyConfigTemplate={(kind) => {
          void workspace.copyConfigTemplate(kind).then(() => notify(tr("app.configuration_template_copied")));
        }}
        recoverableChatBackups={workspace.snapshot.backend?.recoverableChatBackups ?? 0}
        onRestoreChatHistory={() => void workspace.restoreChatHistory().then(() => setSettingsOpen(false))
          .catch((error: unknown) => notify(error instanceof Error ? error.message : tr("app.could_not_restore_previous_chats"), "error"))}
        onResetWorkspace={() => {
          void workspace.resetWorkspace()
            .then(() => notify(tr("app.workspace_reset_to_main")))
            .catch((error) => notify(error instanceof Error ? error.message : tr("app.reset_failed_try_again"), "error"));
        }}
        archive={{
          list: workspace.listArchived,
          restore: (kind, item) => kind === "project" ? workspace.unarchiveProject(item.id) : workspace.unarchiveThread(item.id),
          remove: (kind, item) => workspace.deleteArchived(kind, item.id).then(() => {
            if (kind === "thread") setReviewComments((current) => {
              if (!(item.id in current)) return current;
              const rest = { ...current };
              delete rest[item.id];
              return rest;
            });
          }),
        }}
        onClose={() => setSettingsOpen(false)}
      />
      {githubClient ? (
        <GitHubModal
          client={githubClient}
          open={githubOpen}
          kind={githubKind}
          onKindChange={setGitHubKind}
          projects={workspace.snapshot?.projects ?? []}
          activeProjectId={workspace.activeProjectId}
          taskOf={(threadId) => {
            const thread = workspace.snapshot?.threads.find((candidate) => candidate.id === threadId);
            if (!thread) return null;
            // The same words the sidebar puts on the conversation's row.
            const { title } = thread;
            if (thread.waitingFor) return { title, tone: "attention", label: thread.waitingFor === "approval" ? tr("threadsidebar.awaiting_approval") : tr("conversation.waiting_for_an_answer") };
            if (thread.status === "running") return { title, tone: "running", label: tr("conversation.running") };
            return thread.status === "attention" ? { title, tone: "attention", label: tr("threadsidebar.needs_attention") } : { title, tone: "idle", label: "" };
          }}
          onStartTask={(projectId, prompt, issue) => {
            if (issue) issueTasks.started(issue, projectId);
            startTaskWith(prompt, projectId);
          }}
          onOpenThread={openThread}
          onClose={() => setGitHubOpen(false)}
        />
      ) : null}
      {usageClient ? (
        <UsageModal
          client={usageClient}
          open={usageOpen}
          harnesses={usageHarnesses(workspace.runtimeCatalog?.productivityProviders)}
          onLoadHarnessUsage={(provider) => cleoClient.getHarnessUsage(provider)}
          canOpenThread={(threadId) => Boolean(workspace.snapshot?.threads.some((thread) => thread.id === threadId))}
          onOpenThread={openThread}
          onClose={() => setUsageOpen(false)}
        />
      ) : null}
      <DeleteThreadDialog
        threadTitle={threadPendingDeletion?.title ?? null}
        deleting={deletingThread}
        error={deleteError}
        onCancel={() => setThreadPendingDeletion(null)}
        onConfirm={() => {
          if (!threadPendingDeletion) return;
          setDeletingThread(true);
          setDeleteError(null);
          const deletedId = threadPendingDeletion.id;
          void workspace.deleteThread(deletedId)
            .then(() => {
              // A deleted task's review notes go with it. The task list is not a complete inventory
              // (it is capped and skips unreadable records), so notes are never pruned against it.
              setReviewComments((current) => {
                if (!(deletedId in current)) return current;
                const rest = { ...current };
                delete rest[deletedId];
                return rest;
              });
              setThreadPendingDeletion(null);
              notify(tr("app.task_deleted"));
            })
            .catch((error: unknown) => {
              setDeleteError(error instanceof Error ? error.message : tr("app.could_not_delete_the_task"));
            })
            .finally(() => setDeletingThread(false));
        }}
      />
      <RemoveProjectDialog
        project={projectPendingRemoval}
        removing={removingProject}
        error={removeError}
        onCancel={() => setProjectPendingRemoval(null)}
        onConfirm={() => {
          if (!projectPendingRemoval) return;
          setRemovingProject(true);
          setRemoveError(null);
          void workspace.removeProject(projectPendingRemoval.id)
            .then(() => {
              setProjectPendingRemoval(null);
              notify(tr("app.project_removed_from_the_sidebar"));
            })
            .catch((error: unknown) => {
              setRemoveError(error instanceof Error ? error.message : tr("app.could_not_remove_the_project"));
            })
            .finally(() => setRemovingProject(false));
        }}
      />
      <ConfigNotice status={configStatus} onRecheck={refreshConfigStatus} />
      <UpdateNotice
        state={displayedUpdateState}
        onDownload={() => runUpdateAction("download")}
        onInstall={() => runUpdateAction("install")}
      />
      {toast ? <Toast message={toast.message} tone={toast.tone} action={toast.action} /> : null}
    </div>
  );
}

/** The window's drag region and brand; where the user is shows in the sidebar and the pane header. */
function TitleBar() {
  return (
    <header className="titlebar">
      <div className="titlebar-brand"><span className="mini-brand" aria-hidden="true" /><strong>Cleo</strong></div>
    </header>
  );
}
