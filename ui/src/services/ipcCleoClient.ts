import type {
  MemorySourceSettings,
  MemorySourcesState,
  HarnessSyncResult,
  HarnessSyncStatus,
  HarnessUsage,
  LocalSkill,
  Attachment,
  ApprovalDecision,
  AgentInstructions,
  CleoClient,
  CreateThreadOptions,
  ModelProfileInput,
  ModelSettings,
  BackgroundMemorySettings,
  BackgroundMemoryState,
  ModelConnectionInput,
  ModelConnectionProbe,
  SubscriptionRuntime,
  SubscriptionLogin,
  ProductivityModelCatalog,
  RuntimeCatalog,
  ConfigStatus,
  MemoryReviewAction,
  MemoryReviewDetails,
  MemoryReviewSource,
  PreferenceEdit,
  RuntimeProfile,
  HarnessPermissions,
  RuntimeUpdate,
  StreamEvent,
  TaskUsage,
  Thread,
  ThreadSpace,
  UndoChangesResult,
  SourceControlOp,
  WorkspaceSnapshot,
  TimelinePage,
  TimelineContent,
  TimelineItem,
  QuestionRequest,
} from "../types";

import { IpcGitHubClient } from "./ipcGitHub";
import { IpcUsageClient } from "./ipcUsage";
import { IpcWorkflowClient } from "./ipcWorkflows";

export class IpcCleoClient implements CleoClient {
  private readonly bridge = window.cleoDesktop!;
  readonly workflows = new IpcWorkflowClient((method, params) => this.bridge.request(method, params));
  readonly usage = new IpcUsageClient((method, params) => this.bridge.request(method, params));
  listSwarms(threadId: string): ReturnType<CleoClient["listSwarms"]> {
    return this.bridge.request("list_swarms", { thread_id: threadId });
  }
  readonly github = new IpcGitHubClient((op, params) => this.sourceControl(op, params));

  getUiLanguage(): Promise<"zh-CN" | "en"> {
    return this.bridge.getUiLanguage?.() ?? Promise.resolve(window.cleoWindow?.language ?? "zh-CN");
  }

  setUiLanguage(language: "zh-CN" | "en"): Promise<"zh-CN" | "en"> {
    return this.bridge.request("set_ui_language", { language });
  }

  setUiTheme(theme: "dark" | "light"): Promise<"dark" | "light"> {
    return this.bridge.request("set_ui_theme", { theme });
  }

  getRoutingSettings(refresh = false): Promise<import("../routing-types").RoutingSettings> {
    return this.bridge.request("get_routing_settings", { refresh });
  }

  saveRoutingSettings(update: import("../routing-types").RoutingSettingsUpdate): Promise<import("../routing-types").RoutingSettings> {
    return this.bridge.request("save_routing_settings", { update });
  }

  submitRoutingFeedback(update: import("../routing-types").RoutingFeedback): Promise<import("../routing-types").RoutingSettings> {
    return this.bridge.request("submit_routing_feedback", { update });
  }

  refreshRoutingBenchmarks(): Promise<import("../routing-types").RoutingSettings> {
    return this.bridge.request("refresh_routing_benchmarks");
  }

  saveBenchmarkConnection(update: import("../routing-types").BenchmarkConnectionUpdate): Promise<import("../routing-types").RoutingSettings> {
    return this.bridge.request("save_benchmark_connection", { update });
  }

  getHarnessUsage(provider: string): Promise<HarnessUsage> {
    return this.bridge.request("get_harness_usage", { provider });
  }

  getLocalSkills(provider: string, projectPath?: string): Promise<LocalSkill[]> {
    return this.bridge.request("get_local_skills", { provider, project_path: projectPath });
  }

  getHarnessSync(): Promise<HarnessSyncStatus[]> {
    return this.bridge.request("get_harness_sync");
  }

  syncHarnessItems(harness: string, direction: "import" | "export", items: string[], settings = false): Promise<HarnessSyncResult> {
    return this.bridge.request("sync_harness_items", { harness, direction, items, settings });
  }

