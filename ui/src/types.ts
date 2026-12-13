export type WorkspaceSpace = "chat" | "productivity" | "memory";
export type ThreadSpace = Exclude<WorkspaceSpace, "memory">;
export type ThreadStatus = "idle" | "running" | "completed" | "attention";

export type UpdatePhase =
  | "unsupported"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "updated"
  | "install-failed"
  | "error";

export interface UpdateState {
  checkedAt?: number;
  releases?: { tag: string; title: string; prerelease: boolean; reason: string | null }[];
  selectedTag?: string | null;
  selectedPrerelease?: boolean;
  currentPrerelease?: boolean;
  phase: UpdatePhase;
  currentVersion: string;
  latestVersion: string | null;
  downloadedBytes: number;
  totalBytes: number;
  error: string | null;
  operationBusy?: boolean;
  blocksTasks?: boolean;
  installBlocked?: string | null;
  /** What installing is doing after the download (#190); `runtime` carries the installer's own stage in `installDetail`. */
  installStage?: "preparing" | "downloading" | "verifying" | "extracting" | "runtime" | "restarting" | null;
  installDetail?: { stage?: string; done?: number | null; total?: number | null; bytes?: number | null; totalBytes?: number | null } | null;
  dependencies?: { phase: string; error: string | null };
}

export type StorageEntryKind = "runtime-namespace" | "online-runtime" | "package-cache" | "install-scratch"
  | "release-download" | "build" | "backup" | "user-data" | "unknown";

/** One Cleo-owned directory with the desktop's keep-or-reclaim decision and its reason. */
export interface StorageEntry {
  id: string;
  kind: StorageEntryKind;
  path: string;
  bytes: number;
  action: "keep" | "reclaim";
  /** Automatic entries go on every healthy startup; manual ones only when the user asks. */
  policy?: "automatic" | "manual";
  reason: string;
  version?: string | null;
  snapshots?: number;
  /** Online runtimes: whether a program provably uses it, it is provably retired, or nobody can tell. */
  ownership?: "in-use" | "retired" | "unknown";
  /** Programs that still use the entry, each with the kind of evidence that found them. */
  owners?: { label: string; evidence: string }[];
  /** Observations behind a retirement, for example a registered installation that moved on. */
  evidence?: { kind: string; detail: string }[];
  /** Online runtimes of unknown ownership that the user may reclaim after confirming (#141). */
  confirmable?: boolean;
  /** In another runtime root than the current program's: reclaimable only from a Cleo that runs from that root. */
  elsewhere?: boolean;
  /** Which directory instance the user is looking at; a confirmation applies to that instance only. */
  instance?: string | null;
}

export interface StorageInventory {
  computedAt: number;
  dataHome: string;
  controlRoot: string;
  entries: StorageEntry[];
  totalBytes: number;
  reclaimableBytes: number;
  automaticBytes: number;
  /** Entry ids whose last deletion failed (for example a Windows file lock); retried on the next cleanup. */
  pending: string[];
  /** `freedBytes`/`estimatedBytes`: scanned file sizes of what was deleted; `diskFreedBytes`: measured free-space change, when known. */
  lastCleanup: { at: number; removed: number; failed: number; freedBytes: number; estimatedBytes?: number; diskFreedBytes?: number | null; manual: boolean } | null;
}

export interface StorageReclaimResult {
  removed: string[];
  failed: { id: string; error: string }[];
  freedBytes: number;
  estimatedBytes?: number;
  diskFreedBytes?: number | null;
  inventory: StorageInventory;
}

export interface Project {
  id: string;
  space?: ThreadSpace;
  name: string;
  path: string;
  branch?: string;
  dirtyFiles?: number;
  accent: string;
  removable?: boolean;
  /** Binds no user folder (the development general project); the path is Cleo-internal. */
  managed?: boolean;
}

export interface PlanStep {
  label: string;
  status: "pending" | "running" | "done";
}

export interface UserQuestion {
  id: string;
  header: string;
  question: string;
  multiple: boolean;
  secret?: boolean;
  options: { label: string; description: string }[];
}

export interface QuestionRequest {
  order?: number;
  cursor?: string;
  id: string;
  threadId: string;
  provider: string;
  nativeId?: string;
  questions: UserQuestion[];
  status: "pending" | "answered" | "cancelled" | "unavailable";
  answers?: Record<string, string[]>;
}

