import { DRAFT, initialTabs, selectedTab, syncTabs, type Tabs } from "./session-tabs";
import { getLanguage } from "../electron/i18n.mjs";
import { t as tr } from "../electron/i18n.mjs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { approvalOrigin, requestKey } from "./request-key";
import { cleoClient } from "./services/cleoClient";
import { createdPullUrl, notifyGraph, type GitSyncStatus } from "./git-pull-sync";
import { boundTimeline, placeLiveItem } from "./timeline-cache";
import { useTimelineHistory } from "./useTimelineHistory";
import { useQuestions } from "./useQuestions";
import type {
  SourceControlOp,
  CheckoutOptions,
  Project,
  LocalSkill,
  ApprovalDecision,
  ApprovalRequest,
  Attachment,
  ApplyModelSettings,
  CreateThreadOptions,
  ModelSettings,
  ProductivityModelCatalog,
  RuntimeCatalog,
  RuntimeProfile,
  RuntimeUpdate,
  QueuedMessage,
  ServiceTier,
  SteerReceipt,
  Thread,
  ThreadSpace,
  TimelineItem,
  WorkspaceSnapshot,
  WorkspaceSpace,
} from "./types";
import { projectsInSpace } from "./runtime-labels";
import { nextPendingSwitch, runtimeWithPendingSwitch, type PendingHarnessSwitch } from "./harness-handoff";
import { displayCommand, workflowCommand, workflowNeeds } from "./workflow-command";

function currentTime() {
  return new Date().toLocaleTimeString(getLanguage(), { hour: "2-digit", minute: "2-digit" });
}

function mergeAttachments(current: Attachment[], selected: Attachment[]) {
  const paths = new Set(current.map((attachment) => attachment.path));
  return [...current, ...selected.filter((attachment) => {
    if (paths.has(attachment.path)) return false;
    paths.add(attachment.path);
    return true;
  })];
}

function sameSteerFiles(a: Attachment[] = [], b: Attachment[] = []) {
  return a.length === b.length && a.every((file, index) => file.path === b[index].path
    && file.size === b[index].size && file.mimeType === b[index].mimeType);
}

interface ComposerDraft {
  prompt: string;
  attachments: Attachment[];
  error?: string;
}

const emptyDraft: ComposerDraft = { prompt: "", attachments: [] };

/** The development project that binds no folder; chosen when nothing else is selected. */
const GENERAL_PRODUCTIVITY_PROJECT = "productivity:general";
const LAST_PERMISSIONS_KEY = "cleo-last-permissions";
// Messages whose delivery is unknown, by task, kept across a window reload under their first
// send's id: sending one again is then still checked instead of run twice (#210).
const UNCONFIRMED_SENDS_KEY = "cleo-unconfirmed-sends";

const readUnconfirmedSends = (): Record<string, QueuedMessage[]> => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(UNCONFIRMED_SENDS_KEY) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    const queues: Record<string, QueuedMessage[]> = {};
    for (const [threadId, items] of Object.entries(saved)) {
      const kept = (Array.isArray(items) ? items : []).filter((item): item is QueuedMessage => Boolean(item)
        && typeof item.id === "string" && typeof item.text === "string" && Array.isArray(item.attachments)
        && typeof item.deliveryId === "string" && Boolean(item.deliveryId));
      if (kept.length) queues[threadId] = kept;
    }
    return queues;
  } catch { return {}; }
};

/** Purpose: Compare folder paths across separators and, on Windows drives, letter case. */
function normalizedPath(path: string) {
  const value = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return /^[a-z]:\//i.test(value) ? value.toLowerCase() : value;
}

/** The project a draft lands in when the user picks nothing: the space's general project
 * (no folder bound) whenever it is listed, otherwise the first ordinary project. */
function defaultProjectFor(projects: Parameters<typeof projectsInSpace>[0], space: ThreadSpace) {
  return projectsInSpace(projects, space)[0];
}

/** Purpose: The branch name in a project's record, as git's own branch name.
 * Input: the workspace's branch text, taken from `git status --branch` ("main", "HEAD (no branch)",
 * "No commits yet on main"). Output: the branch name, or null for a detached HEAD. */
export function projectBranchName(branch: string | null | undefined): string | null {
  if (!branch || /^HEAD(?: \(no branch\))?$/.test(branch)) return null;
  return /^(?:No commits yet|Initial commit) on (.+)$/.exec(branch)?.[1] ?? branch;
}

function withoutRun(current: Record<string, string>, id: string, token: string) {
  if (current[id] !== token) return current;
  const next = { ...current };
  delete next[id];
  return next;
}