  async loadWorkspace(): Promise<WorkspaceSnapshot> {
    return this.bridge.request("load_workspace");
  }

  loadMemory(): Promise<Pick<WorkspaceSnapshot, "memories" | "memoryOverview">> {
    return this.bridge.request("load_memory");
  }

  async loadThread(threadId: string, activate = true): Promise<Thread> {
    return this.bridge.request("load_thread", { thread_id: threadId, ...(!activate ? { activate: false } : {}) });
  }

  loadTaskUsage(threadId: string): Promise<TaskUsage> {
    return this.bridge.request("load_task_usage", { thread_id: threadId });
  }

  loadTimeline(threadId: string, direction = "latest" as "latest" | "before" | "after" | "around", cursor?: string, position?: number, lead?: number): Promise<TimelinePage> {
    return this.bridge.request("load_timeline", { thread_id: threadId, direction, cursor,
      ...(position !== undefined ? { position } : {}), ...(lead !== undefined ? { lead } : {}) });
  }

  readTimelineContent(threadId: string, itemId: string, field: string, offset: number): Promise<TimelineContent> {
    return this.bridge.request("read_timeline_content", { thread_id: threadId, item_id: itemId, field, offset });
  }

  getPendingQuestions(threadId: string): Promise<QuestionRequest[]> {
    return this.bridge.request("get_pending_questions", { thread_id: threadId });
  }

  async resolveQuestion(threadId: string, questionId: string, answers: Record<string, string[]>): Promise<void> {
    await this.bridge.request("resolve_question", { thread_id: threadId, question_id: questionId, answers });
  }

  async createThread(
    space: ThreadSpace,
    projectId: string,
    options: CreateThreadOptions = {},
  ): Promise<Thread> {
    return this.bridge.request("create_thread", {
      space,
      project_id_value: projectId,
      project_path: options.projectPath,
      provider: options.provider,
      model: options.model,
      effort: options.effort,
      service_tier: options.serviceTier,
      routing_mode: options.routingMode,
      profile_id: options.profileId,
      access: options.access,
      approval: options.approval,
    });
  }

  async deleteThread(threadId: string): Promise<WorkspaceSnapshot> {
    return this.bridge.request("delete_thread", { thread_id: threadId });
  }

  async moveThread(threadId: string, projectId: string): Promise<WorkspaceSnapshot> {
    return this.bridge.request("move_thread", { thread_id: threadId, project_id_value: projectId });
  }

  async addProject(space: ThreadSpace, projectPath: string): Promise<WorkspaceSnapshot> {
    return this.bridge.request("add_project", { space, project_path: projectPath });
  }

  async removeProject(projectId: string): Promise<WorkspaceSnapshot> {
    return this.bridge.request("remove_project", { project_id_value: projectId });
  }

  async restoreChatBackups(): Promise<WorkspaceSnapshot> {
    return this.bridge.request("restore_chat_backups");
  }