export interface TimelinePageInfo {
  before: string;
  after: string;
  hasBefore: boolean;
  hasAfter: boolean;
  total: number;
  revision: string;
}
export interface TimelinePage extends TimelinePageInfo { items: TimelineItem[] }
export interface TimelineContent { text: string; offset: number; next: number; total: number }

export interface SteerReceipt {
  id: string;
  threadId: string;
  runId: string;
  turnId?: string | null;
  text: string;
  mode: "native" | "boundary";
  status: "queued" | "sending" | "received" | "failed" | "cancelled" | "uncertain";
  revision: number;
  retryable: boolean;
  error?: string | null;
  createdAt: string;
}

export type TimelineItem = {
  timing?: TimingSummary;
  timingError?: string | null;
  order?: number;
  turnId?: string;
  turnHasAnswer?: boolean;
  cursor?: string;
  more?: Record<string, number>;
} & (
  | {
      id: string;
      type: "message";
      role: "user" | "assistant";
      content: string;
      time: string;
      steer?: SteerReceipt;
      /** Files the user sent with this message; the agent received them separately. */
      attachments?: Attachment[];
      /** The saved preferences this turn was given (recorded by the backend before the turn ran). */
      memoryContext?: { count: number; entries: { id: string; content: string }[] };
    }
  | {
      id: string;
      type: "thought";
      content: string;
      status: "running" | "done";
    }
  | {
      id: string;
      type: "plan";
      title: string;
      steps: PlanStep[];
    }
  | {
      id: string;
      type: "tool";
      name: string;
      command: string;
      status: "running" | "done" | "error";
      output?: string;
      /** A finished command's exit code and duration, when the harness reports them. */
      exitCode?: number;
      durationMs?: number;
      permission?: { source: string; policy: string; decision: string };
      approvalAudit?: boolean;
    }
  | {
      id: string;
      type: "notice";
      tone: "info" | "success" | "warning";
      title: string;
      detail: string;
    }
  | { id: string; type: "question"; request: QuestionRequest }
  /** A workflow started in this conversation; replaced by a newer copy as the run advances. */
  | { id: string; type: "workflow"; run: import("./workflow-types").WorkflowRun }
  /** A workflow an agent wrote for the user: shown for them to look at and add to their library. */
  | { id: string; type: "workflow-proposal"; definition: import("./workflow-types").WorkflowDefinition }
);

export interface ChangeFile {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  diff: string;
}

export type SourceControlOp = "status" | "root" | "revertFile" | "revertHunk" | "commit" | "push" | "createPullRequest" | "pullRequest"
  | "listFiles" | "createWorktree" | "removeWorktree" | "githubRepositories" | "githubPullRequests" | "githubIssues";

/** What the review toolbar needs to know about a task's repository. */
export interface SourceControlStatus {
  repository: boolean;
  /** The working tree's top folder: projects in one checkout share it. */
  root?: string;
  branch?: string | null;
  upstream?: string | null;
  /** Commits not on the remote: against the upstream, or against the remote's default branch
   * for a branch that was never pushed. `null` when it cannot be told. */
  ahead?: number | null;
  behind?: number;
  changedFiles?: number;
  remote?: string | null;
  canCreatePullRequest?: boolean;
}

/** The open pull request for the task's branch, as GitHub reports it. */
export interface PullRequestStatus {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED" | string;
  url: string;
  draft: boolean;
  checks: { passed: number; failed: number; pending: number };
}

/** Files of the task's repository for @-mentions (tracked plus untracked, ignored files left out). */
export interface RepositoryFiles {
  repository: boolean;
  files: string[];
  truncated?: boolean;
}

export interface ChangeSet {
  id: string;
  title: string;
  createdAt: string;
  changes: ChangeFile[];
}

/** Context occupancy: the input side of the latest request against the window the harness reports. */
export interface Usage {
  used: number | null;
  limit: number;
  input: number | null;
  output: number | null;
}

/** One usage window of the account a harness is signed in to: its length, percent used, reset (epoch seconds), and what a narrower window is for. */
export interface HarnessUsageWindow {
  minutes: number | null;
  percent: number;
  resetsAt: number | null;
  scope: string | null;
}