export function useCleoWorkspace() {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  /** Threads whose latest reply finished while the user was not looking at them. */
  const [unreadThreadIds, setUnreadThreadIds] = useState<string[]>([]);
  const visibleIds = useRef<string[]>([]);
  const markThreadRead = useCallback((threadId: string | null) => {
    if (!threadId) return;
    setUnreadThreadIds(current => (current.includes(threadId) ? current.filter(id => id !== threadId) : current));
  }, []);
  /** Purpose: Count a finished reply as unread unless the user is already looking at that thread. */
  const markReplyFinished = useCallback((threadId: string) => {
    if (visibleIds.current.includes(threadId) && document.hasFocus() && !document.hidden) return;
    setUnreadThreadIds(current => (current.includes(threadId) ? current : [...current, threadId]));
  }, []);
  const [loadingError, setLoadingError] = useState<string | null>(null);
  const [bootstrapVersion, setBootstrapVersion] = useState(0);
  const [choosingWorkspace, setChoosingWorkspace] = useState(false);
  const workspacePickerOpen = useRef(false);
  const loadingRetry = useRef<(() => void) | null>(null);
  const clearLoadingError = () => { setLoadingError(null); loadingRetry.current = null; };
  const retryLoading = () => {
    const retry = loadingRetry.current;
    clearLoadingError();
    if (retry) retry(); else setBootstrapVersion(version => version + 1);
  };
  // Navigation is local to each view; the shared snapshot still owns all timelines by ID.
  // Every task is a development task; the space stays in the records the backend sends.
  const activeSpace: WorkspaceSpace = "productivity";
  const [activeProjectId, setActiveProjectId] = useState("cleo-agent");
  const [activeThreadId, setActiveThreadId] = useState<string | null>("desktop-ui");
  const [runs, setRuns] = useState<Record<string, string>>({});
  const [backgroundRuns, setBackgroundRuns] = useState<Record<string, string>>({});
  const backgroundLocks = useRef(new Map<string, string>());
  const [restoredBackgrounds, setRestoredBackgrounds] = useState<Record<string, string>>({});
  const [restoredRuns, setRestoredRuns] = useState<Record<string, string>>({});
  const [recoveryErrors, setRecoveryErrors] = useState<Record<string, string>>({});
  const runLocks = useRef(new Map<string, string>());
  const threadVersions = useRef(new Map<string, number>());
  // Per conversation: how many usage totals have been asked for or received, and the history
  // revision the last read for a watched run was made at.
  const usageReads = useRef(new Map<string, number>());
  const usageRevisions = useRef(new Map<string, string>());
  const [startingKeys, setStartingKeys] = useState<string[]>([]);
  const runningThreadIds = Object.keys({ ...backgroundRuns, ...runs });
  const anyRunning = runningThreadIds.length > 0 || startingKeys.length > 0;
  const [drafts, setDrafts] = useState<Record<string, ComposerDraft>>({});
  const [harnessSwitches, setHarnessSwitches] = useState<Record<string, string>>({});
  const harnessSwitchRef = useRef(new Set<string>());
  // A harness picked for an existing task waits here; sendPrompt hands it off with the next message.
  const [pendingSwitches, setPendingSwitches] = useState<Record<string, PendingHarnessSwitch>>({});
  const pendingSwitchesRef = useRef<Record<string, PendingHarnessSwitch>>({});
  const setPendingSwitch = (threadId: string, pending: PendingHarnessSwitch | null) => {
    const next = { ...pendingSwitchesRef.current };
    if (pending) next[threadId] = pending;
    else delete next[threadId];
    pendingSwitchesRef.current = next;
    setPendingSwitches(next);
  };
  const pendingHarnessSwitch = activeThreadId ? pendingSwitches[activeThreadId] ?? null : null;
  const [modelSettings, setModelSettings] = useState<ModelSettings | null>(null);
  const [modelSettingsLoading, setModelSettingsLoading] = useState(false);
  const [modelSettingsError, setModelSettingsError] = useState<string | null>(null);
  const [runtimeCatalog, setRuntimeCatalog] = useState<RuntimeCatalog | null>(null);
  const [productivityModels, setProductivityModels] = useState<Record<string, ProductivityModelCatalog>>({});
  const [runtimeModelsLoading, setRuntimeModelsLoading] = useState<string | null>(null);
  const [runtimeModelsError, setRuntimeModelsError] = useState<string | null>(null);
  const [draftSkills, setDraftSkills] = useState<{ key: string; skills: LocalSkill[] } | null>(null);
  const modelRequestRef = useRef(0);
  const modelCacheRef = useRef(new Map<string, ProductivityModelCatalog>());
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [approvalPending, setApprovalPending] = useState<string[]>([]);
  const approvalSending = useRef(new Set<string>());
  const [approvalErrors, setApprovalErrors] = useState<Record<string, string>>({});
  const approvalVersions = useRef(new Map<string, number>());
  const [draftProvider, setDraftProvider] = useState("");
  const [draftModel, setDraftModel] = useState("");
  const [draftEffort, setDraftEffort] = useState<RuntimeProfile["effort"]>(null);
  const [draftServiceTier, setDraftServiceTier] = useState<ServiceTier>("default");
  // The permission preset picked for a draft, kept per provider so switching harness resets it.
  const [draftPermissions, setDraftPermissionsState] = useState<{
    provider: string; access?: string; approval?: string;
  } | null>(null);
  // The permissions last chosen or started with, per harness: the default of the next new task.
  const [lastPermissions, setLastPermissions] = useState<Record<string, { access?: string; approval?: string }>>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(LAST_PERMISSIONS_KEY) ?? "{}");
      return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, { access?: string; approval?: string }> : {};
    } catch { return {}; }
  });
  const rememberPermissions = (provider: string | undefined, access?: string | null, approval?: string | null) => {
    if (!provider || (!access && !approval)) return;
    setLastPermissions(current => {
      const next = { ...current, [provider]: { ...current[provider], ...(access ? { access } : {}), ...(approval ? { approval } : {}) } };
      try { localStorage.setItem(LAST_PERMISSIONS_KEY, JSON.stringify(next)); } catch { /* per-viewer convenience */ }
      return next;
    });
  };
  const cancellingRuns = useRef(new Set<string>());
  const steeringRequests = useRef(new Map<string, { id: string; runId: string; text: string; attachments: Attachment[] }>());
  const steeringLocks = useRef(new Set<string>());
  const [steeringThreads, setSteeringThreads] = useState<string[]>([]);
  const [queues, renderQueues] = useState<Record<string, QueuedMessage[]>>(readUnconfirmedSends);
  const queuesRef = useRef(queues);
  // A handoff, a refused send and a review can all land before the next React render.
  // Each must see exactly what the previous event took or put back.
  const setQueues = (update: (current: typeof queues) => typeof queues) => {
    queuesRef.current = update(queuesRef.current);
    renderQueues(queuesRef.current);
  };
  // An unconfirmed message being sent again: out of the queue, its outcome not known yet.
  const [retrying, setRetrying] = useState<Record<string, QueuedMessage>>({});
  useEffect(() => {
    const unconfirmed: Record<string, QueuedMessage[]> = {};
    for (const threadId of new Set([...Object.keys(retrying), ...Object.keys(queues)])) {
      const waiting = (queues[threadId] ?? []).filter(item => item.deliveryId);
      const sending = retrying[threadId];
      const kept = sending && !waiting.some(item => item.deliveryId === sending.deliveryId) ? [sending, ...waiting] : waiting;
      if (kept.length) unconfirmed[threadId] = kept.map(item => ({ ...item,
        attachments: item.attachments.map(({ base64, ...chip }) => chip.path ? chip : { ...chip, base64 }) }));
    }
    try {
      if (Object.keys(unconfirmed).length) localStorage.setItem(UNCONFIRMED_SENDS_KEY, JSON.stringify(unconfirmed));
      else localStorage.removeItem(UNCONFIRMED_SENDS_KEY);
    } catch { /* the queue still holds them until the window reloads */ }
  }, [queues, retrying]);
  const selectionRef = useRef(0);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const draftKey = activeThreadId ?? `new:${activeSpace}:${activeProjectId}`;
  const draft = drafts[draftKey] ?? emptyDraft;
  const updateDraft = (key: string, update: (draft: ComposerDraft) => ComposerDraft) => {
    setDrafts((current) => ({ ...current, [key]: update(current[key] ?? emptyDraft) }));
  };
  // When each task's harness session was last asked to open ahead of a send. Asked again after a
  // while, and at once after the window was in the back: the session may have been let go since.
  const preparedThreads = useRef(new Map<string, number>());
  /** Purpose: Open (resume) a development task's harness in the background, so the send is not
   * the first call to it and does not wait for the harness process and its tools (#183). */
  const prepareAhead = (thread: Thread | null | undefined) => {
    if (thread?.space !== "productivity") return;
    const now = Date.now();
    if (now - (preparedThreads.current.get(thread.id) ?? 0) < 5000) return;
    preparedThreads.current.set(thread.id, now);
    void cleoClient.prepareThread(thread.id).catch(() => preparedThreads.current.delete(thread.id));
  };
  // Coming back to a task with a message waiting (written, attached or queued): it is likely sent
  // next, without another keystroke.
  const prepareOnReturn = useRef(() => {});
  prepareOnReturn.current = () => {
    if (!(draft.prompt.trim() || draft.attachments.length || (activeThreadId && queues[activeThreadId]?.length))) return;
    if (activeThread) prepareAhead(activeThread);
    else prepareDraftAhead();
  };
  useEffect(() => {
    let active = true;
    Promise.all([cleoClient.loadWorkspace(), cleoClient.getRuntimeCatalog()])
      .then(([loaded, catalog]) => {
        if (!active) return;
        setSnapshot(loaded);
        const restored = Object.fromEntries(loaded.threads.filter(thread => thread.activeRunId)
          .map(thread => [thread.id, thread.activeRunId!]));
        for (const [id, token] of Object.entries(restored)) runLocks.current.set(id, token);
        setRuns(restored); setRestoredRuns(restored);
        const jobs = Object.fromEntries(loaded.threads.filter(t => t.backgroundRunId).map(t => [t.id, t.backgroundRunId!]));
        backgroundLocks.current = new Map(Object.entries(jobs));
        setBackgroundRuns(jobs); setRestoredBackgrounds(jobs);
        setPendingApprovals(loaded.threads.flatMap(thread => thread.pendingApprovals ?? []));
        for (const thread of loaded.threads) questions.restore(thread.id, thread.pendingQuestions ?? [], questions.version(thread.id));
        setRuntimeCatalog(catalog);
        setDraftProvider(catalog.defaultProductivityProvider);
        setDraftModel(
          catalog.productivityProviders.find(
            (provider) => provider.id === catalog.defaultProductivityProvider,
          )?.defaultModel ?? "",
        );
        const initialThread = loaded.threads.find(
          (thread) => thread.id === loaded.activeThreadId,
        ) ?? loaded.threads[0];
        if (initialThread) {
          setActiveProjectId(initialThread.projectId);
          setActiveThreadId(initialThread.id);
          readTaskUsage(initialThread.id);
        } else {
          const initialProject = defaultProjectFor(loaded.projects, activeSpace);
          setActiveProjectId(initialProject?.id ?? loaded.projects[0]?.id ?? "");
          setActiveThreadId(null);
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadingError(error instanceof Error ? error.message : tr("usecleoworkspace.could_not_load_the_local_workspace"));
        }
      });
    return () => {
      active = false;
    };
  }, [bootstrapVersion]);

  const recent = useRef<string[]>([]);
  const readingPlaces = useRef(new Map<string, { id: string; top: number }>());
  const [layout, setLayout] = useState(initialTabs);
  const threads = useMemo(() => new Map(snapshot?.threads.map(t => [t.id, t])), [snapshot]);
  const tabs = useMemo(() => {
    if (!snapshot) return layout;
    const selected = activeThreadId && threads.has(activeThreadId) ? activeThreadId : DRAFT;
    return syncTabs(layout, threads, selected, activeProjectId);
  }, [layout, threads, activeThreadId, activeProjectId, snapshot]);
  if (tabs !== layout) setLayout(tabs);
  const visible = useMemo(() => tabs.panes.map(p => {
    const thread = threads.get(p.selected);
    if (!thread) return null;
    const backgroundRunId = backgroundRuns[thread.id];
    return backgroundRunId === thread.backgroundRunId ? thread : { ...thread, backgroundRunId };
  }), [tabs, threads, backgroundRuns]);
  const activeThread = visible[tabs.focus];
  visibleIds.current = tabs.panes.map(p => p.selected);
  const activeProject = useMemo(
    () => snapshot?.projects.find((project) => project.id === activeProjectId) ?? null,
    [activeProjectId, snapshot],
  );
  // The displayed permissions and create_thread payload share the same native values.
  const draftPermissionUpdate = useMemo(() => {
    const provider = runtimeCatalog?.productivityProviders.find(candidate => candidate.id === draftProvider);
    const picked = draftPermissions?.provider === provider?.id ? draftPermissions : null;
    // Without a choice for this draft, a new task starts with what this harness last ran with,
    // as long as the harness still offers those values.
    const options = provider?.permissionOptions;
    const offered = (field: "access" | "approval", value?: string) =>
      !value || Boolean(options?.[field].some(choice => choice.value === value && !choice.disabledReason));
    const last = provider ? lastPermissions[provider.id] : undefined;
    const isPreset = Boolean(last && options?.presets?.some(preset => !preset.disabledReason
      && preset.update.approval === last.approval && (!preset.update.access || preset.update.access === last.access)));
    const remembered = last?.approval && (isPreset || (offered("approval", last.approval) && offered("access", last.access)))
      ? last : null;
    const chosen = picked ?? remembered;
    const fallback = provider?.permissionOptions?.presets?.[0]?.update;
    const access = chosen?.access ?? fallback?.access ?? provider?.permissionOptions?.access[0]?.value;
    const approval = chosen?.approval ?? fallback?.approval ?? provider?.permissionOptions?.approval[0]?.value;
    return {
      ...(provider?.type === "codex_sdk" && access ? { access } : {}),
      ...(approval ? { approval } : {}),
    };
  }, [draftPermissions, draftProvider, runtimeCatalog, lastPermissions]);

  const draftRuntime = useMemo<RuntimeProfile>(() => {
    const provider = runtimeCatalog?.productivityProviders.find(
      (candidate) => candidate.id === draftProvider,
    );
    return {
      provider: (provider?.id ?? draftProvider) || tr("usecleoworkspace.choose_sdk_acp"),
      model: draftModel || provider?.defaultModel || tr("connectionwizard.choose_model"),
      routingMode: runtimeCatalog?.defaultRoutingMode ?? "auto",
      effort: draftEffort,
      serviceTier: provider?.type === "codex_sdk" ? draftServiceTier : null,
      supportsFastMode: provider?.type === "codex_sdk",
      access: draftPermissionUpdate.access ?? "default",
      approval: draftPermissionUpdate.approval ?? "default",
      permissionOptions: provider?.permissionOptions,
      contextWindow: 0,
      editable: false,
    };
  }, [draftEffort, draftPermissionUpdate, draftServiceTier, draftModel, draftProvider, runtimeCatalog]);

  // What the pill and card show for the active task: its live runtime, or the pick awaiting handoff.
  const activeThreadRuntime = useMemo(() => activeThread?.runtime
    ? runtimeWithPendingSwitch(activeThread.runtime, pendingHarnessSwitch, runtimeCatalog)
    : activeThread?.runtime, [activeThread?.runtime, pendingHarnessSwitch, runtimeCatalog]);

  /** Purpose: Remember the permission preset for the draft so its task starts with it.
   * Input: the selector's update (preset values and the provider it belongs to).
   * Output: the draft runtime reflects it; create_thread applies it before the first turn.
   */
  const setDraftPermissions = async (update: RuntimeUpdate) => {
    setDraftPermissionsState({
      provider: update.permissionProvider ?? draftProvider,
      access: update.access ?? undefined,
      approval: update.approval ?? undefined,
    });
    rememberPermissions(update.permissionProvider ?? draftProvider, update.access, update.approval);
  };

  const skillKey = `${draftRuntime.provider}:${activeProject?.path ?? ""}`;
  useEffect(() => {
    if (activeThread || !runtimeCatalog?.productivityProviders.some(provider => provider.id === draftRuntime.provider)) return;
    let cancelled = false;
    void cleoClient.getLocalSkills(draftRuntime.provider, activeProject?.path)
      .then((skills) => { if (!cancelled) setDraftSkills({ key: skillKey, skills }); })
      .catch(() => { if (!cancelled) setDraftSkills({ key: skillKey, skills: [] }); });
    return () => { cancelled = true; };
  }, [activeThread?.id, skillKey, runtimeCatalog]);

  // A finished thread on screen while the window has focus counts as read: on arrival
  // (rail or project switch restores it) and on returning to the window.
  useEffect(() => {
    const settle = () => { if (document.hasFocus() && !document.hidden) visibleIds.current.forEach(markThreadRead); };
    settle();
    window.addEventListener("focus", settle);
    document.addEventListener("visibilitychange", settle);
    return () => {
      window.removeEventListener("focus", settle);
      document.removeEventListener("visibilitychange", settle);
    };
  }, [visible[0]?.id, visible[1]?.id, markThreadRead]);

  const updateThread = (threadId: string, update: (thread: Thread) => Thread) => {
    threadVersions.current.set(threadId, (threadVersions.current.get(threadId) ?? 0) + 1);
    setSnapshot((current) =>
      current
        ? {
            ...current,
            threads: current.threads.map((thread) =>
              thread.id === threadId ? (() => {
                let next = update(thread);
                if ((next.runtime?.settingsRevision ?? 0) < (thread.runtime?.settingsRevision ?? 0)) {
                  next = { ...next, runtime: thread.runtime };
                }
                // A view read before the user last wrote to the conversation does not move it back down.
                if ((next.lastQueryAt ?? 0) < (thread.lastQueryAt ?? 0)) next = { ...next, lastQueryAt: thread.lastQueryAt };
                // A thread view comes without what its task has consumed; that is read on its own.
                if (!next.taskUsage && thread.taskUsage) next = { ...next, taskUsage: thread.taskUsage };
                const items = boundTimeline(next.items);
                return { ...next, items, history: next.history && {
                  ...next.history,
                  before: items.find(i => i.cursor)?.cursor ?? next.history.before,
                  after: [...items].reverse().find(i => i.cursor)?.cursor ?? next.history.after,
                  hasBefore: next.history.hasBefore || items.length < next.items.length,
                } };
              })() : thread,
            ),
          }
        : current,
    );
  };

  /** The user wrote to a conversation: it moves to the top of its folder now (#248). Opening one
   * leaves it in place. The thread itself is unchanged, so a load already on its way still replaces it. */
  const touchThread = (threadId: string, at = Date.now()) => setSnapshot(current => current && {
    ...current, threads: current.threads.map(thread => thread.id === threadId
      ? { ...thread, lastQueryAt: Math.max(thread.lastQueryAt ?? 0, at) } : thread),
  });

  const refreshWorkspace = async (operation: () => Promise<WorkspaceSnapshot>) => {
    const versions = new Map(threadVersions.current);
    const refreshed = await operation();
    setSnapshot(current => {
      if (!current) return refreshed;
      const live = new Map(current.threads.filter(thread => runLocks.current.has(thread.id) || backgroundLocks.current.has(thread.id)
        || threadVersions.current.get(thread.id) !== versions.get(thread.id)).map(thread => [thread.id, thread]));
      const cached = new Map(current.threads.map(thread => [thread.id, thread]));
      return { ...refreshed, threads: [
        ...refreshed.threads.map(thread => {
          const running = live.get(thread.id);
          if (running) return running;
          const previous = cached.get(thread.id);
          if (!previous) return thread;
          // The desktop only sends a full view for one task. A sidebar preview
          // must not erase the other pane's history, permissions or changes.
          const preview = thread.id !== refreshed.activeThreadId && !thread.items.length;
          const detailed = preview && previous.projectId === thread.projectId && recent.current.includes(thread.id)
            ? { ...previous, title: thread.title, updatedAt: thread.updatedAt, status: thread.status, lastQueryAt: thread.lastQueryAt }
            : thread;
          const keepPlace = readingPlaces.current.has(thread.id) && previous.history
            && previous.history.revision === detailed.history?.revision;
          return { ...detailed, ...(keepPlace ? { items: previous.items, history: previous.history } : {}),
            taskUsage: thread.taskUsage ?? previous.taskUsage };
        }),
        ...[...live.values()].filter(thread => !refreshed.threads.some(saved => saved.id === thread.id)),
      ] };
    });
    return refreshed;
  };
  /** What an operation put away leaves the workspace, though a refresh keeps a conversation read
   * meanwhile: listed before `refreshed` and missing from it. Only one created meanwhile stays, or
   * one a run still holds (the archiving path itself releases its own lock first). */
  const forgetRemoved = (listed: Set<string>, refreshed: WorkspaceSnapshot) => {
    const kept = new Set(refreshed.threads.map(thread => thread.id));
    setSnapshot(current => current && { ...current, threads: current.threads.filter(thread => kept.has(thread.id)
      || !listed.has(thread.id) || runLocks.current.has(thread.id)) });
  };

  // A node receives its threadId after its first "running" event. Fetch just that
  // child and ignore an older load if the same child has since finished.
  const workflowSessions = useRef(new Map<string, string>());
  // What each node session at work has shown in its current turn, as the workflow's run carried
  // it, kept while the session is not on screen: part of it is saved only when the turn ends.
  const nodeLive = useRef(new Map<string, Map<string, TimelineItem>>());
  const noteWorkflowRun = (item: TimelineItem) => {
    if (item.type !== "workflow") return;
    for (const session of item.run.sessions) {
      const id = session.threadId;
      if (!id || workflowSessions.current.get(id) === session.status) continue;
      workflowSessions.current.set(id, session.status);
      // Its turn has ended and is saved as a whole.
      if (session.status !== "running") nodeLive.current.delete(id);
      void cleoClient.loadThread(id, false).then(loaded => {
        if (workflowSessions.current.get(id) !== session.status) return;
        threadVersions.current.set(id, (threadVersions.current.get(id) ?? 0) + 1);
        // The session may be read before its turn has begun: the run says whether it is at work.
        const status = session.status === "running" ? "running" : loaded.status;
        setSnapshot(current => {
          if (!current) return current;
          const exists = current.threads.some(thread => thread.id === id);
          return { ...current, threads: exists ? current.threads.map(thread => thread.id === id
            ? { ...thread, status, title: loaded.title, workflowSession: loaded.workflowSession }
            : thread) : [...current.threads, { ...loaded, status }] };
        });
        // A node that ended on screen is shown as saved, as it reads when opened again.
        if (session.status !== "running" && historyFor(id).isActive(id)) {
          void historyFor(id).load("latest", { keepPosition: !historyFor(id).isPinned(id) });
        }
      }).catch(() => {
        if (workflowSessions.current.get(id) === session.status) workflowSessions.current.delete(id);
      });
    }
  };

  // An existing task can override the default. Ask the host for its effective mode.
  const refreshSwarmMode = (mode: "manual" | "auto") => {
    setRuntimeCatalog(current => current && { ...current, defaultRoutingMode: mode });
    if (!activeThread || activeThread.space !== "productivity") return;
    const id = activeThread.id;
    void cleoClient.loadThread(id, false).then(({ runtime }) => {
      if (!runtime?.routingMode) return;
      updateThread(id, current => !current.runtime || current.runtime.settingsRevision !== runtime.settingsRevision
        ? current : { ...current, runtime: { ...current.runtime, routingMode: runtime.routingMode } });
    }).catch(() => { /* Reopening the conversation also reloads its effective mode. */ });
  };

  const refreshLanguage = async () => {
    const [refreshed, catalog] = await Promise.all([
      refreshWorkspace(() => cleoClient.loadWorkspace()), cleoClient.getRuntimeCatalog(),
    ]);
    setRuntimeCatalog(catalog);
    // Keep live turns and drafts; only refresh their presentation metadata.
    setSnapshot(current => current && { ...current, threads: current.threads.map(thread => {
      const fresh = refreshed.threads.find(item => item.id === thread.id);
      if (!fresh) return thread;
      return { ...thread, updatedAt: fresh.updatedAt,
        runtime: (thread.runtime?.settingsRevision ?? 0) > (fresh.runtime?.settingsRevision ?? 0)
          ? thread.runtime : fresh.runtime };
    }) });
    await Promise.all(visible.map((thread, i) => thread && histories[i].load("latest", {
      preserveUnpersisted: runLocks.current.has(thread.id),
    })));
  };

  /** Purpose: Read what a conversation's task has consumed, off the path that opens it.
   * The read sums the conversation's whole event log. Its result is dropped when a later read
   * was started or the run reported newer totals meanwhile.
   */
  const readTaskUsage = (threadId: string) => {
    const read = (usageReads.current.get(threadId) ?? 0) + 1;
    usageReads.current.set(threadId, read);
    void cleoClient.loadTaskUsage(threadId).then(usage => {
      if (usageReads.current.get(threadId) === read) updateThread(threadId, current => ({ ...current, taskUsage: usage }));
    }).catch(() => {});
  };

  const positions = useRef(new Map<string, boolean>());
  const left = useTimelineHistory(visible[0], updateThread, readingPlaces.current, positions.current);
  const right = useTimelineHistory(visible[1] ?? null, updateThread, readingPlaces.current, positions.current);
  const histories = [left, right];
  const historyFor = (id: string) => right.isActive(id) ? right : left;
  const acknowledgeSteer = (threadId: string, item: TimelineItem) => {
    if (item.type !== "message" || !item.steer || item.steer.threadId !== threadId) return;
    const receipt = item.steer;
    const pending = steeringRequests.current.get(receipt.threadId);
    if (!pending || pending.id !== receipt.id || pending.runId !== receipt.runId
        || pending.text !== receipt.text || !sameSteerFiles(pending.attachments, receipt.attachments)) return;
    steeringRequests.current.delete(receipt.threadId);
    if (!["queued", "sending", "received"].includes(receipt.status)) {
      updateDraft(receipt.threadId, current => ({ ...current, error: receipt.error ?? undefined }));
    }
  };
  const upsertTimelineItem = (threadId: string, projected: TimelineItem) => {
    if (projected.type === "message" && projected.steer && projected.steer.threadId !== threadId) return;
    acknowledgeSteer(threadId, projected);
    const following = historyFor(threadId).isFollowing(threadId);
    if (!following || !historyFor(threadId).isPinned(threadId)) historyFor(threadId).notify(threadId);
    updateThread(threadId, current => {
      const previous = current.items.find(item => item.id === projected.id);
      if (previous?.type === "message" && previous.steer && projected.type === "message"
          && projected.steer && previous.steer.revision > projected.steer.revision) return current;
      const items = placeLiveItem(current.items, projected, following, projected.id, current.history?.epoch);
      const answered = projected.type === "message" && projected.role === "assistant" && projected.content.trim();
      return { ...current, items: answered ? items.map(item => item.turnId === projected.turnId
        ? { ...item, turnHasAnswer: true } : item) : items,
      history: current.history && { ...current.history, hasAfter: current.history.hasAfter || !following } };
    });
  };
  const questions = useQuestions(visible, updateThread);
  useEffect(() => {
    if (!Object.keys(restoredRuns).length) return;
    let active = true;
    let timer: number;
    const refresh = async () => {
      await Promise.all(Object.entries(restoredRuns).map(async ([id, token]) => {
        const approvalVersion = approvalVersions.current.get(id);
        const questionVersion = questions.version(id);
        try {
          const loaded = await cleoClient.loadThread(id, false);
          if (!active || runLocks.current.get(id) !== token) return;
          loaded.items.forEach(item => acknowledgeSteer(id, item));
          loaded.items.forEach(noteWorkflowRun);
          updateThread(id, current => historyFor(id).isFollowing(id) ? loaded : { ...loaded,
            items: current.items, history: current.history && { ...current.history,
              total: Math.max(current.history.total, loaded.history?.total ?? 0),
              hasAfter: current.history.hasAfter || loaded.history?.revision !== current.history.revision } });
          // A run this window only watches reports no totals here: they are read as its log grows.
          if (loaded.history && usageRevisions.current.get(id) !== loaded.history.revision) {
            usageRevisions.current.set(id, loaded.history.revision);
            readTaskUsage(id);
          }
          if (approvalVersions.current.get(id) === approvalVersion) setPendingApprovals(current => [
            ...current.filter(request => request.threadId !== id), ...(loaded.pendingApprovals ?? []),
          ]);
          questions.restore(id, loaded.pendingQuestions ?? [], questionVersion);
          setRecoveryErrors(current => ({ ...current, [id]: "" }));
          // The window may have reloaded between the coordinator's reply and
          // the handoff to its background graph.
          if (loaded.backgroundRunId === token && !backgroundLocks.current.has(id)) {
            backgroundLocks.current.set(id, token);
            setBackgroundRuns(current => ({ ...current, [id]: token }));
            setRestoredBackgrounds(current => ({ ...current, [id]: token }));
          }
          if (loaded.activeRunId) {
            if (loaded.activeRunId !== token) {
              runLocks.current.set(id, loaded.activeRunId);
              setRuns(current => ({ ...current, [id]: loaded.activeRunId! }));
              setRestoredRuns(current => ({ ...current, [id]: loaded.activeRunId! }));
            }
          } else {
            runLocks.current.delete(id);
            setRuns(current => { const next = { ...current }; delete next[id]; return next; });
            setRestoredRuns(current => { const next = { ...current }; delete next[id]; return next; });
            questions.finish(id);
          }
        } catch (error) {
          if (active && runLocks.current.get(id) === token) setRecoveryErrors(current => ({ ...current,
            [id]: error instanceof Error ? error.message : tr("usecleoworkspace.could_not_synchronize_run_status_retrying_automatically") }));
        }
      }));
      if (active) timer = window.setTimeout(() => void refresh(), 1500);
    };
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [restoredRuns]);
  // After a reload the backend still owns the original stream. Observe its
  // approvals and completion without replacing an overlapping foreground reply.
  useEffect(() => {
    if (!Object.keys(restoredBackgrounds).length) return;
    let active = true;
    let timer: number;
    const refresh = async () => {
      await Promise.all(Object.entries(restoredBackgrounds).map(async ([id, token]) => {
        const version = approvalVersions.current.get(id);
        const loaded = await cleoClient.loadThread(id, false).catch(() => null);
        if (!active || !loaded || backgroundLocks.current.get(id) !== token) return;
        if (version === approvalVersions.current.get(id)) setPendingApprovals(current => [
          ...current.filter(request => request.threadId !== id || !request.originThreadId),
          ...(loaded.pendingApprovals ?? []).filter(request => request.originThreadId),
        ]);
        if (loaded.backgroundRunId === token) return;
        backgroundLocks.current.delete(id);
        setBackgroundRuns(current => withoutRun(current, id, token));
        setRestoredBackgrounds(current => withoutRun(current, id, token));
        if (loaded.activeRunId && !runLocks.current.has(id)) {
          runLocks.current.set(id, loaded.activeRunId);
          setRuns(current => ({ ...current, [id]: loaded.activeRunId! }));
          setRestoredRuns(current => ({ ...current, [id]: loaded.activeRunId! }));
        }
        if (!runLocks.current.has(id)) updateThread(id, current => historyFor(id).isFollowing(id)
          ? loaded : { ...current, status: loaded.status, backgroundRunId: null });
        void refreshWorkspace(() => cleoClient.loadWorkspace()).catch(() => {});
      }));
      if (active) timer = window.setTimeout(() => void refresh(), 1500);
    };
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [restoredBackgrounds]);
  // Keep bounded timeline windows for the most recently used tabs so a reader
  // can return to the same line. Never evict a visible pane or a streaming run.
  const opened = useRef<string[]>([]);
  const openingPage = useRef<{ id: string; request: ReturnType<typeof cleoClient.loadTimeline> } | null>(null);
  useEffect(() => {
    const open = new Set(tabs.panes.flatMap(p => p.ids));
    const ids = visibleIds.current.filter(Boolean);
    recent.current = [...ids, ...recent.current.filter(id => open.has(id) && !ids.includes(id))].slice(0, 6);
    const keep = new Set(recent.current);
    for (const id of readingPlaces.current.keys()) if (!keep.has(id)) readingPlaces.current.delete(id);
    setSnapshot(current => current && { ...current, threads: current.threads.map(thread =>
      keep.has(thread.id) || runLocks.current.has(thread.id) || !thread.items.length
        ? thread : { ...thread, items: [] }) });
    visible.forEach((thread, i) => {
      if (!thread) return;
      const entering = !opened.current.includes(thread.id);
      // Moving a tab may uncover a neighbour in the other pane without selecting it.
      if (entering && i !== tabs.focus && !runLocks.current.has(thread.id)) selectThread(thread.id, false);
      if ((entering && thread.workflowSession) || (thread.history?.total && !thread.items.length))
        void histories[i].load("latest", {
          openingPage: openingPage.current?.id === thread.id ? openingPage.current.request : undefined,
        });
      if (entering) for (const item of nodeLive.current.get(thread.id)?.values() ?? []) upsertTimelineItem(thread.id, item);
    });
    openingPage.current = null;
    opened.current = ids;
  }, [visible[0]?.id, visible[1]?.id, runs, tabs.panes.flatMap(p => p.ids).length]);

  // Other clients can update the native log of either visible task.
  useEffect(() => {
    let active = true;
    const sync = () => {
      for (const thread of visible) {
        if (!thread || thread.space !== "productivity" || document.hidden || runLocks.current.has(thread.id)) continue;
        void cleoClient.syncNativeHistory(thread.id).then(result => {
          if (!active || !result.imported || runLocks.current.has(thread.id)) return;
          const history = historyFor(thread.id);
          if (history.isActive(thread.id) && history.isFollowing(thread.id)) void history.load("latest", { keepPosition: true });
          else history.notify(thread.id);
        }).catch(() => {});
      }
    };
    sync();
    window.addEventListener("focus", sync);
    return () => { active = false; window.removeEventListener("focus", sync); };
  }, [visible[0]?.id, visible[1]?.id]);
  // Going to the back lets go of idle Codex sessions, so another Codex client can resume them;
  // coming back opens the session of a task with a message waiting.
  useEffect(() => {
    const release = () => { preparedThreads.current.clear(); void cleoClient.releaseIdleSessions().catch(() => {}); };
    const back = () => prepareOnReturn.current();
    window.addEventListener("blur", release);
    window.addEventListener("focus", back);
    return () => { window.removeEventListener("blur", release); window.removeEventListener("focus", back); };
  }, []);

  /** Purpose: Move the unsent draft to another project without losing its text.
   * Input: a project of the current space. Output: the draft is parked there and shown;
   * saved threads keep the project they ran in, so a thread on screen is simply left.
   */
  const retargetDraft = (projectId: string) => {
    if (projectId === activeProjectId) return;
    clearLoadingError();
    selectionRef.current += 1;
    const from = `new:${activeSpace}:${activeProjectId}`;
    const to = `new:${activeSpace}:${projectId}`;
    setDrafts((current) => {
      const moving = current[from];
      if (!moving) return current;
      const { [from]: _moved, ...rest } = current;
      return { ...rest, [to]: moving };
    });
    setActiveProjectId(projectId);
    setActiveThreadId(null);
  };

  const selectThread = (threadId: string, activate = true) => {
    if (activate) clearLoadingError();
    const thread = snapshot?.threads.find((candidate) => candidate.id === threadId);
    // The swarm board may get a new worker's id before the next workspace refresh.
    // Keep the current task visible until that worker has actually been loaded.
    if (!thread && activeThread?.space !== "productivity") return;
    const selection = activate ? ++selectionRef.current : selectionRef.current;
    const version = threadVersions.current.get(threadId);
    // For an indexed conversation, fetch the visible page before activation and
    // Git compete for I/O. The pane consumes this request once, with its usual
    // generation checks. Native sidebar previews have no total and use loadThread.
    const pending = activate && thread?.history?.total && !thread.items.length && !visibleIds.current.includes(threadId)
      ? cleoClient.loadTimeline(threadId, "latest") : null;
    if (thread && activate) {
      openingPage.current = pending ? { id: threadId, request: pending } : null;
      if (thread.id === activeThreadId && tabs.panes[tabs.focus].folded.includes(thread.projectId)) {
        setLayout({ ...tabs, panes: tabs.panes.map((p, i) => i !== tabs.focus ? p
          : { ...p, folded: p.folded.filter(id => id !== thread.projectId) }) });
      }
      setActiveProjectId(thread.projectId);
      setActiveThreadId(threadId);
      markThreadRead(threadId);
    }
    const load = async () => {
      if (pending) {
        // The pane handles a page error and retry. Still request the full thread.
        await pending.catch(() => {});
        if (selectionRef.current !== selection) {
          if (!visibleIds.current.includes(threadId)) return;
          return cleoClient.loadThread(threadId, false);
        }
      }
      return cleoClient.loadThread(threadId, activate);
    };
    void load()
      .then(async (loaded) => {
        if (!loaded) return;
        loaded.items.forEach(item => acknowledgeSteer(threadId, item));
        if (runLocks.current.has(threadId)) return;
        if ((!activate || selectionRef.current !== selection) && (!thread || !visibleIds.current.includes(threadId))) return;
        if (!thread) {
          if (!activeThread || loaded.id !== threadId) return;
          // A planner can delegate again before the sidebar has seen either session.
          // Check the whole lineage back to the open board and hydrate missing breadcrumbs.
          const root = activeThread.parentId || activeThread.id;
          const branch = new Map<string, Thread>();
          let child = loaded;
          while (true) {
            if (!child.routingTaskId || !child.parentId || child.space !== "productivity"
                || child.projectId !== activeThread.projectId || branch.has(child.id)) return;
            branch.set(child.id, child);
            if (child.parentId === root) break;
            const parent = snapshot?.threads.find(item => item.id === child.parentId)
              ?? await cleoClient.loadThread(child.parentId, false);
            if (parent.id !== child.parentId || selectionRef.current !== selection || runLocks.current.has(threadId)) return;
            child = parent;
          }
          // A workspace refresh started before these sessions existed must not remove
          // an intermediate planner while the new leaf is open.
          for (const id of branch.keys()) {
            if (!snapshot?.threads.some(item => item.id === id)) {
              threadVersions.current.set(id, (threadVersions.current.get(id) ?? 0) + 1);
            }
          }
          setSnapshot(current => current && { ...current, threads: [
            ...current.threads, ...Array.from(branch.values()).reverse().filter(row => !current.threads.some(item => item.id === row.id)),
          ] });
          setActiveThreadId(threadId);
          markThreadRead(threadId);
        }
        // A run found going when its conversation is opened is watched from here on, as one
        // found going when the app starts is.
        if (loaded.activeRunId) {
          runLocks.current.set(threadId, loaded.activeRunId);
          setRuns(current => ({ ...current, [threadId]: loaded.activeRunId! }));
          setRestoredRuns(current => ({ ...current, [threadId]: loaded.activeRunId! }));
        }
        // The newest page is asked for at the same time and usually arrives first. The view then
        // brings everything else (what can be edited or undone, the changes, the skills). Whatever
        // was changed here while it was on its way is newer than the view and stays: the timeline
        // that is loaded by now, a new name, new settings.
        const moved = threadVersions.current.get(threadId) !== version;
        const asked = (thread ?? loaded) as unknown as Record<string, unknown>;
        updateThread(threadId, current => {
          // A tab left in the middle of a long conversation already holds
          // the page containing its anchor. A metadata read returns the tail.
          if (!moved) return readingPlaces.current.has(threadId) && current.items.length && current.history
            && current.history.revision === loaded.history?.revision
            ? { ...loaded, items: current.items, history: current.history } : loaded;
          const newer = Object.fromEntries(Object.entries(current).filter(([field, value]) =>
            field !== "items" && field !== "history" && value !== asked[field]));
          const timeline = current.items.length && current.history ? { items: current.items,
            history: { ...current.history, total: Math.max(current.history.total, loaded.history?.total ?? 0) } } : {};
          return { ...loaded, ...newer, ...timeline };
        });
        if (activate && selectionRef.current === selection) setActiveProjectId(loaded.projectId);
        // Last, with the conversation on screen.
        readTaskUsage(threadId);
      })
      .catch((error: unknown) => {
        if (selectionRef.current !== selection || threadVersions.current.get(threadId) !== version || runLocks.current.has(threadId)) return;
        loadingRetry.current = () => selectThread(threadId, activate);
        setLoadingError(error instanceof Error ? error.message : tr("usecleoworkspace.could_not_restore_history"));
      });
  };

  const changeTabs = (next: Tabs) => {
    const id = selectedTab(next);
    setLayout(next);
    if (id === selectedTab(tabs)) return;
    if (id && !visibleIds.current.includes(id)) { selectThread(id); return; }
    // A focus change between two live views must not reload either timeline.
    selectionRef.current++;
    clearLoadingError();
    setActiveThreadId(id || null);
    const existingDraft = tabs.panes.some(p => p.ids.includes(DRAFT));
    setActiveProjectId(threads.get(id)?.projectId ?? (existingDraft ? next.draftProject : activeProjectId));
    markThreadRead(id);
  };

  /** Purpose: Open an empty task.
   * Input: optionally the project to park the draft in (a sidebar group's "+"); otherwise the
   * draft stays where the user is. Output: the selection is cleared; saved tasks stay untouched.
   */
  const startNewThread = (projectId?: string) => {
    selectionRef.current += 1;
    if (projectId) setActiveProjectId(projectId);
    if (activeThread?.space === "productivity") {
      setDraftProvider(activeThreadRuntime?.provider ?? draftProvider);
      setDraftModel(activeThreadRuntime?.model ?? draftModel);
      setDraftEffort(activeThreadRuntime?.effort ?? draftEffort);
      setDraftServiceTier(activeThreadRuntime?.serviceTier ?? "default");
      // The next task starts with the permissions last used on its harness; before any were
      // used, with those of the task on screen, like its model.
      if (activeThread.runtime && !lastPermissions[activeThread.runtime.provider]?.approval) {
        setDraftPermissionsState({
          provider: activeThread.runtime.provider,
          access: activeThread.runtime.access, approval: activeThread.runtime.approval,
        });
      } else setDraftPermissionsState(null);
    }
    setActiveThreadId(null);
  };

  /** What creating a task from the draft on screen asks for. `prepareDraftAhead` asks for the
   * same, so the session it opens is the one creating the task takes. */
  const newThreadRequest = (target = activeProjectId) => {
    const space: ThreadSpace = activeSpace;
    const project = snapshot?.projects.find(
      (candidate) => candidate.id === target && candidate.space === space,
    ) ?? snapshot?.projects.find((candidate) => candidate.id === GENERAL_PRODUCTIVITY_PROJECT)
      ?? snapshot?.projects.find((candidate) => candidate.space === space);
    // Development work binds no folder by default: it belongs to the general project.
    const options: CreateThreadOptions = {
      projectPath: project?.managed ? undefined : project?.path,
      provider: draftProvider || runtimeCatalog?.defaultProductivityProvider,
      model: draftModel || undefined,
      effort: draftEffort ?? undefined,
      serviceTier: draftRuntime.supportsFastMode ? draftServiceTier : undefined,
      ...draftPermissionUpdate,
    };
    return { space, project, projectId: project?.id ?? GENERAL_PRODUCTIVITY_PROJECT, options };
  };
  // The draft request last prepared, and when: asked again after a while, or once it changes.
  const preparedDraft = useRef({ key: "", at: 0 });
  /** Purpose: Open the session a new development task would start with while its first message
   * is written, so sending does not wait for the harness and its tools to start (#183). */
  const prepareDraftAhead = () => {
    if (activeThreadId !== null || !snapshot || !runtimeCatalog) return;
    const { projectId, options } = newThreadRequest();
    if (!options.provider) return;
    const key = JSON.stringify([projectId, options]);
    const now = Date.now();
    if (preparedDraft.current.key === key && now - preparedDraft.current.at < 5000) return;
    preparedDraft.current = { key, at: now };
    void cleoClient.prepareDraft(projectId, options).catch(() => {
      if (preparedDraft.current.key === key) preparedDraft.current = { key: "", at: 0 };
    });
  };

  // A draft with a message whose harness, model, permissions or folder change is prepared again:
  // the session opened before no longer matches what sending would create.
  const prepareChangedDraft = useRef(() => {});
  prepareChangedDraft.current = () => { if (draft.prompt.trim() || draft.attachments.length) prepareDraftAhead(); };
  const draftRequestKey = activeThreadId === null && snapshot && runtimeCatalog ? JSON.stringify(newThreadRequest().options) : "";
  useEffect(() => { if (draftRequestKey) prepareChangedDraft.current(); }, [draftRequestKey, activeProjectId]);

  const createThread = async (target: string) => {
    const selection = ++selectionRef.current;
    const { space, project, projectId, options } = newThreadRequest(target);
    const thread = await cleoClient.createThread(space, projectId, options);
    rememberPermissions(draftProvider || runtimeCatalog?.defaultProductivityProvider,
      draftPermissionUpdate.access, draftPermissionUpdate.approval);
    if (!project) {
      // An older backend lists general only after its first task; reload so the thread has a home.
      await refreshWorkspace(() => cleoClient.loadWorkspace()).catch(() => {});
      setSnapshot((current) => current && !current.threads.some(item => item.id === thread.id)
        ? { ...current, threads: [thread, ...current.threads] } : current);
      if (selectionRef.current === selection) setActiveProjectId(thread.projectId);
    } else {
      setSnapshot((current) =>
        current ? { ...current, threads: [thread, ...current.threads] } : current,
      );
    }
    if (selectionRef.current === selection) setActiveThreadId(thread.id);
    else {
      // Focus changed while creating a task. Replace its draft in the original
      // pane if still visible, without pulling the reader away from the other.
      setLayout(current => current.draftProject !== projectId ? current : {
        ...current, panes: current.panes.map((p, i) => i !== current.focus && p.selected === DRAFT
          ? { ...p, selected: thread.id, ids: p.ids.map(id => id || thread.id) } : p),
      });
    }
    return thread;
  };

  /** Purpose: Register a selected folder and carry the unsent draft into its composer.
   * Input: Native directory selection. Output: Registered workspace; cancellation keeps selection.
   * A late dialog result must not replace a task the user selected in the meantime.
   */
  const chooseWorkspace = async () => {
    if (workspacePickerOpen.current) return null;
    workspacePickerOpen.current = true;
    setChoosingWorkspace(true);
    const selection = selectionRef.current;
    try {
      const projectPath = await cleoClient.pickWorkspace();
      if (!projectPath) return null;
      const refreshed = await refreshWorkspace(() => cleoClient.addProject(activeSpace, projectPath));
      const projectId = refreshed.selectedProjectId;
      if (!projectId || !refreshed.projects.some(project => project.id === projectId)) {
        throw new Error(tr("usecleoworkspace.folder_added_but_its_project_could_not_be_located_select_it_in_the_project_list"));
      }
      if (selectionRef.current === selection) {
        if (activeThreadId === null) {
          retargetDraft(projectId);
        } else {
          selectionRef.current += 1;
          setActiveProjectId(projectId);
          setActiveThreadId(null);
        }
      }
      return projectPath;
    } finally {
      workspacePickerOpen.current = false;
      setChoosingWorkspace(false);
    }
  };

  // Bind both panes to the same store. Commands capture the task that rendered
  // them, even if focus moves while a picker, permission or network call is open.
  function conversationFor(activeThread: Thread | null, activeProjectId: string, history: typeof left) {
    const activeThreadId = activeThread?.id ?? null;
    const activeProject = snapshot?.projects.find(p => p.id === activeProjectId) ?? null;
    const draftKey = activeThreadId ?? `new:${activeSpace}:${activeProjectId}`;
    const draft = drafts[draftKey] ?? emptyDraft;
    const pendingHarnessSwitch = activeThreadId ? pendingSwitches[activeThreadId] ?? null : null;
    const activeThreadRuntime = activeThread?.runtime
      ? runtimeWithPendingSwitch(activeThread.runtime, pendingHarnessSwitch, runtimeCatalog) : activeThread?.runtime;
    const running = Boolean(activeThreadId && runs[activeThreadId]);
    const harnessSwitchTarget = activeThreadId ? harnessSwitches[activeThreadId] : undefined;
    const harnessSwitchStatus = harnessSwitchTarget
      ? running
        ? tr("usecleoworkspace.selected_value_waiting_for_the_current_turn_to_finish_before_handing_off", { p0: harnessSwitchTarget })
        : tr("usecleoworkspace.connecting_to_value_and_handing_off_context", { p0: harnessSwitchTarget })
      : null;
    const startingRun = startingKeys.includes(draftKey);
    // A worker's approval is answered through the conversation that owns it (`threadId`) but asked
    // from the worker (`originThreadId`): it shows there first, and in its owner while no worker of its own is open.
    const activeApproval = activeThreadId ? pendingApprovals.find(request => approvalOrigin(request) === activeThreadId)
      ?? pendingApprovals.find(request => request.threadId === activeThreadId
        && !visibleIds.current.includes(approvalOrigin(request))) ?? null : null;
    const approvalPendingId = activeApproval && approvalPending.includes(requestKey(activeApproval.threadId, activeApproval.id))
      ? activeApproval.id : null;
    const approvalError = activeThreadId ? approvalErrors[activeApproval?.threadId ?? activeThreadId] ?? null : null;
    const setPrompt = (prompt: string) => {
      updateDraft(draftKey, (current) => ({ ...current, prompt, error: undefined }));
      if (prompt.trim()) {
        if (activeThread) prepareAhead(activeThread);
        else prepareDraftAhead();
      }
    };
    const appendAttachments = (selected: Attachment[]) => {
      updateDraft(draftKey, (current) => ({ ...current, attachments: mergeAttachments(current.attachments, selected) }));
    };

    /** Purpose: Stream a user turn or diagnostic follow-up into a task.
     * Input: prompt, optional task, and draft preservation for controller-generated diagnostics.
     * Output: whether the turn was submitted; diagnostic follow-ups leave draft text and attachments untouched.
     */
    const sendPrompt = async (rawPrompt: string, targetThread?: Thread, { preserveDraft = false, deliveryId = "",
      attachments, onSubmitted }: { preserveDraft?: boolean; deliveryId?: string; attachments?: Attachment[]; onSubmitted?: () => void } = {}): Promise<boolean> => {
      const prompt = rawPrompt.trim();
      const lockKey = targetThread?.id ?? activeThread?.id ?? draftKey;
      if (!prompt || runLocks.current.has(lockKey)
        || harnessSwitchRef.current.has(targetThread?.id ?? activeThreadId ?? "")) return false;
      const token = deliveryId || crypto.randomUUID();
      // The send's own timing starts at the click (#183); the backend adds its stages to it.
      const clickedAt = Date.now();
      const windowStages: Record<string, number> = {};
      runLocks.current.set(lockKey, token);
      setStartingKeys(keys => [...keys, lockKey]);
      // A commit, revert or push is changing this checkout: the agent must not start editing it now.
      // (Checked under the run lock, so a second Enter cannot slip past while git is asked.)
      const targetProject = projectById(targetThread?.projectId ?? activeThread?.projectId ?? activeProjectId);
      if (targetProject && gitMutations.current.size) await resolveRunningRoots(targetProject);
      if (targetProject && gitMutationBusy(targetProject)) {
        updateDraft(targetThread?.id ?? draftKey, (current) => ({ ...current, error: tr("sourcecontrol.git_action_in_progress") }));
        if (runLocks.current.get(lockKey) === token) runLocks.current.delete(lockKey);
        setStartingKeys(keys => keys.filter(key => key !== lockKey));
        return false;
      }
      const sourceDraftKey = targetThread?.id ?? draftKey;
      // Queued and edited messages carry their own attachments and leave the composer alone.
      const fromDraft = !preserveDraft && !attachments;
      const pendingAttachments = attachments ?? (preserveDraft ? [] : draft.attachments);
      updateDraft(sourceDraftKey, (current) => ({ ...current, error: undefined }));

      let thread = targetThread ?? activeThread;
      const selection = selectionRef.current + (thread ? 0 : 1);
      try {
        if (!thread) {
          const creating = Date.now();
          thread = await createThread(activeProjectId);
          windowStages.createThreadMs = Date.now() - creating;
        }
        if (!preserveDraft && historyFor(thread.id).isActive(thread.id)) {
          if (thread.history?.hasAfter && !await historyFor(thread.id).load("latest")) {
            throw new Error(tr("usecleoworkspace.could_not_load_the_latest_conversation_retry_sending"));
          }
          if (historyFor(thread.id).isActive(thread.id)) historyFor(thread.id).follow(true);
        }
      } catch (error) {
        updateDraft(sourceDraftKey, (current) => ({
          ...current,
          error: error instanceof Error ? error.message : tr("usecleoworkspace.could_not_create_the_conversation_try_again"),
        }));
        if (runLocks.current.get(lockKey) === token) runLocks.current.delete(lockKey);
        setStartingKeys(keys => keys.filter(key => key !== lockKey));
        return false;
      }

      const threadId = thread.id;
      // A message goes up at once; a command waits for the backend's "queried": /rename is not a
      // message, but a skill or /create-workflow is.
      if (!prompt.startsWith("/")) touchThread(threadId);
      // A harness picked for this task is handed off now, right before the message it was picked for.
      // A failed handoff leaves the task on its live harness with the draft untouched.
      const pendingSwitch = pendingSwitchesRef.current[threadId];
      if (pendingSwitch) {
        harnessSwitchRef.current.add(threadId);
        setHarnessSwitches(current => ({ ...current, [threadId]: pendingSwitch.provider }));
        try {
          const switching = Date.now();
          let runtime = await cleoClient.switchHarness(
            threadId, pendingSwitch.provider, pendingSwitch.model, pendingSwitch.effort ?? undefined,
            pendingSwitch.permissions,
          );
          setPendingSwitch(threadId, null);
          if (pendingSwitch.permissions) {
            rememberPermissions(runtime.provider, pendingSwitch.permissions.access, pendingSwitch.permissions.approval);
          }
          windowStages.switchHarnessMs = Date.now() - switching;
          updateThread(threadId, current => ({ ...current, runtime, skills: [] }));
          void refreshSkills(thread, pendingSwitch.provider);
          if (pendingSwitch.serviceTier && runtime.supportsFastMode) {
            runtime = await cleoClient.updateRuntime(threadId, { serviceTier: pendingSwitch.serviceTier });
            updateThread(threadId, current => ({ ...current, runtime }));
          }
        } catch (error) {
          if (!pendingSwitch.permissions) setPendingSwitch(threadId, null);
          updateDraft(sourceDraftKey, (current) => ({
            ...current,
            error: error instanceof Error ? error.message : tr("usecleoworkspace.switch_failed_the_original_session_remains_available"),
          }));
          if (runLocks.current.get(lockKey) === token) runLocks.current.delete(lockKey);
          setStartingKeys(keys => keys.filter(key => key !== lockKey));
          return false;
        } finally {
          harnessSwitchRef.current.delete(threadId);
          setHarnessSwitches(current => {
            const next = { ...current }; delete next[threadId]; return next;
          });
        }
      }
      // A review may have reclaimed the foreground while history or a harness
      // switch was loading. Leave the draft untouched or return the queued send.
      if (runLocks.current.get(lockKey) !== token) {
        setStartingKeys(keys => keys.filter(key => key !== lockKey));
        return false;
      }
      const canNavigate = () => selectionRef.current === selection;
      // Creating the conversation took time; a git action may have started in this checkout since.
      // Checked again right before the turn starts, so the agent never edits files under it.
      const startingProject = projectById(thread.projectId) ?? targetProject;
      if (startingProject && gitMutationBusy(startingProject)) {
        updateDraft(sourceDraftKey, (current) => ({ ...current, error: tr("sourcecontrol.git_action_in_progress") }));
        if (runLocks.current.get(lockKey) === token) runLocks.current.delete(lockKey);
        setStartingKeys(keys => keys.filter(key => key !== lockKey));
        return false;
      }
      if (lockKey !== threadId) runLocks.current.delete(lockKey);
      runLocks.current.set(threadId, token);
      // A workflow command shows as the task it was given, here as in the saved conversation.
      const workflow = workflowCommand(prompt);
      const paused = thread.items.findLast((item) => item.type === "workflow")?.run.status === "paused";
      const shown = workflow?.target === "@fork" ? displayCommand(prompt) : workflow?.target === "@review"
        ? tr(workflow.task.split(/\s+/, 3)[2] === "approve" ? "workflows.approved_by_user" : "workflows.rejected_by_user")
        : workflow ? workflow.task || tr(paused ? "workflows.continue_run" : "workflows.retry_failed") : displayCommand(prompt);
      const userItem: TimelineItem = {
        id: `${threadId}-user-${Date.now()}`,
        type: "message",
        role: "user",
        content: shown,
        time: currentTime(),
        // Chips show at once; the backend's turn-started item carries the saved records.
        ...(pendingAttachments.length ? { attachments: pendingAttachments.map(({ base64: _bytes, ...chip }) => chip) } : {}),
      };
      onSubmitted?.();
      let turnId = userItem.id;
      userItem.turnId = turnId;
      setRuns(current => ({ ...current, [threadId]: token }));
      setStartingKeys(keys => keys.filter(key => key !== lockKey));
      if (fromDraft) updateDraft(sourceDraftKey, (current) => ({
        prompt: current.prompt === draft.prompt ? "" : current.prompt,
        attachments: current.attachments.filter((item) => !pendingAttachments.some((sent) => sent.path === item.path)),
      }));
      updateThread(threadId, (current) => ({
        ...current,
        // A conversation that opens by asking for a workflow is named after what was asked for.
        title: current.items.length === 0 ? (workflowNeeds(prompt) || shown).slice(0, 26) : current.title,
        summary: (workflowNeeds(prompt) || shown).slice(0, 64),
        status: "running",
        steerReady: false,
        updatedAt: tr("memoryview.just_now"),
        items: !preserveDraft || historyFor(threadId).isFollowing(threadId) ? [...current.items, userItem] : current.items,
      }));

      let failed = false;
      let stopped = false;
      // Why the send failed, as the backend put it; shown at the composer when nothing was delivered.
      let failure = "";
      // Whether the backend took the message (it started a turn or sent anything back). A run that
      // fails before that delivered nothing, and callers keep what they sent (queued messages, notes).
      let accepted = false;
      // The backend's word on whether the harness got the message; "not-received" overrides the
      // events above (the task logs the message before the harness is asked).
      let delivery: "received" | "not-received" | "unknown" | "already-delivered" | null = null;
      // Refresh the task list as a swarm creates child sessions and reports their progress.
      let detached = false;
      let reviewing = false;
      const ownsStream = () => (detached ? backgroundLocks : runLocks).current.get(threadId) === token;
      let delegating = /^\/swarm\s/.test(prompt) && thread.space === "productivity" && !thread.parentId
        && !thread.routingTaskId && !thread.workflowSession;
      let lastListRefresh = 0;
      const refreshSubtasks = () => {
        lastListRefresh = Date.now();
        void refreshWorkspace(() => cleoClient.loadWorkspace()).catch(() => {});
      };
      let removed: { listed: Set<string>; refreshed: WorkspaceSnapshot } | null = null;
      const subtaskPoll = window.setInterval(() => { if (delegating && Date.now() - lastListRefresh > 4000) refreshSubtasks(); }, 4000);
      // The workflow node sessions this run carried live output for.
      const nodeThreads = new Set<string>();
      const syncedPulls = new Set<string>();
      const gitRoot = targetProject?.managed ? undefined : thread.cwd || targetProject?.path;
      try {
        const timing = { clickedAt, requestedAt: Date.now(), stages: windowStages };
        for await (const event of cleoClient.streamTurn(threadId, prompt, pendingAttachments, token, timing)) {
          // The background graph can finish while the next send is crossing IPC.
          // Its review owns the screen, but this send still owns its delivery receipt.
          if (!ownsStream()) {
            if (event.type === "delivery" && !reviewing) delivery = event.status;
            if (event.type === "done") accepted = true;
            if (event.type === "error") failed = true;
            continue;
          }
          if (event.type === "swarm-resumed" && event.runId === token) {
            // The user's original prompt was delivered. The automatic review reuses
            // its stream id, but its delivery outcome must never retry that prompt.
            reviewing = true;
            accepted = true;
            delivery = "received";
            detached = false;
            backgroundLocks.current.delete(threadId);
            setBackgroundRuns(current => withoutRun(current, threadId, token));
            runLocks.current.set(threadId, token);
            setRuns(current => ({ ...current, [threadId]: token }));
            updateThread(threadId, current => ({ ...current, status: "running", steerReady: false }));
            continue;
          }
          if (event.type === "swarm-background" || (event.type === "turn-started" && event.backgroundRunId)) {
            if (event.backgroundRunId !== token) continue;
            detached = delegating = true;
            backgroundLocks.current.set(threadId, token);
            setBackgroundRuns(current => ({ ...current, [threadId]: token }));
            runLocks.current.delete(threadId);
            setRuns(current => withoutRun(current, threadId, token));
            questions.finish(threadId);
            const waiting = queuesRef.current[threadId] ?? [];
            if (waiting.length && !waiting.some(item => item.deliveryId) && !cancellingRuns.current.has(token)) {
              setQueues(current => ({ ...current, [threadId]: [] }));
              void sendQueuedMessages(thread, waiting);
            }
            if (event.type === "swarm-background") continue;
          }
          // Only the turn itself acknowledges the message; runtime or usage updates can precede a
          // failure to start, and do not mean the message was delivered.
          if (event.type === "turn-started" || event.type === "upsert-item" || event.type === "done"
            || event.type === "approval-request" || event.type === "question-request") accepted = true;
          if (event.type === "delivery") {
            if (!reviewing) delivery = event.status;
          } else if (event.type === "queried") {
            touchThread(threadId, event.lastQueryAt);
          } else if (event.type === "turn-started") {
            turnId = event.item.turnId ?? event.item.id;
            updateThread(threadId, current => ({ ...current, steerReady: !detached,
              items: event.item.type === "notice"
                ? placeLiveItem(current.items, event.item, historyFor(threadId).isFollowing(threadId), event.item.id, current.history?.epoch)
                : placeLiveItem(current.items, event.item, false, userItem.id, current.history?.epoch) }));
          } else if (event.type === "upsert-item") {
            const projected = { ...event.item, turnId: event.item.turnId ?? turnId };
            upsertTimelineItem(threadId, projected);
            noteWorkflowRun(projected);
            const pullUrl = createdPullUrl(projected);
            if (gitRoot && pullUrl && !syncedPulls.has(pullUrl)) {
              syncedPulls.add(pullUrl);
              void cleoClient.sourceControl<{ status: GitSyncStatus }>("gitSync", { root: gitRoot, pullUrl })
                .then(result => notifyGraph(gitRoot, result.status), () => notifyGraph(gitRoot, "failed"));
            }
            if (event.item.type === "tool" && /subtask|swarm/i.test(event.item.name)) {
              delegating = true;
              if (/swarm_cancel/i.test(event.item.name) || Date.now() - lastListRefresh > 1500) refreshSubtasks();
            }
          } else if (event.type === "node-event") {
            // A node's session follows along while it is on screen; opened later, it shows what it
            // kept of the turn so far over what was saved (see openedThread).
            const { item } = event.event;
            const live = event.event.type === "turn-started" ? new Map<string, TimelineItem>()
              : nodeLive.current.get(event.threadId) ?? new Map<string, TimelineItem>();
            nodeLive.current.set(event.threadId, live.set(item.id, item));
            nodeThreads.add(event.threadId);
            if (historyFor(event.threadId).isActive(event.threadId)) upsertTimelineItem(event.threadId, item);
          } else if (event.type === "timing") {
            if (event.timing.sessionId !== threadId) continue;
            updateThread(threadId, current => {
              const matching = current.items.filter(item => item.type === "message" && item.turnId === event.timing.turnId);
              const last = matching.findLast(item => item.type === "message" && item.role === "assistant")?.id
                ?? matching.at(-1)?.id;
              return { ...current, currentTiming: event.timing,
                items: current.items.map(item => item.id === last ? { ...item, timing: event.timing }
                  : item.timing?.id === event.timing.id ? { ...item, timing: undefined } : item) };
            });
          } else if (event.type === "question-request") {
            if (!historyFor(threadId).isFollowing(threadId)) {
              historyFor(threadId).notify(threadId);
              updateThread(threadId, current => ({ ...current, history: current.history && { ...current.history, hasAfter: true } }));
            }
            questions.receive({ ...event.request, threadId }, turnId, historyFor(threadId).isFollowing(threadId));
          } else if (event.type === "question-resolved") {
            questions.resolve(threadId, event.request);
          } else if (event.type === "changes") {
            updateThread(threadId, (current) => ({ ...current, changes: event.changes }));
          } else if (event.type === "change-history") {
            updateThread(threadId, (current) => ({
              ...current,
              changeHistory: [
                event.changeSet,
                ...(current.changeHistory ?? []).filter(
                  (changeSet) => changeSet.id !== event.changeSet.id,
                ),
              ],
            }));
          } else if (event.type === "task-usage") {
            usageReads.current.set(threadId, (usageReads.current.get(threadId) ?? 0) + 1);
            updateThread(threadId, (current) => ({ ...current, taskUsage: event.usage }));
          } else if (event.type === "usage") {
            updateThread(threadId, (current) => ({ ...current, usage: event.usage }));
          } else if (event.type === "runtime") {
            updateThread(threadId, (current) => ({ ...current, runtime: event.runtime }));
          } else if (event.type === "terminal") {
            updateThread(threadId, (current) => ({
              ...current,
              terminal: [...(current.terminal ?? []), event.chunk],
            }));
          } else if (event.type === "refresh") {
            const listed = new Set(snapshotRef.current?.threads.map(item => item.id));
            const refreshed = await refreshWorkspace(() => cleoClient.loadWorkspace());
            // The command took this conversation away (`/archive`); this turn's lock still keeps it
            // listed, so it is put away once the lock is released.
            removed = refreshed.threads.some(item => item.id === threadId) ? null : { listed, refreshed };
            const next = refreshed.threads.find((item) => item.id === event.activeThreadId);
            // The run lock keeps streamed items alive during refresh. Apply a project
            // move explicitly so the header and the next send both use the new folder.
            if (next && next.id === threadId && next.projectId !== thread.projectId) {
              thread = { ...thread, projectId: next.projectId };
              updateThread(threadId, current => ({ ...current, projectId: next.projectId, cwd: next.cwd,
                changes: next.changes, canUndo: false, skills: next.skills }));
            }
            if (canNavigate()) {
              setActiveThreadId(event.activeThreadId);
              if (next) setActiveProjectId(next.projectId);
            }
          } else if (event.type === "approval-request") {
            approvalVersions.current.set(threadId, (approvalVersions.current.get(threadId) ?? 0) + 1);
            const request = { ...event.request, threadId };
            // A worker can ask before the subtask poll has listed it.
            if (request.originThreadId && !snapshotRef.current?.threads.some(thread => thread.id === request.originThreadId)) refreshSubtasks();
            setPendingApprovals((current) => [
              ...current.filter((candidate) => candidate.threadId !== threadId || candidate.id !== request.id),
              request,
            ]);
            setApprovalErrors(current => ({ ...current, [threadId]: "" }));
          } else if (event.type === "approval-resolved") {
            approvalVersions.current.set(threadId, (approvalVersions.current.get(threadId) ?? 0) + 1);
            setPendingApprovals((current) => current.filter(
              (candidate) => candidate.threadId !== threadId || candidate.id !== event.response.id,
            ));
          } else if (event.type === "done") {
            if (detached) continue;
            updateThread(threadId, (current) => ({
              ...current,
              summary: event.summary,
              status: "completed",
            }));
            markReplyFinished(threadId);
          } else if (event.type === "error") {
            if (event.cancelled || cancellingRuns.current.has(token)) {
              stopped = true;
              if (!detached) updateThread(threadId, current => ({ ...current, status: "cancelled", steerReady: false }));
              continue;
            }
            failed = true;
            failure = event.message;
            updateThread(threadId, (current) => ({
              ...current,
              status: detached ? current.status : "attention",
              items: [
                ...current.items,
                {
                  id: `${threadId}-error-${Date.now()}`,
                  type: "notice",
                  tone: "warning",
                  runAttention: true, turnId,
                  title: tr("usecleoworkspace.run_needs_attention"),
                  detail: event.message,
                },
              ],
            }));
          }
        }
      } catch (error) {
        failed = true;
        failure = error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : tr("usecleoworkspace.try_again_later");
        if (ownsStream()) updateThread(threadId, (current) => ({
          ...current,
          status: detached ? current.status : "attention",
          items: [
            ...current.items,
            {
              id: `${threadId}-error-${Date.now()}`,
              type: "notice",
              tone: "warning",
              title: tr("usecleoworkspace.runtime_temporarily_unavailable"),
              detail: error instanceof Error ? error.message : tr("usecleoworkspace.try_again_later"),
            },
          ],
        }));
      } finally {
        window.clearInterval(subtaskPoll);
        // Nothing of theirs comes live any more; what they did is read as saved.
        for (const id of nodeThreads) nodeLive.current.delete(id);
        if (detached && backgroundLocks.current.get(threadId) === token) {
          backgroundLocks.current.delete(threadId);
          setBackgroundRuns(current => withoutRun(current, threadId, token));
          setPendingApprovals(current => current.filter(request => request.threadId !== threadId || !request.originThreadId));
          if (!runLocks.current.has(threadId)) {
            updateThread(threadId, current => ({ ...current, status: stopped ? "cancelled" : failed ? "attention" : "completed" }));
            if (historyFor(threadId).isActive(threadId) && historyFor(threadId).isFollowing(threadId) && thread.history)
              await historyFor(threadId).load("latest", { keepPosition: true, preserveUnpersisted: true });
          }
          if (!stopped) markReplyFinished(threadId);
        }
        // The final states of this turn's subtasks.
        if (delegating) refreshSubtasks();
        if (delivery === "not-received") { accepted = false; failed = true; }
        if (delivery === "received") accepted = true;
        // A retry of a message that had arrived after all: nothing to send again; its reply is in
        // the conversation now.
        if (delivery === "already-delivered") accepted = true;
        if (delivery === "unknown") {
          accepted = true; // The retry with this operation id is the only copy we need.
          // Whether the harness got it is not known yet: it waits at the head of the queue under
          // this send's id, so sending it again is checked instead of run twice (#210).
          updateQueue(threadId, current => [{ id: crypto.randomUUID(), text: prompt,
            attachments: pendingAttachments, deliveryId: token }, ...current]);
        }
        if (failed && !accepted && !detached) {
          // Nothing reached the harness (another client holds the session, or the harness refused
          // the turn): the message goes back to the composer of its task (a new task's, once it
          // exists) with its attachments, ahead of anything typed meanwhile, so sending again
          // retries it once. Queued messages return to the queue (sendQueuedMessages).
          updateThread(threadId, current => ({ ...current, items: current.items.filter(item => item.id !== userItem.id) }));
          // The reason stays at the composer: nothing was logged for this send, so the notice
          // above is gone as soon as the conversation is read again (found on a real machine).
          const showFailure = ownsStream() || fromDraft;
          updateDraft(threadId, current => ({
            ...current,
            error: showFailure ? failure || undefined : current.error,
            ...(fromDraft ? {
              prompt: current.prompt.trim() ? `${prompt}\n\n${current.prompt}` : prompt,
              attachments: mergeAttachments(pendingAttachments, current.attachments),
            } : {}),
          }));
        }
        if (runLocks.current.get(threadId) === token) {
          stopped ||= cancellingRuns.current.has(token);
          if (!failed) {
            updateThread(threadId, current => current.status === "running"
              ? { ...current, status: stopped ? "cancelled" : "completed" } : current);
            if (!stopped) markReplyFinished(threadId);
          }
          runLocks.current.delete(threadId);
          setRuns(current => { const next = { ...current }; if (next[threadId] === token) delete next[threadId]; return next; });
          if (removed) forgetRemoved(removed.listed, removed.refreshed);
          setPendingApprovals((current) => current.filter(
            (candidate) => candidate.threadId !== threadId || Boolean(candidate.originThreadId && backgroundLocks.current.has(threadId)),
          ));
          questions.finish(threadId);
          if (historyFor(threadId).isActive(threadId) && historyFor(threadId).isFollowing(threadId) && thread.history) {
            await historyFor(threadId).load("latest", { keepPosition: true, preserveUnpersisted: stopped });
          }
          // Messages queued during a run go next; a stopped or failed run keeps them for the user.
          // A message whose delivery is unknown waits for the user to send it again, and the
          // messages queued with it wait too: none is sent ahead of it on its own (#210).
          const waiting = queuesRef.current[threadId] ?? [];
          if (!removed && !failed && !stopped && waiting.length
              && !waiting.some(item => item.deliveryId) && !runLocks.current.has(threadId)) {
            setQueues(current => ({ ...current, [threadId]: [] }));
            void sendQueuedMessages(thread, waiting);
          }
        }
      }
      return accepted || !failed;
    };

    const sendQueuedMessages = async (thread: Thread, queued: QueuedMessage[]) => {
      const retry = queued.find(item => item.deliveryId);
      if (retry) {
        // A message whose delivery was unknown goes alone, under its first send's id. Until its
        // outcome is known it stays saved, so a window reload brings it back to the queue.
        const rest = queued.filter(item => item !== retry);
        setRetrying(current => ({ ...current, [thread.id]: retry }));
        let submitted = false;
        try {
          submitted = await sendPrompt(retry.text || tr("conversation.please_analyze_these_attachments"), thread, {
            attachments: retry.attachments, deliveryId: retry.deliveryId,
          });
        } finally {
          // Batched with the queue update below: the saved copy never misses the message.
          setRetrying(current => {
            const { [thread.id]: _sent, ...others } = current;
            return others;
          });
          if (!submitted) updateQueue(thread.id, current => [...queued, ...current]);
          // Still unconfirmed after this try, it keeps its place ahead of the rest.
          else if (rest.length) updateQueue(thread.id, current => [
            ...current.filter(item => item.deliveryId), ...rest, ...current.filter(item => !item.deliveryId)]);
        }
        return;
      }
      let submitted = false;
      try {
        submitted = await sendPrompt(queued.map(item => item.text).filter(Boolean).join("\n\n") || tr("conversation.please_analyze_these_attachments"), thread, {
          attachments: queued.flatMap(item => item.attachments),
        });
      } finally {
        if (!submitted) updateQueue(thread.id, current => [...queued, ...current]);
      }
    };

    const cancelBackground = async () => {
      const id = activeThreadId;
      const token = id && backgroundLocks.current.get(id);
      if (!id || !token || cancellingRuns.current.has(token)) return;
      cancellingRuns.current.add(token);
      try {
        await cleoClient.cancelRun(id, token);
      } catch (error) {
        if (backgroundLocks.current.get(id) === token) updateDraft(id, current => ({
          ...current, error: error instanceof Error ? error.message : tr("usecleoworkspace.could_not_stop"),
        }));
      } finally {
        cancellingRuns.current.delete(token);
      }
    };

    const cancelRun = async () => {
      const threadId = activeThreadId;
      const token = threadId ? runLocks.current.get(threadId) : undefined;
      if (!threadId || !token || cancellingRuns.current.has(token)) return;
      cancellingRuns.current.add(token);
      try {
        const cancelled = await cleoClient.cancelRun(threadId, token);
        if (cancelled === false) return; // Recovery polling will reconcile a newer or completed run.
      } catch (error) {
        if (runLocks.current.get(threadId) !== token) return;
        updateThread(threadId, (current) => ({
          ...current,
          items: [...current.items, {
            id: `${threadId}-cancel-error-${Date.now()}`,
            type: "notice",
            tone: "warning",
            title: tr("usecleoworkspace.could_not_stop"),
            detail: error instanceof Error ? error.message : tr("usecleoworkspace.retry_the_stop_operation"),
          }],
        }));
        return;
      } finally {
        cancellingRuns.current.delete(token);
      }
      // A completed stream may already have allowed a newer run to start.
      if (runLocks.current.get(threadId) !== token) return;
      runLocks.current.delete(threadId);
      setRuns(current => { const next = { ...current }; if (next[threadId] === token) delete next[threadId]; return next; });
      setRestoredRuns(current => { const next = { ...current }; if (next[threadId] === token) delete next[threadId]; return next; });
      setRecoveryErrors(current => ({ ...current, [threadId]: "" }));
      questions.finish(threadId);
      setPendingApprovals((current) => current.filter(
        (candidate) => candidate.threadId !== threadId || Boolean(candidate.originThreadId && backgroundLocks.current.has(threadId)),
      ));
      updateThread(threadId, current => ({ ...current, status: "cancelled", steerReady: false }));
      if (historyFor(threadId).isActive(threadId) && historyFor(threadId).isFollowing(threadId)) {
        await historyFor(threadId).load("latest", { keepPosition: true, preserveUnpersisted: true });
      }
    };

    const resolveApproval = async (decision: ApprovalDecision) => {
      const request = activeApproval;
      if (!request) return;
      const key = requestKey(request.threadId, request.id);
      if (approvalSending.current.has(key)) return;
      approvalVersions.current.set(request.threadId, (approvalVersions.current.get(request.threadId) ?? 0) + 1);
      approvalSending.current.add(key);
      setApprovalPending(current => [...current, key]);
      setApprovalErrors(current => ({ ...current, [request.threadId]: "" }));
      try {
        await cleoClient.resolveApproval(request.threadId, request.id, decision);
        setPendingApprovals((current) => current.filter(
          (candidate) => candidate.threadId !== request.threadId || candidate.id !== request.id,
        ));
      } catch (error) {
        setApprovalErrors(current => ({ ...current, [request.threadId]: error instanceof Error ? error.message : tr("usecleoworkspace.could_not_submit_the_approval_decision") }));
      } finally {
        approvalSending.current.delete(key);
        approvalVersions.current.set(request.threadId, (approvalVersions.current.get(request.threadId) ?? 0) + 1);
        setApprovalPending(current => current.filter(value => value !== key));
      }
    };

    const renameThread = async (title: string) => {
      const threadId = activeThreadId;
      if (!threadId || !title.trim()) throw new Error(tr("usecleoworkspace.enter_a_conversation_name"));
      if (runLocks.current.has(threadId)) throw new Error(tr("usecleoworkspace.wait_for_the_current_run_to_finish_before_renaming"));
      const token = crypto.randomUUID();
      runLocks.current.set(threadId, token);
      setStartingKeys(keys => [...keys, threadId]);
      try {
        for await (const event of cleoClient.streamTurn(threadId, `/rename ${title.trim()}`)) {
          if (event.type === "error") throw new Error(event.message);
        }
        const renamed = await cleoClient.loadThread(threadId);
        updateThread(threadId, () => renamed);
      } finally {
        if (runLocks.current.get(threadId) === token) runLocks.current.delete(threadId);
        setStartingKeys(keys => keys.filter(key => key !== threadId));
      }
    };

    const updatePermissions = async (threadId: string, update: RuntimeUpdate) => {
      const pending = pendingSwitchesRef.current[threadId];
      if (pending && update.permissionProvider === pending.provider && update.approval) {
        if (harnessSwitchRef.current.has(threadId)) {
          throw new Error(tr("usecleoworkspace.connecting_to_value_and_handing_off_context", { p0: pending.provider }));
        }
        setPendingSwitch(threadId, { ...pending, permissions: { approval: update.approval, access: update.access } });
        return;
      }
      const runtime = await cleoClient.updateRuntime(threadId, update);
      updateThread(threadId, current => ({ ...current, runtime }));
      if (!update.discardPendingPermissions) rememberPermissions(update.permissionProvider ?? runtime.provider, update.access, update.approval);
    };

    const submitSteer = async (threadId: string, runId: string, text: string, requestId: string,
      attachments: Attachment[], retry = false) => {
      const item = await cleoClient.steerRun(threadId, runId, requestId, text, retry, attachments);
      if (item.type !== "message" || !item.steer || item.steer.id !== requestId
          || item.steer.threadId !== threadId || item.steer.runId !== runId || item.steer.text !== text
          || !sameSteerFiles(attachments, item.steer.attachments)) {
        throw new Error(tr("usecleoworkspace.the_steering_receipt_does_not_match_the_target_run"));
      }
      upsertTimelineItem(threadId, item);
      return item;
    };

    /** Purpose: Deliver one message into the active run. Keep the same request ID on transport retries. */
    const sendSteer = async (text: string, attachments: Attachment[]) => {
      const threadId = activeThreadId;
      const runId = threadId ? runLocks.current.get(threadId) : undefined;
      if (!threadId || !runId || !text.trim() || steeringLocks.current.has(threadId)) return false;
      const previous = steeringRequests.current.get(threadId);
      const requestId = previous?.runId === runId && previous.text === text
        && sameSteerFiles(previous.attachments, attachments) ? previous.id : crypto.randomUUID();
      steeringRequests.current.set(threadId, { id: requestId, runId, text, attachments });
      steeringLocks.current.add(threadId);
      setSteeringThreads(current => [...current, threadId]);
      updateDraft(threadId, current => ({ ...current, error: undefined }));
      try {
        await submitSteer(threadId, runId, text, requestId, attachments);
        touchThread(threadId);
        return true;
      } catch (error) {
        // An acknowledgement can arrive on the stream before the IPC reply is lost.
        // In that case the receipt already owns the message and its attachments.
        if (steeringRequests.current.get(threadId)?.id !== requestId) return true;
        updateDraft(threadId, current => ({ ...current, error: error instanceof Error
          ? tr("usecleoworkspace.value_retrying_will_verify_the_same_message", { p0: error.message }) : tr("usecleoworkspace.submission_is_not_confirmed_retrying_will_verify_the_same_message") }));
        return false;
      } finally {
        steeringLocks.current.delete(threadId);
        setSteeringThreads(current => current.filter(id => id !== threadId));
      }
    };

    const updateQueue = (threadId: string, update: (queue: QueuedMessage[]) => QueuedMessage[]) => {
      setQueues(current => ({ ...current, [threadId]: update(current[threadId] ?? []) }));
    };

    /** Purpose: Hold a message typed during a run. Input: composer text. Output: queue entry; draft cleared. */
    /** Queue a message for after the current run. By default it is the composer's draft (text and
     * attachments), which is then cleared; `fromDraft: false` queues only the given text and leaves
     * the draft alone (review notes sent from the details panel). Returns whether it was queued. */
    const queueMessage = (text: string, { fromDraft = true }: { fromDraft?: boolean } = {}) => {
      const threadId = activeThreadId;
      const prompt = text.trim();
      const attachments = fromDraft ? draft.attachments : [];
      if (!threadId || (!prompt && !attachments.length)) return false;
      updateQueue(threadId, queue => [...queue, { id: crypto.randomUUID(), text: prompt, attachments }]);
      if (fromDraft) updateDraft(draftKey, current => ({ ...current, prompt: "", attachments: [], error: undefined }));
      return true;
    };

    const takeQueued = (id: string) => {
      const threadId = activeThreadId;
      const queued = threadId ? queuesRef.current[threadId]?.find(item => item.id === id) : undefined;
      if (!threadId || !queued) return null;
      updateQueue(threadId, queue => queue.filter(item => item.id !== id));
      return { threadId, queued };
    };

    const removeQueued = (id: string) => { takeQueued(id); };

    /** Purpose: Return a queued message to the composer for further editing. */
    const editQueued = (id: string) => {
      // An unconfirmed message keeps its send's id: as a new draft it could run twice (#210).
      if (queuesRef.current[activeThreadId ?? ""]?.find(item => item.id === id)?.deliveryId) return;
      const taken = takeQueued(id);
      if (!taken) return;
      updateDraft(taken.threadId, current => ({ ...current, error: undefined,
        prompt: current.prompt.trim() ? `${current.prompt}\n\n${taken.queued.text}` : taken.queued.text,
        attachments: mergeAttachments(current.attachments, taken.queued.attachments) }));
    };

    /** Purpose: Steer a queued message into the active run; it returns to the queue if submission fails. */
    const steerQueued = async (id: string) => {
      const threadId = activeThreadId;
      const queue = threadId ? queuesRef.current[threadId] ?? [] : [];
      const position = queue.findIndex(item => item.id === id);
      // An unconfirmed message is not steered in: that would send it under a new id (#210).
      if (!threadId || position < 0 || queue[position].deliveryId
        || steeringLocks.current.has(threadId)) return;
      const queued = queue[position];
      updateQueue(threadId, current => current.filter(item => item.id !== id));
      if (!await sendSteer(queued.text, queued.attachments)) {
        updateQueue(threadId, current => [...current.slice(0, position), queued, ...current.slice(position)]);
      }
    };

    /** Restore both the prompt and its images alongside any newer draft if submission fails. */
    const steerDraft = async (text: string) => {
      const threadId = activeThreadId;
      const { attachments } = draft;
      const prompt = text.trim() || (attachments.length ? tr("conversation.please_analyze_these_attachments") : "");
      if (!threadId || !prompt || steeringLocks.current.has(threadId)) return false;
      updateDraft(draftKey, current => ({ ...current, prompt: "", error: undefined,
        attachments: current.attachments.filter(file => !attachments.some(sent => sent.path === file.path)) }));
      const accepted = await sendSteer(prompt, attachments);
      if (!accepted) updateDraft(threadId, current => ({ ...current,
        prompt: [text, current.prompt].filter(Boolean).join("\n\n"),
        attachments: mergeAttachments(attachments, current.attachments) }));
      return accepted;
    };

    /** Purpose: Send a queued message now when no run is active (for example after a stop). */
    const sendQueued = (id: string) => {
      const taken = runLocks.current.has(activeThreadId ?? "") ? null : takeQueued(id);
      if (!taken) return;
      const thread = snapshotRef.current?.threads.find(item => item.id === taken.threadId);
      if (thread) void sendQueuedMessages(thread, [taken.queued]);
    };

    /** Purpose: Resend an earlier user message after rewinding the conversation to just before it.
     * Input: message ID and edited text. Output: rewound thread and a new turn; refusals throw.
     */
    const editMessage = async (itemId: string, text: string) => {
      const threadId = activeThreadId;
      const prompt = text.trim();
      if (!threadId || !prompt) return;
      if (runLocks.current.has(threadId)) throw new Error(tr("usecleoworkspace.wait_for_the_current_run_to_finish_before_editing_a_message"));
      const rewound = await cleoClient.rewindThread(threadId, itemId);
      updateThread(threadId, () => rewound);
      await sendPrompt(prompt, rewound, { attachments: [] });
    };

    const retrySteer = async (receipt: SteerReceipt) => {
      if (steeringLocks.current.has(receipt.threadId)) return;
      steeringLocks.current.add(receipt.threadId);
      setSteeringThreads(current => [...current, receipt.threadId]);
      try {
        await submitSteer(receipt.threadId, receipt.runId, receipt.text, receipt.id, receipt.attachments ?? [], true);
      } catch (error) {
        updateDraft(receipt.threadId, current => ({ ...current,
          error: error instanceof Error ? error.message : tr("usecleoworkspace.could_not_verify_the_steering_message_try_again"),
        }));
      } finally {
        steeringLocks.current.delete(receipt.threadId);
        setSteeringThreads(current => current.filter(id => id !== receipt.threadId));
      }
    };

    const restoreSteer = (receipt: SteerReceipt) => {
      updateDraft(receipt.threadId, current => ({ ...current, error: undefined,
        prompt: current.prompt.trim() && current.prompt !== receipt.text
          ? `${current.prompt}\n\n${receipt.text}` : receipt.text,
        attachments: mergeAttachments(current.attachments, receipt.attachments ?? []),
      }));
    };

    const updateRuntime = (update: RuntimeUpdate) => {
      const pendingSwitch = activeThreadId ? pendingSwitchesRef.current[activeThreadId] : undefined;
      if (activeThreadId && pendingSwitch && (update.effort || update.serviceTier)) {
        // Effort and speed for a harness that has not been handed off yet travel with the handoff.
        setPendingSwitch(activeThreadId, {
          ...pendingSwitch,
          ...(update.effort ? { effort: update.effort } : {}),
          ...(update.serviceTier ? { serviceTier: update.serviceTier } : {}),
        });
        return;
      }
      if (update.serviceTier) setDraftServiceTier(update.serviceTier);
      if (update.effort) setDraftEffort(update.effort);
      const threadId = activeThreadId;
      if (!threadId) return;
      const selection = selectionRef.current;
      return cleoClient
        .updateRuntime(threadId, update)
        .then((runtime) => {
          updateThread(threadId, current => ({ ...current, runtime }));
        })
        .catch((error: unknown) => {
          if (selectionRef.current !== selection) return;
          loadingRetry.current = () => updateRuntime(update);
          setLoadingError(error instanceof Error ? error.message : tr("usecleoworkspace.could_not_update_run_settings"));
        });
    };

    /** Purpose: Discover models in the task directory without mixing provider responses.
     * Input: harness, project path and explicit refresh. Output: catalog or visible error.
     */
    const loadProductivityModels = async (
      provider: string, projectPath = activeProject?.path, refresh = false, background = false,
    ) => {
      // Picker probes must not replace another provider's loading/error/effort state.
      if (background) return cleoClient.getProductivityModels(provider, projectPath);
      const request = ++modelRequestRef.current;
      const cacheKey = JSON.stringify([provider, projectPath]);
      const cached = refresh ? undefined : modelCacheRef.current.get(cacheKey);
      if (cached) {
        setProductivityModels((current) => ({ ...current, [provider]: cached }));
        setRuntimeModelsError(null);
        setRuntimeModelsLoading(null);
        return cached;
      }
      setRuntimeModelsLoading(provider);
      setRuntimeModelsError(null);
      try {
        const loaded = await cleoClient.getProductivityModels(provider, projectPath);
        modelCacheRef.current.set(cacheKey, loaded);
        if (modelRequestRef.current !== request) {
          // A newer request owns loading and errors, but a harness whose models are still unknown
          // gets them: its effort control waits for them (#221).
          setProductivityModels((current) => current[provider] ? current : { ...current, [provider]: loaded });
          return loaded;
        }
        setProductivityModels((current) => ({ ...current, [provider]: loaded }));
        if (provider === draftProvider) {
          const selectedModel = loaded.models.find((candidate) => candidate.id === draftModel);
          if (selectedModel) {
            setDraftEffort((current) =>
              current && selectedModel.supportedEfforts.includes(current)
                ? current
                : selectedModel.defaultEffort ?? selectedModel.supportedEfforts[0] ?? null,
            );
          }
        }
        return loaded;
      } catch (error) {
        const message = error instanceof Error && error.message ? error.message : tr("usecleoworkspace.could_not_load_the_model_list_try_again");
        if (modelRequestRef.current === request) setRuntimeModelsError(message);
        throw error;
      } finally {
        if (modelRequestRef.current === request) setRuntimeModelsLoading(null);
      }
    };

    /** Purpose: Refresh a task's capabilities after a handoff; the timeline and draft stay in place. */
    const refreshSkills = async (thread: Thread, provider: string) => {
      const projectPath = snapshotRef.current?.projects.find(project => project.id === thread.projectId)?.path
        ?? activeProject?.path;
      try {
        const skills = await cleoClient.getLocalSkills(provider, projectPath);
        updateThread(thread.id, current => ({ ...current, skills }));
      } catch {
        updateDraft(thread.id, current => ({ ...current,
          error: tr("usecleoworkspace.harness_switched_the_skills_list_is_temporarily_unavailable"),
        }));
      }
    };

    /** Purpose: Record which harness and model a task should use from its next message on.
     * Input: the picked harness and model. Output: an existing task keeps running on its live
     * harness and shows the pick as pending; picking the live harness back cancels the pick.
     * The handoff itself happens in sendPrompt. New drafts only change their initial selection.
     */
    const selectProductivityRuntime = (provider: string, model: string) => {
      const selectedModel = productivityModels[provider]?.models.find(
        (candidate) => candidate.id === model,
      );
      if (activeThread?.space === "productivity") {
        const threadId = activeThread.id;
        if (harnessSwitchRef.current.has(threadId)) return;
        const previous = pendingSwitchesRef.current[threadId];
        setPendingSwitch(threadId, nextPendingSwitch(activeThread.runtime, {
          permissions: previous?.provider === provider ? previous.permissions : undefined,
          provider, model, effort: selectedModel?.defaultEffort ?? null,
        }));
        updateDraft(threadId, current => ({ ...current, error: undefined }));
        return;
      }
      setDraftProvider(provider);
      setDraftModel(model);
      setDraftEffort(selectedModel?.defaultEffort ?? null);
    };

    const pickAttachments = async () => {
      const selected = await cleoClient.pickAttachments();
      appendAttachments(selected);
    };

    const prepareAttachments = async (files: File[]) => {
      const selected = await cleoClient.prepareAttachments(files);
      appendAttachments(selected);
    };

    const removeAttachment = (path: string) => {
      updateDraft(draftKey, (current) => ({
        ...current,
        attachments: current.attachments.filter((item) => item.path !== path),
      }));
    };

    const copyText = (value: string) => cleoClient.copyText(value);
    const revealPath = (value: string) => cleoClient.revealPath(value);
    const openLocalPath = (href: string, workspacePath: string) => (
      cleoClient.openLocalPath(href, workspacePath)
    );
    const showLinkMenu = cleoClient.showLinkMenu
      ? (href: string, workspacePath: string) => cleoClient.showLinkMenu!(href, workspacePath) : undefined;
    const copyConfigTemplate = async (kind: "cleo" | "harnesses") => {
      const templates = await cleoClient.getConfigTemplates();
      await cleoClient.copyText(templates[kind]);
    };
    const resetWorkspace = async () => {
      await cleoClient.resetWorkspace();
      await refreshWorkspace(() => cleoClient.loadWorkspace());
    };
    const undoChanges = async () => {
      if (!activeThread || activeThread.space !== "productivity") {
        throw new Error(tr("usecleoworkspace.only_development_tasks_can_revert_git_changes"));
      }
      if (runLocks.current.has(activeThread.id)) {
        throw new Error(tr("usecleoworkspace.the_task_is_running_stop_it_before_reverting"));
      }
      // Undoing the latest turn rewrites files like any git action: it takes the same reservation, so
      // a commit, revert or new task cannot overlap it in this checkout.
      const project = projectById(activeThread.projectId);
      if (project) {
        await resolveRunningRoots(project);
        if (gitMutationBusy(project)) throw new Error(tr("sourcecontrol.checkout_busy"));
      } else if (gitMutations.current.has(activeThread.projectId)) {
        throw new Error(tr("sourcecontrol.checkout_busy"));
      }
      // The reservation is held by project id even when the project is not listed.
      const reservation = activeThread.projectId;
      gitMutations.current.add(reservation);
      try {
        let result: Awaited<ReturnType<typeof cleoClient.undoChanges>>;
        await refreshWorkspace(async () => { result = await cleoClient.undoChanges(activeThread.id); return result.workspace; });
        return result!;
      } finally {
        gitMutations.current.delete(reservation);
      }
    };
    /** Purpose: Run a git action on the current task's folder, then reload what it changed.
     * Input: the operation and its parameters (the folder and task are filled in).
     * Output: the bridge's result; the workspace and the task's change list are refreshed afterwards.
     */
    const runSourceControl = async <T = unknown>(op: SourceControlOp, params: Record<string, unknown> = {}): Promise<T> => {
      const project = activeProject;
      if (!project?.path || project.managed) throw new Error(tr("sourcecontrol.no_repository"));
      const readsHead = op === "checkout" || op === "checkoutOptions";
      const readOnly = readsHead || op === "status" || op === "root" || op === "pullRequest" || op === "listFiles"
        || op === "gitHistory" || op === "gitCommit" || op === "gitPatch";
      // Any task still running in the same checkout could lose or leak work to a revert or commit,
      // and while the action runs no task may start there. Which projects share the checkout is
      // settled with git first, not guessed from folder names.
      if (!readOnly) {
        await resolveRunningRoots(project);
        if (checkoutBusy(project.id) || gitMutationBusy(project)) throw new Error(tr("sourcecontrol.checkout_busy"));
        gitMutations.current.add(project.id);
      }
      try {
        const cwd = activeThread?.cwd ?? project.path;
        const result = await cleoClient.sourceControl<T>(op, { ...params, root: cwd, threadId: activeThread?.id ?? null });
        if (op === "createPullRequest") {
          const sync = (result as { sync?: GitSyncStatus })?.sync;
          if (sync) notifyGraph(cwd, sync);
        }
        if (cwd === project.path && (op === "pullRequest" || op === "createPullRequest" || op === "switchBranch")) {
          const pr = (result as {pullRequest?: {number:number; state:string}} | null)?.pullRequest;
          const number = pr?.state === "OPEN" ? pr.number : null;
          setTabPullRequests(current => current[project.id] === number ? current : {...current, [project.id]:number});
        }
        const root = cwd === project.path && (op === "status" || readsHead) ? (result as { root?: string } | null)?.root : undefined;
        if (root) checkoutRoots.current[normalizedPath(project.path)] = normalizedPath(root);
        if (cwd === project.path && (op === "status" || readsHead)) noteLiveBranch(project, activeThread?.id, result as { repository?: boolean; branch?: string | null } | null);
        if (op === "switchBranch") {
          const { branch } = result as CheckoutOptions;
          setLiveBranches(current => ({ ...current, [project.id]: branch }));
        }
        if (!readOnly) {
          await refreshWorkspace(() => cleoClient.loadWorkspace()).catch(() => {});
          const threadId = activeThread?.id;
          // A background refresh: the user may have moved to another task while git worked (activate=false).
          if (threadId) await cleoClient.loadThread(threadId, false).then(loaded => updateThread(threadId, () => loaded)).catch(() => {});
        }
        return result;
      } finally {
        if (!readOnly) gitMutations.current.delete(project.id);
      }
    };

    const switchWorktree = async (path: string) => {
      if (!activeProject || activeThread?.routingTaskId || activeThread?.workflowSession) throw new Error(tr("checkout.unavailable"));
      const selection = selectionRef.current;
      const options = await runSourceControl<CheckoutOptions>("checkoutOptions");
      if (!options.worktrees.some(tree => tree.path === path) || path === options.root) throw new Error(tr("checkout.unavailable"));
      if (activeThread && (runLocks.current.has(activeThread.id) || backgroundLocks.current.has(activeThread.id))) {
        throw new Error(tr("sourcecontrol.checkout_busy"));
      }
      const existing = snapshotRef.current?.projects.find(p => !p.managed && normalizedPath(p.path) === normalizedPath(path));
      const id = existing?.id ?? (await refreshWorkspace(() => cleoClient.addProject("productivity", path))).selectedProjectId;
      if (!id) throw new Error(tr("checkout.unavailable"));
      if (activeThread) await moveThread(activeThread.id, id);
      else if (selection === selectionRef.current) retargetDraft(id);
    };

    return {
      switchWorktree, activeThread, activeThreadId, activeProject, activeProjectId, activeThreadRuntime, history,
      questions: questions.forThread(activeThread), running, startingRun,
      skills: activeThread?.skills ?? (draftSkills?.key === skillKey ? draftSkills.skills : []),
      attachments: draft.attachments, prompt: draft.prompt, setPrompt,
      sendError: draft.error || (activeThreadId ? recoveryErrors[activeThreadId] : undefined),
      harnessSwitchStatus, pendingHarnessSwitch, activeApproval, approvalPendingId, approvalError,
      sendPrompt, queuedMessages: activeThreadId ? queues[activeThreadId] ?? [] : [],
      queueMessage, steerDraft, steerQueued, sendQueued, editQueued, removeQueued, editMessage, retrySteer, restoreSteer,
      steeringBusy: activeThreadId ? steeringThreads.includes(activeThreadId) : false,
      renameThread, cancelRun, cancelBackground, resolveApproval, updateRuntime, updatePermissions,
      loadProductivityModels, selectProductivityRuntime, pickAttachments, prepareAttachments, removeAttachment,
      copyText, revealPath, openLocalPath, showLinkMenu, copyConfigTemplate, undoChanges, runSourceControl, resetWorkspace,
    };
  }

  /** Purpose: Start the draft as a task isolated in a new git worktree of the draft's project.
   * Input: the prompt. Output: a `cleo/<slug>` worktree is created and added as a project, the draft
   * moves there, and the prompt is sent once the move has rendered (see the effect below).
   */
  const sendInWorktree = async (prompt: string) => {
    const project = activeProject;
    if (!project?.path || project.managed || activeThreadId !== null) return focused.sendPrompt(prompt);
    // One worktree per send: a second Enter while git is still working does nothing.
    if (creatingWorktreeRef.current) return false;
    creatingWorktreeRef.current = true;
    setCreatingWorktree(true);
    const selection = selectionRef.current;
    try {
      const worktree = await cleoClient.sourceControl<{ path: string; branch: string }>("createWorktree", { root: project.path, name: prompt });
      const refreshed = await refreshWorkspace(() => cleoClient.addProject("productivity", worktree.path));
      const projectId = refreshed.selectedProjectId;
      if (!projectId) throw new Error(tr("usecleoworkspace.folder_added_but_its_project_could_not_be_located_select_it_in_the_project_list"));
      // If the user moved elsewhere meanwhile, the worktree stays listed but the draft is not pulled along.
      if (selectionRef.current !== selection) return false;
      pendingWorktreeSend.current = { projectId, prompt };
      retargetDraft(projectId);
      return true;
    } finally {
      creatingWorktreeRef.current = false;
      setCreatingWorktree(false);
    }
  };
  const creatingWorktreeRef = useRef(false);
  const [creatingWorktree, setCreatingWorktree] = useState(false);
  const [tabPullRequests, setTabPullRequests] = useState<Record<string, number | null>>({});
  /** The branch git last reported for each project's folder (null: detached HEAD). It can differ
   * from the workspace's own record when the checkout was switched outside Cleo; until the two agree,
   * review notes are neither shown nor added (see App). */
  const [liveBranches, setLiveBranches] = useState<Record<string, string | null>>({});
  const reconciledBranch = useRef("");
  const noteLiveBranch = (project: Project, threadId: string | undefined, status: { repository?: boolean; branch?: string | null } | null) => {
    if (!status?.repository) return;
    const branch = status.branch || null;
    setLiveBranches((current) => current[project.id] === branch ? current : { ...current, [project.id]: branch });
    // Compared with the workspace's record as it is now, not as it was when git was asked: the record
    // may have been reloaded meanwhile (a switch A → B → A must reload again on the way back).
    const recorded = snapshotRef.current?.projects.find((item) => item.id === project.id) ?? project;
    if (projectBranchName(recorded.branch) === branch) { reconciledBranch.current = ""; return; }
    // Reload once per newly seen branch, so the project's branch and the task's changes catch up together.
    const key = `${project.id}|${branch}`;
    if (reconciledBranch.current === key) return;
    reconciledBranch.current = key;
    void refreshWorkspace(() => cleoClient.loadWorkspace()).catch(() => {});
    if (threadId && !runLocks.current.has(threadId) && !backgroundLocks.current.has(threadId)) {
      const version = threadVersions.current.get(threadId);
      void cleoClient.loadThread(threadId, false).then(loaded => {
        if (version === threadVersions.current.get(threadId) && !runLocks.current.has(threadId)
            && loaded.projectId === project.id) updateThread(threadId, () => loaded);
      }).catch(() => {});
    }
  };
  /** Purpose: Ask git for the current task's branch again and, if the workspace's record still
   * differs, reload the workspace again (the once-per-branch limit is lifted for this request). */
  const recheckBranch = async () => {
    reconciledBranch.current = "";
    await focused.runSourceControl("status").catch(() => {});
  };
  /** Each checkout's top folder by project path ("" outside git), learned from git. */
  const checkoutRoots = useRef<Record<string, string>>({});
  const [, setRootsVersion] = useState(0);
  /** Purpose: Learn (once) which working tree a project's folder belongs to. */
  const resolveCheckoutRoot = async (project: Project | undefined) => {
    if (!project?.path || project.managed || project.space !== "productivity") return;
    const key = normalizedPath(project.path);
    if (key in checkoutRoots.current) return;
    try {
      const answer = await cleoClient.sourceControl<{ root: string | null }>("root", { root: project.path });
      checkoutRoots.current[key] = answer?.root ? normalizedPath(answer.root) : "";
      setRootsVersion(version => version + 1);
    } catch { /* unknown stays unknown: the containment fallback applies */ }
  };
  // Every development project's working tree is looked up when the project list changes, so
  // projects that share one checkout (a repository and its subfolders) are known to do so.
  const projectPathsKey = snapshot?.projects.map(project => project.path).join("\n") ?? "";
  useEffect(() => {
    for (const project of snapshot?.projects ?? []) void resolveCheckoutRoot(project);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPathsKey]);
  /** Before a git action or a guarded send: the roots of every project involved are known. */
  const resolveRunningRoots = async (project: Project) => {
    const involved = [project, ...[...gitMutations.current].map(projectById),
      ...(snapshot?.threads ?? []).filter(thread => thread.status === "running" || backgroundLocks.current.has(thread.id) || runLocks.current.has(thread.id)).map(thread => projectById(thread.projectId)),
      // New tasks still being created hold their project too.
      ...[...runLocks.current.keys()].filter(key => key.startsWith("new:productivity:")).map(key => projectById(key.slice("new:productivity:".length)))];
    await Promise.all(involved.map(resolveCheckoutRoot));
  };
  /** Projects with a git action in flight: no task may start in their checkout until it ends. */
  const gitMutations = useRef(new Set<string>());
  /** Purpose: Tell whether two projects work in the same git working tree.
   * Input: two projects. Output: true when git said they share a top folder, or (before git has
   * answered for both) when one folder contains the other outside a Cleo worktree. */
  const sameCheckout = (a: Project, b: Project) => {
    if (a.id === b.id) return true;
    if (!a.path || !b.path) return false;
    const left = normalizedPath(a.path);
    const right = normalizedPath(b.path);
    const [rootA, rootB] = [checkoutRoots.current[left], checkoutRoots.current[right]];
    if (rootA !== undefined && rootB !== undefined) return Boolean(rootA) && rootA === rootB;
    const contains = (outer: string, inner: string) => inner === outer
      || (inner.startsWith(`${outer}/`) && !inner.slice(outer.length).includes("/.cleo/worktrees/"));
    return contains(left, right) || contains(right, left);
  };
  const projectById = (projectId: string) => snapshot?.projects.find(project => project.id === projectId);
  /** True while a conversation is running — or a new task is starting — in the given project's
   * checkout (any project sharing it). A starting draft holds a "new:productivity:<project>" lock. */
  const checkoutBusy = (projectId: string) => {
    const project = projectById(projectId);
    if (!project) return false;
    const shares = (otherId: string) => {
      if (otherId === projectId) return true;
      const other = projectById(otherId);
      return Boolean(other && sameCheckout(project, other));
    };
    const starting = [...runLocks.current.keys()].some(key => key.startsWith("new:productivity:") && shares(key.slice("new:productivity:".length)));
    return starting || Boolean(snapshot?.threads.some(thread => (thread.status === "running" || backgroundLocks.current.has(thread.id) || runLocks.current.has(thread.id)) && shares(thread.projectId)));
  };
  /** True while a git action runs in the given project's checkout. */
  const gitMutationBusy = (project: Project) => [...gitMutations.current].some(id => {
    const other = projectById(id);
    return Boolean(other && sameCheckout(project, other));
  });
  /** Remove a Cleo worktree project: the folder through git (refusing uncommitted work unless forced),
   * then the project; the parent repository is selected afterwards so nothing points at the removed folder. */
  const removeWorktreeProject = async (projectToRemove: Project, force = false) => {
    await resolveRunningRoots(projectToRemove);
    if (checkoutBusy(projectToRemove.id) || gitMutationBusy(projectToRemove)) throw new Error(tr("sourcecontrol.checkout_busy"));
    // Removal is a git action like any other: no task may start in this worktree meanwhile.
    gitMutations.current.add(projectToRemove.id);
    try {
      await cleoClient.sourceControl("removeWorktree", { root: projectToRemove.path, force });
    } finally {
      gitMutations.current.delete(projectToRemove.id);
    }
    const wasSelected = activeProjectId === projectToRemove.id;
    const refreshed = await refreshWorkspace(() => cleoClient.removeProject(projectToRemove.id));
    if (!wasSelected) return;
    const parentPath = normalizedPath(projectToRemove.path ?? "").split("/.cleo/worktrees/")[0];
    const parent = refreshed.projects.find(project => project.space === "productivity" && project.path && normalizedPath(project.path) === parentPath)
      ?? refreshed.projects.find(project => project.space === "productivity");
    selectionRef.current += 1;
    setActiveProjectId(parent?.id ?? "");
    setActiveThreadId(refreshed.threads.find(thread => thread.projectId === parent?.id && thread.space === "productivity")?.id ?? null);
  };
  const pendingWorktreeSend = useRef<{ projectId: string; prompt: string } | null>(null);
  useEffect(() => {
    const pending = pendingWorktreeSend.current;
    if (!pending || pending.projectId !== activeProjectId || activeThreadId !== null) return;
    pendingWorktreeSend.current = null;
    void focused.sendPrompt(pending.prompt);
  }, [activeProjectId, activeThreadId]);

  /** Purpose: Bring back conversations kept by an earlier reset; they return as standalone tasks. */
  const restoreChatHistory = async () => {
    const refreshed = await refreshWorkspace(() => cleoClient.restoreChatBackups());
    const restored = refreshed.threads.find((thread) => thread.id === refreshed.activeThreadId);
    if (restored) {
      setActiveProjectId(restored.projectId);
      setActiveThreadId(restored.id);
    }
    return refreshed;
  };
  const moveThread = async (threadId: string, projectId: string) => {
    if (runLocks.current.has(threadId)) {
      throw new Error(tr("usecleoworkspace.wait_for_the_current_run_to_finish_before_moving"));
    }
    const selection = selectionRef.current;
    const refreshed = await refreshWorkspace(() => cleoClient.moveThread(threadId, projectId));
    const moved = refreshed.threads.find((thread) => thread.id === threadId);
    if (moved && !moved.items.length && visibleIds.current.includes(threadId)) selectThread(threadId, false);
    // Stay on the same thread; only its project (and so the sidebar group) changed.
    if (moved && selection === selectionRef.current && activeThreadId === threadId) setActiveProjectId(moved.projectId);
    return refreshed;
  };
  const deleteThread = async (threadId: string) => {
    if (runLocks.current.has(threadId)) {
      throw new Error(tr("usecleoworkspace.a_running_thread_cannot_be_deleted_stop_it_first"));
    }
    const deleted = snapshot?.threads.find((thread) => thread.id === threadId);
    const deletedWasActive = activeThreadId === threadId;
    selectionRef.current += 1;
    const refreshed = await refreshWorkspace(() => cleoClient.deleteThread(threadId));
    setPendingSwitch(threadId, null);
    // Its queued messages go with it, the saved unconfirmed ones included.
    setQueues(current => {
      const { [threadId]: _deleted, ...others } = current;
      return others;
    });
    if (deletedWasActive) {
      const replacement = refreshed.threads.find(
        (thread) =>
          thread.id === refreshed.activeThreadId && thread.space === deleted?.space,
      ) ?? refreshed.threads.find(
        (thread) =>
          thread.space === deleted?.space && thread.projectId === deleted?.projectId,
      ) ?? refreshed.threads.find((thread) => thread.space === deleted?.space);
      setActiveThreadId(replacement?.id ?? null);
      if (replacement) {
        setActiveProjectId(replacement.projectId);
      }
    }
    return refreshed;
  };
  const removeProject = async (projectId: string) => {
    const removed = snapshot?.projects.find((project) => project.id === projectId);
    if (!removed) throw new Error(tr("usecleoworkspace.could_not_find_the_project_to_remove"));
    const refreshed = await refreshWorkspace(() => cleoClient.removeProject(projectId));
    const preservedProject = refreshed.projects.find(
      (project) => project.id === activeProjectId,
    );
    if (preservedProject && activeProjectId !== projectId) return refreshed;
    const replacementProject = refreshed.projects.find(
      (project) => project.space === removed.space,
    );
    const replacementThread = replacementProject
      ? refreshed.threads.find((thread) => thread.projectId === replacementProject.id)
      : undefined;
    setActiveProjectId(replacementProject?.id ?? "");
    setActiveThreadId(replacementThread?.id ?? null);
    return refreshed;
  };
  /** Archived work leaves the snapshot with its subtasks: what was open moves to the nearest
   * conversation still listed, as deleting does. */
  const leaveHidden = (refreshed: WorkspaceSnapshot) => {
    const current = snapshot?.threads.find(thread => thread.id === activeThreadId);
    const projectGone = !refreshed.projects.some(project => project.id === activeProjectId);
    const threadGone = Boolean(activeThreadId && !refreshed.threads.some(thread => thread.id === activeThreadId));
    if (!projectGone && !threadGone) return;
    const space = current?.space ?? activeSpace;
    const projectId = projectGone ? refreshed.projects.find(project => project.space === space)?.id ?? "" : activeProjectId;
    const replacement = refreshed.threads.find(thread => thread.space === space && thread.projectId === projectId && !thread.parentId)
      ?? refreshed.threads.find(thread => thread.space === space && !thread.parentId);
    selectionRef.current += 1;
    setActiveProjectId(replacement?.projectId ?? projectId);
    setActiveThreadId(replacement?.id ?? null);
  };
  const archive = async (operation: () => Promise<WorkspaceSnapshot>) => {
    const listed = new Set(snapshot?.threads.map(thread => thread.id));
    const refreshed = await refreshWorkspace(operation);
    forgetRemoved(listed, refreshed);
    leaveHidden(refreshed);
    return refreshed;
  };
  const archiveThread = async (threadId: string) => {
    if (runLocks.current.has(threadId)) throw new Error(tr("sidebar.archive_blocked"));
    return archive(() => cleoClient.archiveThread(threadId));
  };
  const archiveProject = (projectId: string) => archive(() => cleoClient.archiveProject(projectId));
  const unarchiveThread = (threadId: string) => refreshWorkspace(() => cleoClient.unarchiveThread(threadId));
  const unarchiveProject = (projectId: string) => refreshWorkspace(() => cleoClient.unarchiveProject(projectId));
  /** Delete an archived conversation, or remove an archived project; neither is in the snapshot. */
  const deleteArchived = async (kind: "project" | "thread", id: string) => {
    if (kind === "project") return refreshWorkspace(() => cleoClient.removeProject(id));
    const refreshed = await refreshWorkspace(() => cleoClient.deleteThread(id));
    setQueues(current => {
      const { [id]: _deleted, ...others } = current;
      return others;
    });
    return refreshed;
  };
  const loadModelSettings = async () => {
    setModelSettingsLoading(true);
    setModelSettingsError(null);
    try {
      const loaded = await cleoClient.getModelSettings();
      setModelSettings(loaded);
      return loaded;
    } catch (error) {
      setModelSettingsError(error instanceof Error ? error.message : tr("usecleoworkspace.could_not_load_model_configuration"));
      throw error;
    } finally {
      setModelSettingsLoading(false);
    }
  };
  const applyModelSettings: ApplyModelSettings = async (operation) => {
    setModelSettingsLoading(true);
    try {
      const saved = await operation();
      setModelSettings(saved);
      return saved;
    } finally {
      setModelSettingsLoading(false);
    }
  };
  // A worker's approval marks the worker, or its owner while the worker is not listed yet.
  const listed = new Set(snapshot?.threads.map(thread => thread.id));
  const waitingAt = (request: ApprovalRequest) => listed.has(approvalOrigin(request)) ? approvalOrigin(request) : request.threadId;
  const waitingFor = (thread: Thread) => pendingApprovals.some(request => waitingAt(request) === thread.id) ? "approval" as const
    : questions.pending.some(request => request.threadId === thread.id) ? "question" as const : undefined;

  const panes = visible.map((thread, i) => conversationFor(thread,
    thread?.projectId ?? (i === tabs.focus ? activeProjectId : tabs.draftProject), histories[i]));
  const focused = panes[tabs.focus];
  return {
    ...focused, panes, tabs, changeTabs,
    refreshLanguage,
    snapshot: snapshot && { ...snapshot, threads: snapshot.threads.map(thread => ({
      ...thread, status: backgroundRuns[thread.id] ? "running" as const : thread.status, waitingFor: waitingFor(thread),
    })) },
    loadingError,
    clearLoadingError,
    retryLoading,
    activeSpace,
    unreadThreadIds,
    markThreadRead,
    runningThreadIds,
    anyRunning,
    draftRuntime,
    modelSettings,
    modelSettingsLoading,
    modelSettingsError,
    runtimeCatalog,
    refreshSwarmMode,
    productivityModels,
    runtimeModelsLoading,
    runtimeModelsError,
    pendingApprovals,
    retargetDraft,
    selectThread,
    createThread: startNewThread,
    chooseWorkspace,
    choosingWorkspace,
    setDraftPermissions,
    liveBranches,
    tabPullRequests,
    recheckBranch,
    sendInWorktree,
    creatingWorktree,
    checkoutBusy,
    removeWorktreeProject,
    restoreChatHistory,
    deleteThread,
    moveThread,
    removeProject,
    archiveThread,
    archiveProject,
    unarchiveThread,
    unarchiveProject,
    deleteArchived,
    listArchived: () => cleoClient.listArchived(),
    loadModelSettings,
    applyModelSettings,
  };
}