  async *streamTurn(
    threadId: string,
    prompt: string,
    attachments: Attachment[] = [],
    runId?: string,
    timing?: import("../types").SendTiming,
  ): AsyncGenerator<StreamEvent> {
    const streamId = `${threadId}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const events: StreamEvent[] = [];
    let wake: (() => void) | null = null;
    let complete = false;
    let failure: unknown = null;
    const unsubscribe = this.bridge.onStreamEvent((payload) => {
      if (payload.streamId !== streamId) return;
      events.push(payload.event as StreamEvent);
      wake?.();
      wake = null;
    });
    void this.bridge
      .request(
        "stream_turn",
        { thread_id: threadId, prompt, attachments, ...(runId ? { run_id: runId } : {}),
          ...(timing ? { timing } : {}) },
        streamId,
      )
      .catch((error: unknown) => {
        failure = error;
      })
      .finally(() => {
        complete = true;
        wake?.();
        wake = null;
      });

    try {
      while (!complete || events.length) {
        if (!events.length) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        yield events.shift()!;
      }
      if (failure) throw failure;
    } finally {
      unsubscribe();
    }
  }

  async cancelRun(threadId: string, runId?: string): Promise<boolean> {
    const result = await this.bridge.request<{ cancelled: boolean }>("cancel_run", {
      thread_id: threadId, ...(runId ? { run_id: runId } : {}),
    });
    return result.cancelled;
  }

  prepareThread(threadId: string): Promise<{ preparing: boolean }> {
    return this.bridge.request("prepare_thread", { thread_id: threadId });
  }

  prepareDraft(projectId: string, options: CreateThreadOptions): Promise<{ preparing: boolean }> {
    return this.bridge.request("prepare_draft", {
      project_id_value: projectId,
      project_path: options.projectPath,
      provider: options.provider,
      model: options.model,
      effort: options.effort,
      service_tier: options.serviceTier,
      access: options.access,
      approval: options.approval,
    });
  }

  syncNativeHistory(threadId: string): Promise<{ imported: number; error?: string }> {
    return this.bridge.request("sync_native_history", { thread_id: threadId });
  }

  releaseIdleSessions(): Promise<{ released: string[] }> {
    return this.bridge.request("release_idle_sessions", {});
  }

  getTiming(timingId: string): Promise<import("../types").TimingDetails> {
    return this.bridge.request("get_timing", { timing_id: timingId });
  }

  steerRun(threadId: string, runId: string, requestId: string, text: string, retry = false): Promise<TimelineItem> {
    return this.bridge.request("steer_run", {
      thread_id: threadId, run_id: runId, request_id: requestId, text, retry,
    });
  }

  rewindThread(threadId: string, itemId: string): Promise<Thread> {
    return this.bridge.request("rewind_thread", { thread_id: threadId, item_id: itemId });
  }

  async resolveApproval(
    threadId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<void> {
    await this.bridge.request("resolve_approval", {
      thread_id: threadId,
      approval_id: approvalId,
      decision,
    });
  }

  async updateRuntime(
    threadId: string,
    update: RuntimeUpdate,
  ): Promise<RuntimeProfile> {
    return this.bridge.request("update_runtime", { thread_id: threadId, update });
  }

  switchHarness(threadId: string, provider: string, model: string, effort?: RuntimeProfile["effort"], permissions?: HarnessPermissions): Promise<RuntimeProfile> {
    return this.bridge.request("switch_harness", { thread_id: threadId, provider, model, effort, ...permissions });
  }

  pickAttachments(): Promise<Attachment[]> {
    return this.bridge.pickAttachments();
  }

  prepareAttachments(files: File[]): Promise<Attachment[]> {
    return this.bridge.prepareAttachments(files);
  }

  pickWorkspace(): Promise<string | null> {
    return this.bridge.pickWorkspace();
  }

  async copyText(value: string): Promise<void> {
    await this.bridge.copyText(value);
  }

  async revealPath(value: string): Promise<void> {
    await this.bridge.revealPath(value);
  }

  async openLocalPath(href: string, workspacePath: string): Promise<void> {
    await this.bridge.openLocalPath(href, workspacePath);
  }

  async showLinkMenu(href: string, workspacePath: string): Promise<void> {
    await this.bridge.showLinkMenu(href, workspacePath);
  }

  getConfigTemplates(): Promise<{ cleo: string; harnesses: string }> {
    return this.bridge.request("get_config_templates");
  }

  getAgentInstructions(): Promise<AgentInstructions> {
    return this.bridge.request("get_agent_instructions");
  }

  getModelSettings(): Promise<ModelSettings> {
    return this.bridge.request("get_model_settings");
  }

  getRuntimeCatalog(): Promise<RuntimeCatalog> {
    return this.bridge.request("get_runtime_catalog");
  }

  getConfigStatus(): Promise<ConfigStatus | null> {
    return this.bridge.request("get_config_status");
  }

  getProductivityModels(
    provider: string,
    projectPath?: string,
  ): Promise<ProductivityModelCatalog> {
    return this.bridge.request("get_productivity_models", {
      provider,
      project_path: projectPath,
    });
  }

  saveModelProfile(profile: ModelProfileInput): Promise<ModelSettings> {
    return this.bridge.request("save_model_profile", { profile });
  }

  saveDreamSettings(selection: string, model?: string): Promise<ModelSettings> {
    return this.bridge.request("save_dream_settings", { selection, model });
  }
  getBackgroundMemoryState(): Promise<BackgroundMemoryState> {
    return this.bridge.request("get_background_memory_state");
  }
  getMemorySources(): Promise<MemorySourcesState> {
    return this.bridge.request("get_memory_sources");
  }
  saveMemorySources(settings: MemorySourceSettings): Promise<MemorySourcesState> {
    return this.bridge.request("save_memory_sources", { settings });
  }
  saveBackgroundMemorySettings(settings: BackgroundMemorySettings): Promise<BackgroundMemoryState> {
    return this.bridge.request("save_background_memory_settings", { ...settings });
  }
  checkModelConnection(connection: Partial<ModelConnectionInput> & { profileId?: string }): Promise<ModelConnectionProbe> {
    return this.bridge.request("check_model_connection", { connection });
  }
  createModelConnection(connection: ModelConnectionInput): Promise<ModelSettings> {
    return this.bridge.request("create_model_connection", { connection });
  }
  selectChatModel(profileId: string, model: string): Promise<ModelSettings> {
    return this.bridge.request("select_chat_model", { profile_id: profileId, model });
  }
  renameModelConnection(profileId: string, label: string): Promise<ModelSettings> {
    return this.bridge.request("rename_model_connection", { profile_id: profileId, label });
  }
  removeModelConnection(profileId: string): Promise<ModelSettings> {
    return this.bridge.request("remove_model_connection", { profile_id: profileId });
  }
  getSubscriptionCatalog(): Promise<SubscriptionRuntime[]> {
    return this.bridge.request("get_subscription_catalog");
  }
  checkSubscription(profile: ModelProfileInput): Promise<{ status: string; models: string[] }> {
    return this.bridge.request("check_subscription", { profile });
  }
  startSubscriptionLogin(profile: ModelProfileInput): Promise<SubscriptionLogin> {
    return this.bridge.request("start_subscription_login", { profile });
  }
  readSubscriptionLogin(loginId: string): Promise<SubscriptionLogin> {
    return this.bridge.request("read_subscription_login", { login_id: loginId });
  }
  cancelSubscriptionLogin(loginId: string): Promise<SubscriptionLogin> {
    return this.bridge.request("cancel_subscription_login", { login_id: loginId });
  }

  saveAgentInstructions(content: string): Promise<AgentInstructions> {
    return this.bridge.request("save_agent_instructions", { content });
  }

  editPreference(change: PreferenceEdit): Promise<void> {
    return this.bridge.request("edit_preference", change);
  }

  getMemoryReviewDetails(source: MemoryReviewSource): Promise<MemoryReviewDetails> {
    return this.bridge.request("get_memory_review_details", {
      space: source.space,
      project: source.project,
      session_id: source.session_id,
    });
  }

  reviewMemorySource(
    source: MemoryReviewSource,
    action: MemoryReviewAction,
  ): Promise<WorkspaceSnapshot> {
    return this.bridge.request("review_memory_source", {
      space: source.space,
      project: source.project,
      session_id: source.session_id,
      action,
    });
  }

  undoChanges(threadId: string): Promise<UndoChangesResult> {
    return this.bridge.request("undo_changes", { thread_id: threadId });
  }

  sourceControl<T = unknown>(op: SourceControlOp, params: Record<string, unknown>): Promise<T> {
    if (!window.cleoDesktop?.git) return Promise.reject(new Error("Source control needs the Cleo desktop app."));
    return window.cleoDesktop.git<T>(op, params);
  }

  async resetWorkspace(): Promise<void> {
    await this.bridge.request("reset_workspace");
  }
}