export interface HarnessUsage {
  windows: HarnessUsageWindow[];
}

export interface LocalSkill {
  name: string;
  command: string;
  source: string;
  path: string;
}

/** One skill, agent, command, rule, prompt or instruction file compared across both sides. */
export interface HarnessSyncItem {
  id: string;
  kind: string;
  name: string;
  state: "same" | "different" | "local_only" | "cleo_only";
}

/** Native harness state shared by Cleo and the installed Claude/Codex client. */
export interface HarnessSyncStatus {
  harness: "claude" | "codex";
  localPath: string;
  localExists: boolean;
  cleoPath: string;
  sharedHome?: boolean;
  items: HarnessSyncItem[];
  settings: { file: string; missingInCleo: string[] };
}

export interface HarnessSyncResult {
  copied: string[];
  skipped: string[];
}

export interface TaskUsage {
  total: number | null; input: number | null; output: number | null;
  reportedCalls: number; missingCalls: number; complete: boolean;
  referenceUsd?: number | null;
  breakdown?: { role: string; part?: string; provider?: string; model?: string; total: number | null }[];
  taskId?: string;
  taskNumber?: number;
  title?: string;
  abstract?: string;
  abstractSource?: "evaluator" | "request_excerpt";
  coverage?: "full_task" | "since_tracking";
  boundaryReason?: string;
  scope?: "task" | "session_history";
  boundaryStatus?: "initial" | "confirmed" | "unknown" | "cancelled" | "legacy" | "disabled";
  models?: { provider?: string; model?: string; total: number | null; input: number | null; output: number | null;
    reportedCalls?: number; missingCalls?: number; referenceUsd?: number | null;
    priceSource?: string | null; priceAsOf?: string | null;
    priceBasis?: string | null;
    priceMatch?: string | null;
    parts?: { part: string; total: number | null }[] }[];
  history?: TaskUsage[];
}

export interface SwarmTask {
  id: string; part: string; after: string[];
  status: "queued" | "running" | "completed" | "failed" | "blocked" | "cancelled";
  threadId?: string; attempts: number; error?: string; provider?: string; output?: string;
}

export interface SwarmRun {
  planned?: boolean;
  id: string; status: string; manual: boolean; createdAt: number; updatedAt: number;
  concurrency: number; tasks: SwarmTask[];
}

export interface Thread {
  canUndo?: boolean;
  /** User turns the current native session can rewind; editing one resends from there. */
  editableTurnIds?: string[];
  currentTiming?: TimingSummary | null;
  timingError?: string | null;
  steerReady?: boolean;
  activeRunId?: string | null;
  pendingApprovals?: ApprovalRequest[];
  waitingFor?: "approval" | "question";
  skills?: LocalSkill[];
  /** For a subtask that subtask routing delegated: the conversation that started it. */
  parentId?: string | null;
  routingTaskId?: string | null;
  /** For the session of a workflow node: which run, node and session it is. Its parent is the
   * conversation the workflow runs in, and it is listed under that conversation. */
  workflowSession?: { runId: string; nodeId: string; sessionId: string } | null;
  id: string;
  space: ThreadSpace;
  projectId: string;
  title: string;
  summary: string;
  updatedAt: string;
  /** Epoch ms of the last message the user sent it, else of its creation; the sidebar lists the
   * latest first (#248). Opening it, its replies and runs nobody sent leave it. */
  lastQueryAt?: number;
  status: ThreadStatus;
  items: TimelineItem[];
  history?: TimelinePageInfo;
  pendingQuestions?: QuestionRequest[];
  changes: ChangeFile[];
  changeHistory?: ChangeSet[];
  usage: Usage;
  taskUsage?: TaskUsage;
  runtime?: RuntimeProfile;
  terminal?: string[];
}

export interface Attachment {
  name: string;
  path: string;
  mimeType: string;
  size: number;
  base64?: string;
  /** Small data-URL preview for images, shown on the chip before and after sending. */
  thumbnail?: string;
}

/** A message typed while a run is active; sent next unless steered into the run first. */
/** When a send began in the window (#183): epoch ms of the click and of the request, and what the
 * window did in between (for example creating the task), in ms. */
export interface SendTiming {
  clickedAt: number;
  requestedAt: number;
  stages?: Record<string, number>;
}

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: Attachment[];
  /** The operation a retry belongs to: a message whose delivery was unknown keeps its first
   * send's id, so the backend runs it at most once (#210). */
  deliveryId?: string;
}

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export interface ApprovalRequest {
  title?: string;
  decisionLabels?: Partial<Record<ApprovalDecision, string>>;
  id: string;
  kind: "command" | "file_change" | "permissions" | "elicitation";
  method: string;
  threadId: string;
  turnId: string;
  itemId: string;
  command: string;
  cwd: string;
  reason: string;
  availableDecisions: ApprovalDecision[];
  commandActions: Array<Record<string, unknown>>;
  permissions: Record<string, unknown> | null;
  grantRoot: string | null;
  startedAtMs: number | null;
  mode?: string;
  url?: string | null;
  unsupportedReason?: string | null;
}

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

/** A Codex speed: standard ("default"), Fast or Ultrafast. */
export type ServiceTier = "default" | "fast" | "ultrafast";

/** A speed a model offers beyond standard, with the harness catalog's own wording. */
export interface ServiceTierOption {
  id: Exclude<ServiceTier, "default">;
  label: string;
  description: string;
}

export interface MemoryEntry {
  id: string;
  scope: "project" | "preference";
  title: string;
  content: string;
  source: string;
  updatedAt: string;
}

export interface HarnessPermissions { approval: string; access?: string }

export interface RuntimeProfile {
  routingMode?: "manual" | "auto";
  routingPermissionPreset?: "inherit" | "ask" | "review" | "full";
  steerMode?: "native" | "boundary";
  settingsRevision?: number;
  permissionOptions?: {
    access: { value: string; label: string; description: string; disabledReason?: string | null }[];
    approval: { value: string; label: string; description: string; disabledReason?: string | null }[];
    presets?: { value: string; label: string; description: string;
      update: HarnessPermissions; disabledReason?: string | null }[];
    reason?: string;
  };
  pendingPermissions?: { provider: string; access?: string | null; approval?: string | null } | null;
  handoffStatus?: "prepared" | "submitted" | "completed" | null;
  supportsQuestions?: boolean;
  profileId?: string;
  provider: string;
  model: string;
  models?: string[];
  effort: ReasoningEffort | null;
  serviceTier?: ServiceTier | null;
  supportsFastMode?: boolean;
  access: string;
  approval: string;
  contextWindow?: number;
  editable?: boolean;
}

export type RuntimeUpdate = Partial<Pick<RuntimeProfile, "model" | "effort" | "serviceTier" | "access" | "approval" | "profileId" | "routingMode">> & {
  discardPendingPermissions?: boolean;
  permissionProvider?: string;
};

export interface RuntimeModelOption {
  id: string;
  label: string;
  description: string;
  isDefault: boolean;
  defaultEffort: ReasoningEffort | null;
  supportedEfforts: ReasoningEffort[];
  /** Speeds beyond standard; absent when the harness catalog does not say. */
  serviceTiers?: ServiceTierOption[];
}

export interface NonProductivityProfileOption {
  id: string;
  label?: string;
  provider: string;
  model: string;
  maxTokens: number;
  active: boolean;
}

export type ProductivityProviderType = "codex_sdk" | "claude_sdk" | "acp" | "antigravity_sdk";

export interface ProductivityProviderOption {
  id: string;
  type: ProductivityProviderType;
  defaultModel: string | null;
  modelSource: "dynamic" | "config";
  defaultPermissions?: HarnessPermissions;
  /** The permission presets a draft can pick before its session exists. */
  permissionOptions?: RuntimeProfile["permissionOptions"];
}

export interface RuntimeCatalog {
  defaultRoutingMode?: "manual" | "auto";
  nonProductivityProfiles: NonProductivityProfileOption[];
  productivityProviders: ProductivityProviderOption[];
  defaultNonProductivityProfile: string;
  defaultProductivityProvider: string;
}

export interface ProductivityModelCatalog {
  provider: string;
  source: "sdk" | "acp" | "config";
  models: RuntimeModelOption[];
}

export interface CreateThreadOptions {
  routingMode?: "manual" | "auto";
  projectPath?: string;
  provider?: string;
  model?: string;
  effort?: ReasoningEffort;
  serviceTier?: ServiceTier;
  profileId?: string;
  /** Permission preset chosen in the draft; applied to the new session before its first turn. */
  access?: string;
  approval?: string;
}

export interface ModelProfileSummary {
  displayName?: string;
  models?: string[];
  backend?: string;
  executable?: string;
  name: string;
  provider: string;
  model: string;
  baseUrl: string | null;
  maxTokens: number;
  hasApiKey: boolean;
}

export interface ModelSettings {
  activeDreamModel?: string;
  dreamEnabled?: boolean;
  profiles: ModelProfileSummary[];
  activeAgent: string;
  activeDreamAgent: string;
}

export interface BackgroundMemorySettings {
  enabled: boolean;
  intervalMinutes: number;
  pendingThreshold: number;
}

export interface MemorySourceSettings {
  sync_enabled: boolean;
  disabled_sources: string[];
  sources: { id: string; kind: "codex" | "claude" | "markdown"; root: string; project_path: string | null }[];
}

export interface MemorySourcesState {
  settings: MemorySourceSettings;
  sources: { id: string; kind: string; root: string; enabled: boolean; installed: boolean;
    detected: boolean; configured: boolean; readable_memory: boolean; status: string;
    error?: string; native_auto_update?: { generation: string; note?: string };
    native_migration?: { report_path: string; status: string; status_counts: Record<string, number>;
      originals_retained: boolean; resume_verification: string } | null }[];
}

export interface BackgroundMemoryState extends BackgroundMemorySettings {
  dreamEnabled: boolean;
  running: boolean;
  status: "idle" | "running" | "failed" | "cancelled";
  lastError: string | null;
  pendingCount: number;
  lastRunAt: string | null;
}

export interface AgentInstructions {
  path: string;
  content: string;
  exists: boolean;
}

export interface ModelProfileInput {
  displayName?: string;
  models?: string[];
  backend?: string;
  executable?: string;
  name: string;
  provider: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  maxTokens: number;
  activateAgent: boolean;
  activateDreamAgent: boolean;
}

export interface SubscriptionRuntime {
  backend: string;
  label: string;
  login: string;
  docs: string;
}

export interface SubscriptionLogin {
  id: string;
  status: "pending" | "completed" | "failed" | "cancelled";
  output: string;
  url: string | null;
}

export interface ModelConnectionInput {
  displayName: string;
  backend: string;
  provider: string;
  apiKey: string;
  baseUrl: string;
  executable: string;
  models: string[];
}

export interface ModelConnectionProbe {
  status: "connected" | "manual";
  models: string[];
  message?: string;
}

export type ApplyModelSettings = (operation: () => Promise<ModelSettings>) => Promise<ModelSettings>;

export interface MemoryOverviewEntry {
  history?: Array<{ commit: string; created_at: string; summary: string }>;
  id: string;
  scope: "project";
  space: "non_productivity" | "productivity" | null;
  project: string | null;
  category: string;
  title: string;
  content: string;
  confidence: number;
  importance: number;
  tags: string[];
  evidence: MemoryEvidence[];
  evidence_count: number;
  updated_at: string;
}

export interface MemoryEvidence {
  space: "non_productivity" | "productivity";
  project: string;
  session_id: string;
  event_id: string;
  observed_at: string;
}

export type PreferenceEdit = {
  space: MemoryEvidence["space"];
  project: string;
  original: string;
  /** Only null removes a preference. */
  replacement: string | null;
};

export interface MemoryProjectSummary {
  space: "non_productivity" | "productivity";
  project: string;
  memory_count: number;
  updated_at: string;
}

export interface MemoryReviewSource {
  title?: string;
  id: string;
  space: "non_productivity" | "productivity";
  project: string;
  session_id: string;
  status: "pending" | "failed";
  source_version: number;
  last_event_seq: number;
  failure_count: number;
  last_error: string | null;
  updated_at: string;
}

export interface MemoryReviewEvent {
  id: string;
  type: string;
  content: unknown;
  created_at: string | null;
  metadata: Record<string, unknown>;
}

export interface MemoryReviewDetails {
  id: string;
  source_version: number;
  event_count: number;
  events: MemoryReviewEvent[];
  omitted_events: Array<{
    id: string;
    seq: number;
    type: string;
    actor: string;
    created_at: string | null;
  }>;
}

export type MemoryViewMode = "all" | "projects" | "pending" | "lessons";
export type MemoryReviewAction = "consolidate" | "skip";

export interface MemoryOverview {
  timings?: TimingSummary[];
  timingError?: string | null;
  schema_version: 1;
  issues?: Array<{ space: string; project: string; error: string; questions?: string[] }>;
  summary: {
    active_memories: number;
    project_memories: number;
    project_scopes: number;
    pending_sources: number;
  };
  dream_agent: {
    status: "idle" | "running" | "attention";
    last_processed_at: string | null;
    pending_count: number;
    running_count: number;
    failed_count: number;
  };
  project_summaries: MemoryProjectSummary[];
  review_sources: MemoryReviewSource[];
  entries: MemoryOverviewEntry[];
}

export interface WorkspaceSnapshot {
  selectedProjectId?: string;
  projects: Project[];
  threads: Thread[];
  memories: MemoryEntry[];
  memoryOverview: MemoryOverview;
  runtime: RuntimeProfile;
  activeThreadId?: string | null;
  activeSpace?: ThreadSpace;
  backend?: {
    connected: boolean;
    mode: "local" | "mock";
    commands: Record<ThreadSpace, string[]>;
    recoverableChatBackups?: number;
    // Set by backends that apply configuration changes without restarting.
    hotReload?: boolean;
    config?: ConfigStatus | null;
  };
}

export interface ConfigStatus {
  version: number;
  error: string | null;
  restartRequired: boolean;
}

export interface UndoChangesResult {
  restoredFiles: number;
  workspace: WorkspaceSnapshot;
}

export type StreamEvent =
  | { type: "timing"; timing: TimingSummary }
  | { type: "upsert-item"; item: TimelineItem }
  | { type: "turn-started"; item: TimelineItem }
  | { type: "question-request"; request: QuestionRequest }
  | { type: "question-resolved"; request: Pick<QuestionRequest, "id" | "status" | "answers"> }
  | { type: "changes"; changes: ChangeFile[] }
  | { type: "change-history"; changeSet: ChangeSet }
  | { type: "usage"; usage: Usage }
  | { type: "task-usage"; usage: TaskUsage }
  | { type: "runtime"; runtime: RuntimeProfile }
  | { type: "terminal"; chunk: string }
  | { type: "refresh"; activeThreadId: string; space: ThreadSpace }
  | { type: "navigate-space"; space: ThreadSpace }
  | { type: "request-attachment" }
  | { type: "approval-request"; request: ApprovalRequest }
  | { type: "approval-resolved"; response: { id: string; decision: ApprovalDecision } }
  /** What a workflow node says and does, carried by the run of the conversation the workflow
   * runs in and addressed to the node's own session. */
  | { type: "node-event"; threadId: string; event: { type: "upsert-item" | "turn-started"; item: TimelineItem } }
  | { type: "done"; summary: string }
  /** The user's message reached the backend: the conversation moves to the top of its folder. */
  | { type: "queried"; lastQueryAt: number }
  /** Whether the harness got this message (#183, #210): "not-received" means nothing ran and the
   * message may be sent again; "unknown" means it must not be resent before Cleo checks. */
  | { type: "delivery"; status: "received" | "not-received" | "unknown" | "already-delivered" }
  | { type: "error"; message: string };

export interface CleoClient {
  getUiLanguage(): Promise<"zh-CN" | "en">;
  setUiLanguage(language: "zh-CN" | "en"): Promise<"zh-CN" | "en">;
  /** Keep the chosen theme outside the window's storage; absent where the window is all there is. */
  setUiTheme?(theme: "dark" | "light"): Promise<"dark" | "light">;
  getTiming(timingId: string): Promise<TimingDetails>;
  /** Open a development task's harness session in the background while a message is written. */
  prepareThread(threadId: string): Promise<{ preparing: boolean }>;
  /** Open the session a new development task would start with, while it is still a draft.
   * Takes what `createThread` will be given; nothing is created until that is called. */
  prepareDraft(projectId: string, options: CreateThreadOptions): Promise<{ preparing: boolean }>;
  /** Add turns another client ran in the task's native session; reads it without resuming. */
  syncNativeHistory(threadId: string): Promise<{ imported: number; error?: string }>;
  /** Let go of idle harness sessions only one process may write (Codex), for other clients. */
  releaseIdleSessions(): Promise<{ released: string[] }>;
  loadWorkspace(): Promise<WorkspaceSnapshot>;
  listSwarms(threadId: string): Promise<SwarmRun[]>;
  loadMemory(): Promise<Pick<WorkspaceSnapshot, "memories" | "memoryOverview">>;
  loadThread(threadId: string, activate?: boolean): Promise<Thread>;
  /** What the conversation's task has consumed. Read apart from the thread: it sums the whole event log. */
  loadTaskUsage(threadId: string): Promise<TaskUsage>;
  /** An `around` page holds the item at order `position` whatever its size, up to `lead` items
   * before it and as many after it as the page has room for. */
  loadTimeline(threadId: string, direction?: "latest" | "before" | "after" | "around", cursor?: string, position?: number, lead?: number): Promise<TimelinePage>;
  readTimelineContent(threadId: string, itemId: string, field: string, offset: number): Promise<TimelineContent>;
  getPendingQuestions(threadId: string): Promise<QuestionRequest[]>;
  resolveQuestion(threadId: string, questionId: string, answers: Record<string, string[]>): Promise<void>;
  createThread(space: ThreadSpace, projectId: string, options?: CreateThreadOptions): Promise<Thread>;
  deleteThread(threadId: string): Promise<WorkspaceSnapshot>;
  /** Move an existing thread into another project of the same space, keeping its history. */
  moveThread(threadId: string, projectId: string): Promise<WorkspaceSnapshot>;
  addProject(space: ThreadSpace, projectPath: string): Promise<WorkspaceSnapshot>;
  removeProject(projectId: string): Promise<WorkspaceSnapshot>;
  restoreChatBackups(): Promise<WorkspaceSnapshot>;
  streamTurn(threadId: string, prompt: string, attachments?: Attachment[], runId?: string, timing?: SendTiming): AsyncGenerator<StreamEvent>;
  cancelRun(threadId: string, runId?: string): Promise<boolean>;
  steerRun(threadId: string, runId: string, requestId: string, text: string, retry?: boolean): Promise<TimelineItem>;
  rewindThread(threadId: string, itemId: string): Promise<Thread>;
  resolveApproval(threadId: string, approvalId: string, decision: ApprovalDecision): Promise<void>;
  updateRuntime(threadId: string, update: RuntimeUpdate): Promise<RuntimeProfile>;
  switchHarness(threadId: string, provider: string, model: string, effort?: RuntimeProfile["effort"], permissions?: HarnessPermissions): Promise<RuntimeProfile>;
  pickAttachments(): Promise<Attachment[]>;
  prepareAttachments(files: File[]): Promise<Attachment[]>;
  pickWorkspace(): Promise<string | null>;
  copyText(value: string): Promise<void>;
  revealPath(value: string): Promise<void>;
  openLocalPath(href: string, workspacePath: string): Promise<void>;
  /** The system menu for a right-clicked message link (#216); absent outside the desktop app. */
  showLinkMenu?(href: string, workspacePath: string): Promise<void>;
  getConfigTemplates(): Promise<{ cleo: string; harnesses: string }>;
  getAgentInstructions(): Promise<AgentInstructions>;
  getModelSettings(): Promise<ModelSettings>;
  getRoutingSettings(refresh?: boolean): Promise<import("./routing-types").RoutingSettings>;
  saveRoutingSettings(update: import("./routing-types").RoutingSettingsUpdate): Promise<import("./routing-types").RoutingSettings>;
  submitRoutingFeedback(update: import("./routing-types").RoutingFeedback): Promise<import("./routing-types").RoutingSettings>;
  refreshRoutingBenchmarks(): Promise<import("./routing-types").RoutingSettings>;
  saveBenchmarkConnection(update: import("./routing-types").BenchmarkConnectionUpdate): Promise<import("./routing-types").RoutingSettings>;
  getRuntimeCatalog(): Promise<RuntimeCatalog>;
  getConfigStatus(): Promise<ConfigStatus | null>;
  getProductivityModels(provider: string, projectPath?: string): Promise<ProductivityModelCatalog>;
  getHarnessUsage(provider: string): Promise<HarnessUsage>;
  getLocalSkills(provider: string, projectPath?: string): Promise<LocalSkill[]>;
  getHarnessSync(): Promise<HarnessSyncStatus[]>;
  syncHarnessItems(harness: string, direction: "import" | "export", items: string[], settings?: boolean): Promise<HarnessSyncResult>;
  saveModelProfile(profile: ModelProfileInput): Promise<ModelSettings>;
  saveDreamSettings(selection: string, model?: string): Promise<ModelSettings>;
  getBackgroundMemoryState(): Promise<BackgroundMemoryState>;
  getMemorySources(): Promise<MemorySourcesState>;
  saveMemorySources(settings: MemorySourceSettings): Promise<MemorySourcesState>;
  saveBackgroundMemorySettings(settings: BackgroundMemorySettings): Promise<BackgroundMemoryState>;
  checkModelConnection(connection: Partial<ModelConnectionInput> & { profileId?: string }): Promise<ModelConnectionProbe>;
  createModelConnection(connection: ModelConnectionInput): Promise<ModelSettings>;
  selectChatModel(profileId: string, model: string): Promise<ModelSettings>;
  renameModelConnection(profileId: string, label: string): Promise<ModelSettings>;
  removeModelConnection(profileId: string): Promise<ModelSettings>;
  getSubscriptionCatalog(): Promise<SubscriptionRuntime[]>;
  checkSubscription(profile: ModelProfileInput): Promise<{ status: string; models: string[] }>;
  startSubscriptionLogin(profile: ModelProfileInput): Promise<SubscriptionLogin>;
  readSubscriptionLogin(loginId: string): Promise<SubscriptionLogin>;
  cancelSubscriptionLogin(loginId: string): Promise<SubscriptionLogin>;
  saveAgentInstructions(content: string): Promise<AgentInstructions>;
  editPreference(change: PreferenceEdit): Promise<void>;
  getMemoryReviewDetails(source: MemoryReviewSource): Promise<MemoryReviewDetails>;
  reviewMemorySource(
    source: MemoryReviewSource,
    action: MemoryReviewAction,
  ): Promise<WorkspaceSnapshot>;
  undoChanges(threadId: string): Promise<UndoChangesResult>;
  /** Git actions on a task's folder (status, revert a file, commit, push, pull request, worktree). */
  sourceControl<T = unknown>(op: SourceControlOp, params: Record<string, unknown>): Promise<T>;
  resetWorkspace(): Promise<void>;
  /** Custom workflows. Absent on a backend that does not run them, and the page is not offered. */
  readonly workflows?: import("./workflow-types").WorkflowClient;
  /** Pull requests and issues of the projects' repositories. Absent where GitHub is not read. */
  readonly github?: import("./github-types").GitHubClient;
  /** Token use over a period. Absent on a backend that keeps no usage report. */
  readonly usage?: import("./usage-types").UsageClient;
}

export interface TimingSummary {
  title?: string | null;
  id: string;
  sessionId: string;
  space: string;
  project: string;
  kind: "reply" | "dream";
  turnId: string | null;
  createdAt: string;
  updatedAt: string;
  status: "running" | "completed" | "failed" | "cancelled" | "unconfirmed" | "skipped" | "needs_clarification" | "pending";
  elapsedMs: number;
  phase: string | null;
  /** The phase in each interface language; absent in records written before #163. */
  phaseLabels?: Record<string, string> | null;
  unavailable: string[];
  unavailableLabels?: Record<string, string>[];
  /** Where and why the attempt failed (#163); absent in older records and in other outcomes. */
  failure?: { kind: string; reason: string; spanId: string | null; stage: string | null;
    stageLabels?: Record<string, string> };
  persistenceError: string | null;
}

export interface TimingDetails extends TimingSummary {
  accumulatedMs: number;
  attempts: TimingSummary[];
  spans: { id: string; ordinal: number; label: string; labels?: Record<string, string>; category: string;
    parentId: string | null; elapsedMs: number; status: TimingSummary["status"] }[];
}
