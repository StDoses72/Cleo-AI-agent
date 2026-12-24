import type {
  HarnessSyncResult,
  HarnessSyncStatus,
  HarnessUsage,
  CleoClient,
  ArchivedItems,
  Attachment,
  ApprovalDecision,
  CreateThreadOptions,
  ModelProfileInput,
  ModelSettings,
  ModelConnectionInput,
  ModelConnectionProbe,
  SubscriptionRuntime,
  SubscriptionLogin,
  ProductivityModelCatalog,
  RuntimeCatalog,
  ConfigStatus,
  RuntimeProfile,
  HarnessPermissions,
  RuntimeUpdate,
  StreamEvent,
  TaskUsage,
  Thread,
  ThreadSpace,
  TimelineItem,
  UndoChangesResult,
  SourceControlOp,
  WorkspaceSnapshot,
  TimelinePage,
  TimelineContent,
  QuestionRequest,
} from "../types";
import { t as tr } from "../../electron/i18n.mjs";
import { mockThumbnail, permissionPresets, snapshot, swarms as seededSwarms, uiChanges } from "./mockData";
import { runtimeWithPendingSwitch } from "../harness-handoff";
import { MockWorkflowClient } from "./mockWorkflows";
import { MockGitHubClient } from "./mockGitHub";
import { MockUsageClient } from "./mockUsage";
import { displayCommand, workflowCommand, workflowNeeds } from "../workflow-command";
import type { WorkflowRun } from "../workflow-types";
import type { LocalSkill } from "../types";

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));

const clone = <T,>(value: T): T => structuredClone(value);


/** What a workflow hands back, as the reply's Markdown: bullets become list items and other lines their own paragraphs. */
const workflowReply = (result: string) => result.replace(/^· /gm, "- ").replace(/\n(?!- |\d+\. |\n)/g, "\n\n");

export class MockCleoClient implements CleoClient {
  readonly workflows = new MockWorkflowClient((thread, id) => this.swarms.get(thread)?.find(run => run.id === id));
  private readonly swarms = new Map<string, import("../types").SwarmRun[]>(Object.entries(clone(seededSwarms)));
  async listSwarms(threadId: string) { return clone(this.swarms.get(threadId) ?? []); }
  readonly github = new MockGitHubClient();
  readonly usage = new MockUsageClient();
  /** Settles once the conversations that open with a workflow run in them are in place. */
  private readonly seeded = this.seedWorkflowConversations();
  async getUiLanguage(): Promise<"zh-CN" | "en"> {
    return localStorage.getItem("cleo-mock-ui-language") === "en" ? "en" : "zh-CN";
  }

  async setUiLanguage(language: "zh-CN" | "en"): Promise<"zh-CN" | "en"> {
    localStorage.setItem("cleo-mock-ui-language", language);
    return language;
  }

  private routingSettings: import("../routing-types").RoutingSettings = {
    revision: "mock", preference: "quality", defaultMode: "auto",
    candidates: [{ id: "codex/demo@high", provider: "codex", backend: "codex_sdk", model: "demo",
      effort: "high", enabled: true, tier: "strong", available: true, costType: "subscription",
      checkedAt: null, statusReason: null, benchmarkMatch: "benchmark_missing", benchmarkVersion: null }],
    benchmark: { source: null, retrievedAt: null, stale: true, error: "benchmark_cache_missing", recordCount: 0, keyConfigured: false },
    recentTasks: [],
  };

  async getRoutingSettings(): Promise<import("../routing-types").RoutingSettings> {
    return clone(this.routingSettings);
  }

  async saveBenchmarkConnection(): Promise<import("../routing-types").RoutingSettings> {
    throw new Error("演示环境不保存密钥，请使用真实本地配置预览。");
  }

  async saveRoutingSettings(update: import("../routing-types").RoutingSettingsUpdate): Promise<import("../routing-types").RoutingSettings> {
    this.routingSettings = { ...this.routingSettings, ...update,
      candidates: this.routingSettings.candidates.map(item => ({ ...item, ...update.candidates.find(value => value.id === item.id) })) };
    return this.getRoutingSettings();
  }

  async refreshRoutingBenchmarks(): Promise<import("../routing-types").RoutingSettings> {
    return this.getRoutingSettings();
  }
  private harnessSync: HarnessSyncStatus[] = [
    { harness: "claude", localPath: "C:\\Users\\demo\\.claude", localExists: true, cleoPath: "C:\\Users\\demo\\.claude", sharedHome: true,
      items: [
        { id: "skills/grill", kind: "skills", name: "grill", state: "same" },
        { id: "skills/eli5", kind: "skills", name: "eli5", state: "same" },
      ], settings: { file: "settings.json", missingInCleo: [] } },
    { harness: "codex", localPath: "C:\\Users\\demo\\.codex", localExists: true, cleoPath: "C:\\Users\\demo\\.codex", sharedHome: true,
      items: [{ id: "rules/default.rules", kind: "rules", name: "default.rules", state: "same" }],
      settings: { file: "config.toml", missingInCleo: [] } },
  ];
  private modelSettings: ModelSettings = {
    profiles: [
      { name: "deepseek-flash", displayName: "DeepSeek · 日常", provider: "openai", model: "deepseek-v4-flash", models: ["deepseek-v4-flash", "deepseek-reasoner"], baseUrl: "https://api.deepseek.com", maxTokens: 100000, hasApiKey: true },
      { name: "kimi", displayName: "Moonshot · 个人", provider: "openai", model: "kimi-k2.6", models: ["kimi-k2.6"], baseUrl: "https://api.moonshot.cn/v1", maxTokens: 100000, hasApiKey: true },
      { name: "chatgpt", displayName: "Codex · 个人", provider: "codex", backend: "codex", model: "gpt-5.6-sol", models: ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.5"], baseUrl: null, maxTokens: 100000, hasApiKey: false },
    ],
    activeAgent: "deepseek-flash",
  };
  /** The workflow run each conversation started last. */
  private readonly workflowRuns = new Map<string, string>();
  private readonly approvalResolvers = new Map<string, { threadId: string; resolve: (decision: ApprovalDecision) => void }>();
  private readonly histories = new Map<string, TimelineItem[]>();
  private readonly runVersions = new Map<string, number>();
  private readonly activeRuns = new Map<string, string>();
  private readonly questions = new Map<string, { request: QuestionRequest; resolve: (answers: Record<string, string[]> | null) => void }>();

  /** Purpose: Three conversations that already hold a workflow run when the demo opens, so a run
   * can be looked at without starting one. One is a loop in its second round and still going,
   * slowly; one is a parallel review that failed, was retried and finished; one was under way
   * when the app quit, and waits to be continued. */
  private async seedWorkflowConversations() {
    const now = Date.now();
    // They live in the project that is otherwise empty: a run that is going keeps its project's
    // checkout busy, and the project the demo opens on stays free for everything else.
    const project = "orbit-notes";
    const going = this.workflows.seed("wf-plan-refute", "为笔记导出接口补上分页参数的校验", project, { startedAt: now, liveAfter: 2, pace: 12 });
    const finished = this.workflows.seed("wf-cross-review", "评审笔记导出接口的分页改动", project,
      { startedAt: now - 2 * 3_600_000, failed: "s2-maintain", retried: true });
    const left = this.workflows.seed("wf-plan-refute", "给导出文件名加上日期后缀", project, { startedAt: now - 26 * 3_600_000, quitAfter: 3 });
    // What is replayed settles before the next task; only the run left going carries on after it.
    await delay(0);
    const clock = (at: number) => new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    const conversation = (id: string, runId: string, more: Pick<Thread, "status" | "updatedAt" | "activeRunId">, after: TimelineItem[] = []): Thread => {
      const run = this.workflows.run(runId)!;
      const items: TimelineItem[] = [
        { id: `${id}-task`, type: "message", role: "user", content: run.task, time: clock(run.startedAt) },
        { id: `workflow-${runId}`, type: "workflow", run },
        ...after,
      ];
      this.histories.set(id, items);
      this.workflowRuns.set(id, runId);
      return { id, space: "productivity", projectId: project, title: run.task.slice(0, 26), summary: run.definition.name, items: clone(items), changes: [],
        usage: { used: 0, limit: 128000, input: 0, output: 0 },
        runtime: { provider: "codex", model: "gpt-5.6-sol", effort: null, access: "workspace-write", approval: "user", permissionOptions: permissionPresets.codex },
        ...more };
    };
    const review = this.workflows.run(finished)!;
    const threads = [
      conversation("workflow-going", going, { status: "running", updatedAt: "刚刚", activeRunId: null }),
      conversation("workflow-finished", finished, { status: "completed", updatedAt: "2 小时前", activeRunId: null }, [
        { id: "workflow-finished-retry", type: "message", role: "user", content: "从失败处重试", time: clock((review.finishedAt ?? now) - 60_000) },
        { id: `workflow-${finished}-result`, type: "message", role: "assistant", content: workflowReply(review.result ?? ""), time: clock(review.finishedAt ?? now) },
      ]),
      conversation("workflow-paused", left, { status: "attention", updatedAt: "昨天", activeRunId: null }),
    ];
    // The data outlives this client while a page is being developed: what an earlier one left goes.
    // They are listed after the conversation the demo opens on, which stays the first.
    const [first, ...rest] = snapshot.threads.filter((thread) => !threads.some((seeded) => seeded.id === thread.id));
    snapshot.threads = [first, ...threads, ...rest];
    this.waiting = { threadId: "workflow-going", runId: going };
  }

  /** The run left under way waits until its conversation is opened, so that nothing in the demo
   * moves on its own: from then on it is a run going elsewhere that this window watches. */
  private waiting: { threadId: string; runId: string } | null = null;
  private wake(threadId: string) {
    const thread = snapshot.threads.find((item) => item.id === threadId);
    const held = this.waiting;
    if (!held || !thread || (thread.id !== held.threadId && thread.parentId !== held.threadId)) return;
    this.waiting = null;
    const conversation = snapshot.threads.find((item) => item.id === held.threadId);
    if (!conversation || this.workflows.run(held.runId)?.status !== "running") return;
    const token = `workflow-${held.runId}`;
    conversation.activeRunId = token;
    this.activeRuns.set(held.threadId, token);
    this.workflows.release(held.runId);
    void this.followWorkflow(held.threadId, held.runId, token);
  }

  /** Purpose: A workflow run that no turn of this window is waiting on: when it ends, the
   * conversation gets its reply and stops being a running one, as a window that only watches sees. */
  private async followWorkflow(threadId: string, runId: string, token: string) {
    let last: WorkflowRun | null = null;
    for await (const run of this.workflows.watch(runId)) last = run;
    const thread = snapshot.threads.find((item) => item.id === threadId);
    if (!thread || this.activeRuns.get(threadId) !== token) return;
    this.activeRuns.delete(threadId);
    thread.activeRunId = null;
    thread.updatedAt = "刚刚";
    thread.status = last?.status === "completed" ? "completed" : "attention";
    if (last?.status === "completed" && last.result) this.histories.get(threadId)?.push({ id: `workflow-${runId}-result`, type: "message", role: "assistant",
      content: workflowReply(last.result), time: new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) });
  }

  /** Purpose: Every session a workflow node ran is a conversation of its own, under the one the
   * workflow runs in: what the node was handed, what it did, what it handed back. They are made
   * and brought up to date from the runs whenever conversations are read. */
  private syncWorkflowSessions() {
    for (const [parentId, items] of [...this.histories]) {
      const parent = snapshot.threads.find((thread) => thread.id === parentId);
      for (const item of parent ? items : []) {
        const run = item.type === "workflow" ? this.workflows.run(item.run.id) : null;
        for (const session of run?.sessions ?? []) {
          if (!session.threadId) continue;
          const node = run!.definition.nodes.find((candidate) => candidate.id === session.nodeId);
          const { title, items: timeline } = this.workflows.sessionConversation(run!, session);
          const provider = node?.harness ?? parent!.runtime?.provider ?? "codex";
          const thread: Thread = {
            id: session.threadId, parentId, workflowSession: { runId: run!.id, nodeId: session.nodeId, sessionId: session.id },
            space: "productivity", projectId: parent!.projectId, title, summary: run!.definition.name, items: [], changes: [],
            updatedAt: session.status === "running" ? "刚刚" : parent!.updatedAt,
            status: session.status === "running" ? "running" : "completed",
            usage: { used: session.tokens ?? 0, limit: 128000, input: Math.round((session.tokens ?? 0) * 0.82), output: Math.round((session.tokens ?? 0) * 0.18) },
            runtime: { ...parent!.runtime!, provider, model: node?.model ?? parent!.runtime?.model ?? "", effort: node?.effort ?? null,
              access: session.access === "write" ? "workspace-write" : "read-only",
              permissionOptions: permissionPresets[provider as "codex" | "claude"] ?? parent!.runtime?.permissionOptions },
          };
          const at = snapshot.threads.findIndex((candidate) => candidate.id === thread.id);
          if (at >= 0) snapshot.threads[at] = thread; else snapshot.threads.push(thread);
          this.histories.set(thread.id, timeline);
        }
      }
    }
  }

  private readonly archivedThreads = new Map<string, string>();
  private readonly archivedProjects = new Map<string, string>();
  private archiveSequence = 0;

  private visibleWorkspace(): WorkspaceSnapshot {
    const result = clone(snapshot);
    result.projects = result.projects.filter(project => !this.archivedProjects.has(project.id));
    result.threads = result.threads.filter(thread => !this.archivedThreads.has(thread.id)
      && !this.archivedProjects.has(thread.projectId));
    if (result.activeThreadId && !result.threads.some(thread => thread.id === result.activeThreadId)) {
      result.activeThreadId = result.threads[0]?.id ?? null;
    }
    return result;
  }

  async listArchived(): Promise<ArchivedItems> {
    await this.seeded;
    const result: ArchivedItems = { projects: [], threads: [] };
    for (const [id, archivedAt] of this.archivedProjects) {
      const project = snapshot.projects.find(item => item.id === id);
      if (project) result.projects.unshift({ id, archivedAt, title: project.name, space: project.space ?? "productivity",
        project: project.name, projectId: id });
    }
    for (const [id, archivedAt] of this.archivedThreads) {
      const thread = snapshot.threads.find(item => item.id === id);
      if (!thread || this.archivedProjects.has(thread.projectId)) continue;
      if (thread.parentId && (thread.routingTaskId || thread.workflowSession) && this.archivedThreads.has(thread.parentId)) continue;
      const project = snapshot.projects.find(item => item.id === thread.projectId);
      result.threads.unshift({ id, archivedAt, title: thread.title, space: thread.space,
        project: project?.name ?? thread.projectId, projectId: thread.projectId });
    }
    return result;
  }

  archiveThread(threadId: string) { return this.changeArchive("thread", threadId, true); }
  unarchiveThread(threadId: string) { return this.changeArchive("thread", threadId, false); }
  archiveProject(projectId: string) { return this.changeArchive("project", projectId, true); }
  unarchiveProject(projectId: string) { return this.changeArchive("project", projectId, false); }

  private includeTasks(group: Thread[]): Set<string> {
    const ids = new Set(group.map(thread => thread.id));
    for (const parent of group) {
      for (const child of snapshot.threads) {
        if (child.parentId !== parent.id || !(child.workflowSession || child.routingTaskId) || ids.has(child.id)) continue;
        ids.add(child.id);
        group.push(child);
      }
    }
    return ids;
  }

  /** `command`: the conversation whose own turn runs `/archive`; that turn does not hold it. */
  private async changeArchive(kind: "project" | "thread", id: string, archive: boolean, command?: string): Promise<WorkspaceSnapshot> {
    await this.seeded;
    this.syncWorkflowSessions();
    const project = kind === "project";
    const group = snapshot.threads.filter(thread => (project ? thread.projectId : thread.id) === id);
    if (project ? !snapshot.projects.some(item => item.id === id) : !group.length) throw new Error("项目或对话不存在。");
    if (!project) {
      const root = group[0];
      if (this.archivedProjects.has(root.projectId)) throw new Error("请先恢复项目。");
      if (root.parentId && (root.routingTaskId || root.workflowSession) && this.archivedThreads.has(root.parentId)) {
        throw new Error("请先恢复父对话。");
      }
    }
    if ((project ? this.archivedProjects : this.archivedThreads).has(id) === archive) return this.visibleWorkspace();
    const ids = this.includeTasks(group);
    if (archive && group.filter(thread => thread.id !== command).some(thread => thread.status === "running" || this.activeRuns.has(thread.id)
      || thread.waitingFor || thread.pendingApprovals?.length || thread.pendingQuestions?.length
      || this.workflows.run(this.workflowRuns.get(thread.id) ?? "")?.status === "waiting"
      || [...this.questions.values()].some(q => q.request.threadId === thread.id)
      || [...this.approvalResolvers.values()].some(a => a.threadId === thread.id))) {
      throw new Error("对话或子任务正在运行或等待审批、回答，请结束后再归档。");
    }
    // One deterministic timestamp per operation, independent of the host clock.
    const date = new Date(Date.UTC(2026, 0, 1, 0, 0, ++this.archiveSequence)).toISOString();
    if (project) {
      if (archive) this.archivedProjects.set(id, date);
      else this.archivedProjects.delete(id);
    }
    for (const key of ids) {
      if (!archive) this.archivedThreads.delete(key);
      else if (!this.archivedThreads.has(key)) this.archivedThreads.set(key, date);
    }
    return this.workspace();
  }

  async loadWorkspace(): Promise<WorkspaceSnapshot> {
    await Promise.all([delay(520), this.seeded]);
    return this.workspace();
  }

  private async workspace(): Promise<WorkspaceSnapshot> {
    this.syncWorkflowSessions();
    const result = this.visibleWorkspace();
    for (const thread of result.threads) {
      const { items, ...history } = await this.loadTimeline(thread.id);
      if (thread.runtime) thread.runtime.routingMode ??= this.routingSettings.defaultMode;
      thread.items = items;
      thread.history = history;
      thread.editableTurnIds = this.editableTurns(thread.id);
      // As in the backend: what a task has consumed is read on its own.
      delete thread.taskUsage;
    }
    return result;
  }


  async loadThread(threadId: string, activate = true): Promise<Thread> {
    await delay(120);
    if (this.archivedThreads.has(threadId)) throw new Error("请先恢复对话。");
    // Opened by the user, not read in passing.
    if (activate) this.wake(threadId);
    this.syncWorkflowSessions();
    const thread = snapshot.threads.find((candidate) => candidate.id === threadId);
    if (!thread) throw new Error(`Unknown thread: ${threadId}`);
    const { items, ...history } = await this.loadTimeline(threadId);
    const { taskUsage: _usage, ...view } = clone(thread);
    if (view.runtime) view.runtime.routingMode ??= this.routingSettings.defaultMode;
    return { ...view, items, history, editableTurnIds: this.editableTurns(threadId) };
  }

  async loadTaskUsage(threadId: string): Promise<TaskUsage> {
    await delay(200);
    const usage = snapshot.threads.find((candidate) => candidate.id === threadId)?.taskUsage;
    return clone(usage ?? { total: null, input: null, output: null, reportedCalls: 0, missingCalls: 0, complete: true });
  }

  private editableTurns(threadId: string): string[] {
    // What a workflow node was handed is not the user's to rewrite.
    if (snapshot.threads.find((thread) => thread.id === threadId)?.workflowSession) return [];
    const stored = this.histories.get(threadId) ?? snapshot.threads.find(t => t.id === threadId)?.items ?? [];
    return stored.filter(item => item.type === "message" && item.role === "user" && !item.steer).map(item => item.id);
  }

  async rewindThread(threadId: string, itemId: string): Promise<Thread> {
    await delay(80);
    if (this.activeRuns.has(threadId)) throw new Error("请等待当前运行结束后再编辑消息。");
    if (!this.editableTurns(threadId).includes(itemId)) throw new Error("这条消息不能编辑。");
    const items = this.histories.get(threadId) ?? clone(snapshot.threads.find(t => t.id === threadId)?.items ?? []);
    this.histories.set(threadId, items.slice(0, items.findIndex(item => item.id === itemId)));
    return this.loadThread(threadId);
  }

  async loadTimeline(threadId: string, direction: "latest" | "before" | "after" | "around" = "latest", cursor?: string, position?: number, lead = 0): Promise<TimelinePage> {
    await delay(30);
    this.syncWorkflowSessions();
    const stored = this.histories.get(threadId) ?? snapshot.threads.find(t => t.id === threadId)?.items ?? [];
    let turn = "initial";
    const all = stored.map((stale, index) => {
      // A workflow run is read as it is now, whoever is following it.
      const original = stale.type === "workflow" ? { ...stale, run: this.workflows.run(stale.run.id) ?? stale.run } : stale;
      if (original.type === "message" && original.role === "user") turn = original.id;
      // Orders count from 1, as in cleo/desktop/timeline.py.
      return { ...original, turnId: original.turnId ?? turn, cursor: String(index), order: index + 1 };
    });
    const finalTurns = new Set(all.filter(item => item.type === "message" && item.role === "assistant" && item.content.trim()).map(item => item.turnId));
    // A position is an order: the page before it ends, and the page after it starts, at index
    // position - 1. An around page starts `lead` items before the item at that order.
    const pivot = position !== undefined ? Math.min(all.length, Math.max(direction === "after" ? -1 : 0, position - 1)) : cursor === undefined ? all.length : Number(cursor);
    const start = direction === "latest" ? Math.max(0, all.length - 80)
      : direction === "around" ? Math.max(0, Math.min(pivot, all.length - 1) - lead)
      : direction === "before" ? Math.max(0, pivot - 80) : pivot + 1;
    const end = direction === "before" ? pivot : Math.min(all.length, start + 80);
    return { items: clone(all.slice(start, end).map(item => ({ ...item, turnHasAnswer: finalTurns.has(item.turnId) }))),
      total: all.length, before: String(start), after: String(end - 1), hasBefore: start > 0,
      hasAfter: end < all.length, revision: String(all.length) };
  }

  async prepareThread(_threadId: string): Promise<{ preparing: boolean }> {
    return { preparing: false };
  }

  async prepareDraft(_projectId: string, _options: CreateThreadOptions): Promise<{ preparing: boolean }> {
    return { preparing: false };
  }

  async syncNativeHistory(_threadId: string): Promise<{ imported: number }> {
    return { imported: 0 };
  }

  async releaseIdleSessions(): Promise<{ released: string[] }> {
    return { released: [] };
  }

  async getTiming(_timingId: string): Promise<import("../types").TimingDetails> {
    throw new Error("此示例没有计时记录。");
  }

  async readTimelineContent(threadId: string, itemId: string, field: string, offset: number): Promise<TimelineContent> {
    const item = (this.histories.get(threadId) ?? snapshot.threads.find(t => t.id === threadId)?.items ?? []).find(i => i.id === itemId);
    const value = item && (item as unknown as Record<string, unknown>)[field];
    if (typeof value !== "string") throw new Error("内容不可用");
    const text = value.slice(offset, offset + 16384);
    return { text, offset, next: offset + text.length, total: value.length };
  }

  async getPendingQuestions(threadId: string): Promise<QuestionRequest[]> {
    return [...this.questions.values()].filter(q => q.request.threadId === threadId).map(q => clone(q.request));
  }

  async resolveQuestion(threadId: string, questionId: string, answers: Record<string, string[]>): Promise<void> {
    const question = this.questions.get(questionId);
    if (!question || question.request.threadId !== threadId) throw new Error("问题已结束");
    question.resolve(answers);
    this.questions.delete(questionId);
  }

  async createThread(
    space: ThreadSpace,
    projectId: string,
    options: CreateThreadOptions = {},
  ): Promise<Thread> {
    await delay(180);
    if (this.archivedProjects.has(projectId)) throw new Error("请先恢复项目。");
    const created: Thread = {
      id: `draft-${Date.now()}`,
      space,
      projectId,
      title: "新任务",
      summary: "等待第一条消息",
      updatedAt: "刚刚",
      status: "idle",
      items: [],
      changes: [],
      usage: { used: 0, limit: 128000, input: 0, output: 0 },
      runtime: {
        provider: options.provider ?? "codex",
        model: options.model ?? "gpt-5.6-sol",
        effort: options.effort ?? "medium",
        serviceTier: options.provider === "claude" ? null : options.serviceTier ?? "default",
        supportsFastMode: options.provider !== "claude",
        access: options.access ?? "workspace-write",
        approval: options.approval ?? (options.provider === "claude" ? "default" : "user"),
        permissionOptions: options.provider === "claude" ? permissionPresets.claude : permissionPresets.codex,
        editable: true,
        steerMode: "native",
      },
    };
    snapshot.threads.unshift(clone(created));
    this.histories.set(created.id, []);
    const { items, ...history } = await this.loadTimeline(created.id);
    return { ...created, items, history };
  }

  async deleteThread(threadId: string): Promise<WorkspaceSnapshot> {
    await delay(180);
    const index = snapshot.threads.findIndex((thread) => thread.id === threadId);
    if (index >= 0 && this.archivedThreads.has(threadId)) {
      const group = this.includeTasks([snapshot.threads[index]]);
      snapshot.threads = snapshot.threads.filter(thread => !(group.has(thread.id) && this.archivedThreads.has(thread.id)));
      for (const key of group) this.archivedThreads.delete(key);
    } else if (index >= 0) snapshot.threads.splice(index, 1);
    // The sessions of a workflow that ran in it go with it.
    snapshot.threads = snapshot.threads.filter((thread) => !(thread.workflowSession && thread.parentId === threadId));
    if (snapshot.activeThreadId === threadId) {
      snapshot.activeThreadId = snapshot.threads[index]?.id ?? snapshot.threads[index - 1]?.id ?? null;
    }
    return this.visibleWorkspace();
  }

  async moveThread(threadId: string, projectId: string): Promise<WorkspaceSnapshot> {
    await delay(220);
    const thread = snapshot.threads.find((candidate) => candidate.id === threadId);
    if (!thread) throw new Error("会话不存在。");
    if (this.archivedProjects.has(projectId) || this.archivedThreads.has(threadId)) throw new Error("请先恢复项目或对话。");
    if (thread.status === "running") throw new Error("会话正在运行，等待结束后再加入其他项目。");
    const project = snapshot.projects.find((candidate) => candidate.id === projectId
      && (candidate.space ?? "productivity") === thread.space);
    if (!project) throw new Error(`目标项目 ${projectId} 不可用。`);
    thread.projectId = project.id;
    return this.visibleWorkspace();
  }

  async addProject(space: ThreadSpace, projectPath: string): Promise<WorkspaceSnapshot> {
    const name = projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? "workspace";
    const id = snapshot.projects.find((project) => project.path === projectPath)?.id ?? `${space}:${name}`;
    const existing = snapshot.projects.find((project) => project.id === id);
    if (this.archivedProjects.has(id)) await this.unarchiveProject(id);
    if (existing) {
      existing.path = projectPath;
    } else {
      snapshot.projects.push({
        id,
        space,
        name,
        path: projectPath,
        accent: "#75c9d6",
        removable: true,
      });
    }
    return { ...this.visibleWorkspace(), selectedProjectId: id };
  }

  async removeProject(projectId: string): Promise<WorkspaceSnapshot> {
    this.archivedProjects.delete(projectId);
    for (const thread of snapshot.threads) {
      if (thread.projectId === projectId) this.archivedThreads.delete(thread.id);
    }
    const index = snapshot.projects.findIndex((project) => project.id === projectId);
    if (index >= 0) snapshot.projects.splice(index, 1);
    snapshot.threads = snapshot.threads.filter((thread) => thread.projectId !== projectId);
    return this.visibleWorkspace();
  }

  async restoreChatBackups(): Promise<WorkspaceSnapshot> {
    await delay(180);
    return this.visibleWorkspace();
  }

  async *streamTurn(threadId: string, prompt: string, attachments: Attachment[] = [], runId = crypto.randomUUID()): AsyncGenerator<StreamEvent> {
    if (this.archivedThreads.has(threadId)) throw new Error("请先恢复对话。");
    const background = prompt.startsWith("/swarm ");
    const slot = background ? `swarm:${threadId}` : threadId;
    const version = (this.runVersions.get(slot) ?? 0) + 1;
    this.runVersions.set(slot, version);
    this.activeRuns.set(slot, runId);
    const storedThread = snapshot.threads.find(thread => thread.id === threadId)!;
    if (background) storedThread.backgroundRunId = runId;
    storedThread.status = "running";
    try {
      const turnId = `mock-turn-${runId}`;
      const items = this.histories.get(threadId) ?? clone(snapshot.threads.find(t => t.id === threadId)?.items ?? []);
      this.histories.set(threadId, items);
      // A workflow command shows as the task it was started with, as the backend folds its own commands.
      const workflow = workflowCommand(prompt);
      const paused = this.workflows.run(this.workflowRuns.get(threadId) ?? "")?.status === "paused";
      const shown = workflow?.target === "@fork" ? displayCommand(prompt) : workflow?.target === "@review"
        ? (workflow.task.split(" ")[2] === "approve" ? tr("workflows.approved_by_user") : tr("workflows.rejected_by_user"))
        : workflow ? workflow.task || (paused ? "继续" : "从失败处重试") : displayCommand(prompt);
      // As the backend does: a conversation is named after the first thing asked in it.
      if (!items.length) {
        storedThread.title = (workflowNeeds(prompt) || shown).slice(0, 26);
        storedThread.summary = (workflowNeeds(prompt) || shown).slice(0, 64);
      }
      const user: TimelineItem = { id: turnId, turnId, cursor: String(items.length), order: items.length + 1, type: "message", role: "user", content: shown, time: "",
        ...(attachments.length ? { attachments: attachments.map(({ base64: _bytes, ...chip }) => chip) } : {}) };
      items.push(user);
      yield { type: "turn-started", item: user, ...(background ? { backgroundRunId: runId } : {}) };
      if (/提问测试|question demo/i.test(prompt)) {
        const request: QuestionRequest = { id: `question-${turnId}`, threadId, provider: "claude", status: "pending", questions: [
          { id: "choice", header: "方向", question: "希望如何实现？", multiple: false, options: [{ label: "最小改动", description: "保留现有流程" }, { label: "重新设计", description: "调整交互方式" }] },
          { id: "sections", header: "范围", question: "需要哪些部分？", multiple: true, options: [{ label: "前端", description: "用户界面" }, { label: "后端", description: "运行服务" }] },
          { id: "text", header: "说明", question: "还有哪些补充要求？", multiple: false, options: [] },
        ] };
        const answer = new Promise<Record<string, string[]> | null>(resolve => this.questions.set(request.id, { request, resolve }));
        const questionItem: TimelineItem = { id: request.id, turnId, type: "question", request };
        items.push(questionItem);
        yield { type: "question-request", request: clone(request) };
        const answers = await answer;
        questionItem.request = { ...request, status: answers ? "answered" : "cancelled", answers: answers ?? undefined };
        yield { type: "question-resolved", request: clone(questionItem.request) };
        if (!answers) return;
      }
      for await (const event of this.mockTurn(threadId, prompt, attachments, turnId)) {
        if (this.runVersions.get(slot) !== version) return;
        if (event.type === "upsert-item") {
          event.item = { ...event.item, turnId };
          const at = items.findIndex(i => i.id === event.item.id);
          event.item.cursor = String(at >= 0 ? at : items.length);
          event.item.order = (at >= 0 ? at : items.length) + 1;
          if (at >= 0) items[at] = clone(event.item); else items.push(clone(event.item));
        } else if (event.type === "error") {
          storedThread.status = "attention";
          items.push({ id: `${turnId}:error`, turnId, type: "notice", tone: "warning", runAttention: true, title: tr("usecleoworkspace.run_needs_attention"), detail: event.message });
        }
        yield event;
      }
    } finally {
      if (this.activeRuns.get(slot) === runId) {
        this.activeRuns.delete(slot);
        if (background) delete storedThread.backgroundRunId;
        if (!this.activeRuns.has(threadId) && !storedThread.backgroundRunId && storedThread.status === "running") storedThread.status = "completed";
      }
    }
  }

  /** A worker that asks for approval, as the backend forwards it: the request is the parent's to
   * answer (`threadId`) and names the worker that asked (`originThreadId`). */
  private async *workerApproval(threadId: string, run: import("../types").SwarmRun,
    task: import("../types").SwarmTask): AsyncGenerator<StreamEvent, ApprovalDecision> {
    const parent = snapshot.threads.find(thread => thread.id === threadId)!;
    const childId = `${run.id}-${task.id}`;
    task.threadId = childId;
    snapshot.threads.push({ ...clone(parent), id: childId, parentId: threadId, routingTaskId: `task_${task.id}`, swarmRole: task.role,
      title: task.part, summary: task.part, status: "running", items: [], changes: [], changeHistory: [], lastQueryAt: Date.now() });
    const approvalId = `${childId}-approval`;
    yield { type: "approval-request", request: {
      id: approvalId, kind: "command", method: "item/commandExecution/requestApproval",
      threadId, originThreadId: childId, turnId: `${childId}-turn`, itemId: `${childId}-tool`,
      command: "git commit -m \"Swarm worker change\"", cwd: "D:\\Projects\\Cleo-AI-agent",
      reason: "This command writes protected Git metadata on the current branch.",
      availableDecisions: ["accept", "decline", "cancel"], commandActions: [], permissions: null, grantRoot: null, startedAtMs: Date.now(),
    } };
    const decision = await new Promise<ApprovalDecision>(resolve => this.approvalResolvers.set(approvalId, { threadId, resolve }));
    this.approvalResolvers.delete(approvalId);
    yield { type: "approval-resolved", response: { id: approvalId, decision } };
    const child = snapshot.threads.find(thread => thread.id === childId)!;
    child.status = decision === "accept" || decision === "acceptForSession" ? "completed" : "attention";
    return decision;
  }

  private async *mockTurn(
    threadId: string,
    prompt: string,
    _attachments: Attachment[] = [],
    turnId?: string,
  ): AsyncGenerator<StreamEvent> {
    if (prompt.trim() === "/archive") {
      // As the backend runs it: the conversation is archived with its subtasks, and a new task opens.
      const thread = snapshot.threads.find(item => item.id === threadId)!;
      await this.changeArchive("thread", threadId, true, threadId);
      const created = await this.createThread(thread.space, thread.projectId);
      yield { type: "refresh", activeThreadId: created.id, space: thread.space };
      return;
    }
    if (prompt.startsWith("/swarm ")) {
      const spec = prompt.slice(7).trim();
      const previous = this.swarms.get(threadId) ?? [];
      const input = spec.startsWith("{") ? JSON.parse(spec) : { goal: spec };
      const plan = input.tasks ? input : { tasks: [
        {id: "research", prompt: "调查需求"}, {id: "risks", prompt: "检查边界"},
        {id: "verify", role: "verifier", prompt: "交叉验证", after: ["research", "risks"]},
      ], concurrency: 4 };
      const run: import("../types").SwarmRun = spec.startsWith("retry ")
        ? previous.find(item => item.id === spec.slice(6))!
        // As the backend records it: the user's request that started the swarm.
        : { id: crypto.randomUUID(), anchorItemId: turnId, manual: true, planned: !input.tasks, status: "running", createdAt: Date.now(), updatedAt: Date.now(),
          concurrency: Math.min(plan.concurrency, plan.tasks.length),
          tasks: plan.tasks.map((t: Partial<import("../types").SwarmTask> & { id: string; prompt: string }) => ({
            id: t.id, part: t.part || t.prompt.slice(0, 80), after: t.after ?? [], status: "queued", attempts: 0,
            provider: t.provider ?? input.provider, model: t.model ?? input.model, role: t.role ?? "worker", agentId: crypto.randomUUID(),
          })) };
      this.swarms.set(threadId, [run, ...previous.filter(item => item.id !== run.id)]);
      for (const task of run.tasks.filter(task => task.status !== "completed")) {
        task.status = "running"; task.attempts++; delete task.error;
        const asks = /审批|approval/i.test(plan.tasks.find((t: { id: string }) => t.id === task.id)?.prompt ?? "");
        if (asks) {
          const decision = yield* this.workerApproval(threadId, run, task);
          if (decision === "decline" || decision === "cancel") {
            task.status = "failed"; task.error = "审批被拒绝。";
            continue;
          }
        } else await delay(400);
        if (run.status === "cancelled") return;
        task.status = "completed"; task.output = task.part + " · 完成";
      }
      if (run.tasks.some(task => task.status === "failed")) {
        run.status = "failed"; run.updatedAt = Date.now();
        yield { type: "done", summary: "Swarm" };
        return;
      }
      run.status = "completed"; run.updatedAt = Date.now();
      yield { type: "upsert-item", item: {id: run.id, type: "message", role: "assistant", time: "",
        content: run.tasks.map(t => t.output).join("\n\n") } };
      yield { type: "done", summary: "Swarm" };
      return;
    }
    const workflow = workflowCommand(prompt);
    if (workflow) { yield* this.workflowTurn(threadId, workflow.target, workflow.task); return; }
    if (workflowNeeds(prompt) !== null) { yield* this.createWorkflowTurn(prompt); return; }
    const runId = `${threadId}-${Date.now()}`;
    const isFailureDemo = /失败|error|fail/i.test(prompt);
    const needsApproval = /审批|approval|git commit/i.test(prompt);
    const browserApproval = /browser approval/i.test(prompt);

    await delay(380);
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-thought`,
        type: "thought",
        content: "理解目标并检查当前工作区上下文",
        status: "running",
      },
    };

    if (needsApproval) {
      const approvalId = `${runId}-approval`;
      yield {
        type: "approval-request",
        request: {
          id: approvalId,
          kind: browserApproval ? "elicitation" : "command",
          method: browserApproval ? "mcpServer/elicitation/request" : "item/commandExecution/requestApproval",
          threadId,
          turnId: runId,
          itemId: `${runId}-tool`,
          command: browserApproval ? "cua_repl" : "git add README.md && git commit -m \"Document agent tool and model\"",
          cwd: "D:\\Projects\\Cleo-AI-agent",
          reason: browserApproval ? "Allow Browser use to access http://localhost:5173?" : "This command writes protected Git metadata on the current branch.",
          availableDecisions: browserApproval ? ["accept", "decline", "cancel"] : ["accept", "acceptForSession", "decline", "cancel"],
          mode: browserApproval ? "form" : undefined,
          commandActions: [],
          permissions: null,
          grantRoot: null,
          startedAtMs: Date.now(),
        },
      };
      const decision = await new Promise<ApprovalDecision>((resolve) => {
        this.approvalResolvers.set(approvalId, { threadId, resolve });
      });
      this.approvalResolvers.delete(approvalId);
      yield { type: "approval-resolved", response: { id: approvalId, decision } };
      if (decision === "decline" || decision === "cancel") {
        yield {
          type: "upsert-item",
          item: {
            id: `${runId}-denied`,
            type: "notice",
            tone: "info",
            title: decision === "cancel" ? "请求已取消" : "命令已拒绝",
            detail: "",
          },
        };
        yield { type: "done", summary: "命令已由用户拒绝" };
        return;
      }
    }

    await delay(620);
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-thought`,
        type: "thought",
        content: "已读取当前 thread、项目记忆与运行参数",
        status: "done",
      },
    };
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-plan`,
        type: "plan",
        title: "执行计划",
        steps: [
          { label: "确认目标与改动边界", status: "done" },
          { label: "检查相关文件与调用关系", status: "running" },
          { label: "实现并验证最小改动", status: "pending" },
        ],
      },
    };

    await delay(720);
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-tool`,
        type: "tool",
        name: "workspace",
        command: "rg --files && npm run typecheck",
        status: "running",
      },
    };

    await delay(760);
    if (isFailureDemo) {
      yield {
        type: "upsert-item",
        item: {
          id: `${runId}-tool`,
          type: "tool",
          name: "workspace",
          command: "npm run typecheck",
          status: "error",
          output: "模拟错误：类型检查发现一个可恢复问题",
        },
      };
      yield {
        type: "error",
        message: "这是一条可恢复的 mock 失败。修改提示后可以重新发送。",
      };
      return;
    }

    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-tool`,
        type: "tool",
        name: "workspace",
        command: "rg --files && npm run typecheck",
        status: "done",
        output: "检查完成 · 0 errors · 4 files in scope",
      },
    };
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-plan`,
        type: "plan",
        title: "执行计划",
        steps: [
          { label: "确认目标与改动边界", status: "done" },
          { label: "检查相关文件与调用关系", status: "done" },
          { label: "实现并验证最小改动", status: "running" },
        ],
      },
    };

    await delay(260);
    const responseId = `${runId}-assistant`;
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-progress`,
        type: "thought",
        status: "running",
        content: "## 正在整理\n\n已完成第一轮检查，正在整理最后的验证结果。",
      },
    };

    await delay(260);
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-verify-tool`,
        type: "tool",
        name: "verify",
        command: "npm run build && npm run smoke",
        status: "running",
      },
    };

    await delay(900);
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-verify-tool`,
        type: "tool",
        name: "verify",
        command: "npm run build && npm run smoke",
        status: "done",
        output: "build passed · smoke passed",
      },
    };
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-summary-tool`,
        type: "tool",
        name: "summary",
        command: "git diff --stat",
        status: "done",
        output: "3 files changed",
      },
    };

    await delay(680);
    yield { type: "changes", changes: clone(uiChanges.slice(0, 2)) };
    yield {
      type: "usage",
      usage: { used: 12480, limit: 128000, input: 10570, output: 1910 },
    };

    await delay(540);
    yield {
      type: "upsert-item",
      item: {
        id: `${runId}-plan`,
        type: "plan",
        title: "执行计划",
        steps: [
          { label: "确认目标与改动边界", status: "done" },
          { label: "检查相关文件与调用关系", status: "done" },
          { label: "实现并验证最小改动", status: "done" },
        ],
      },
    };
    const response: TimelineItem = {
      id: responseId,
      type: "message",
      role: "assistant",
      content:
        "## 运行完成\n\n这个体验流程已经由 **mock runtime** 完成：\n\n- Markdown 已按结构渲染\n- 多次工具调用已归入一个折叠过程\n- 最新流式正文保持在操作记录下方\n\n真实后端接入后，这些事件会保持同一结构从 `IPC bridge` 流入，所以界面不需要重写。查看 [渲染说明](https://example.com/cleo-markdown)，或打开本地的 [项目入口](D:/Projects/cleo-lab/index.html:82)。",
      time: new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
    };
    yield { type: "upsert-item", item: response };
    yield { type: "done", summary: prompt.slice(0, 54) };
  }

  /** Purpose: The demo's stand-in for the skill that writes a workflow: from what the user says
   * they need, a workflow handed back as one item for them to look at and add to their library. */
  private async *createWorkflowTurn(prompt: string): AsyncGenerator<StreamEvent> {
    const needs = workflowNeeds(prompt) ?? "";
    const time = () => new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    const turn = `create-${Date.now()}`;
    await delay(420);
    if (!needs) {
      yield { type: "upsert-item", item: { id: `${turn}-ask`, type: "message", role: "assistant", content: "要创建什么样的工作流？", time: time() } };
      yield { type: "done", summary: "" };
      return;
    }
    yield { type: "upsert-item", item: { id: `${turn}-thought`, type: "thought", content: "按需求拆出节点，确定先后、并行和需要循环的地方", status: "running" } };
    const definition = await this.workflows.draft(needs);
    yield { type: "upsert-item", item: { id: `${turn}-thought`, type: "thought", content: "按需求拆出节点，确定先后、并行和需要循环的地方", status: "done" } };
    yield { type: "upsert-item", item: { id: `proposal-${definition.id}`, type: "workflow-proposal", definition } };
    // The drafter says why it chose this shape; that is the reply.
    yield { type: "upsert-item", item: { id: `${turn}-reply`, type: "message", role: "assistant",
      content: definition.description.split("任务：")[0].trim(), time: time() } };
    yield { type: "done", summary: definition.name };
  }

  /** Purpose: A turn that runs a workflow. The run arrives as one timeline item, replaced as it
   * advances; what reaches the result becomes the reply. `retry` resumes the conversation's last run. */
  private async *workflowTurn(threadId: string, target: string, task: string): AsyncGenerator<StreamEvent> {
    let runId = this.workflowRuns.get(threadId) ?? "";
    if (target === "@review") {
      if (!this.workflows.review(runId, task)) { yield { type: "error", message: tr("workflows.review_unavailable") }; return; }
    } else if (target === "@fork") {
      const { runId: source, nodeId, instructions, checks } = JSON.parse(task);
      runId = await this.workflows.fork(source, nodeId, instructions, checks);
      this.workflowRuns.set(threadId, runId);
    } else if (target === "retry") {
      if (!runId || !(await this.workflows.resume(runId))) { yield { type: "error", message: "没有可以重试的运行。" }; return; }
    } else {
      if (this.workflows.run(runId)?.status === "waiting") { yield { type: "error", message: tr("workflows.review_required") }; return; }
      const definition = this.workflows.definition(target);
      if (!definition) { yield { type: "error", message: "工作流不存在。" }; return; }
      if (!task) { yield { type: "error", message: "需要一个任务。" }; return; }
      const thread = snapshot.threads.find(item => item.id === threadId);
      runId = (await this.workflows.start(definition, task, thread?.projectId ?? "")).id;
      this.workflowRuns.set(threadId, runId);
    }
    let last: WorkflowRun | null = null;
    for await (const run of this.workflows.watch(runId)) {
      last = run;
      yield { type: "upsert-item", item: { id: `workflow-${runId}`, type: "workflow", run } };
    }
    if (last?.status === "completed" && last.result) {
      yield { type: "upsert-item", item: { id: `workflow-${runId}-result`, type: "message", role: "assistant", content: workflowReply(last.result),
        time: new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) } };
    }
    yield { type: "done", summary: last?.definition.name ?? "" };
  }

  async cancelRun(_threadId: string, runId?: string): Promise<boolean> {
    const slot = `swarm:${_threadId}`;
    if (runId && this.activeRuns.get(slot) === runId) {
      this.runVersions.set(slot, (this.runVersions.get(slot) ?? 0) + 1);
      const run = this.swarms.get(_threadId)?.[0];
      if (run) {
        run.status = "cancelled";
        for (const task of run.tasks) if (task.status !== "completed") task.status = "cancelled";
        for (const [id, request] of this.approvalResolvers) if (id.startsWith(run.id)) request.resolve("cancel");
      }
      return true;
    }
    const activeRunId = this.activeRuns.get(_threadId);
    if (!activeRunId || (runId && activeRunId !== runId)) return false;
    // A workflow stops its agents first, so the conversation receives the run as it ended.
    const workflowRun = this.workflowRuns.get(_threadId);
    if (workflowRun) await this.workflows.stop(workflowRun);
    this.runVersions.set(_threadId, (this.runVersions.get(_threadId) ?? 0) + 1);
    await delay(250);
    if (this.activeRuns.has(_threadId) && this.activeRuns.get(_threadId) !== activeRunId) return true;
    for (const [id, request] of this.approvalResolvers) {
      if (request.threadId === _threadId) { request.resolve("cancel"); this.approvalResolvers.delete(id); }
    }
    const thread = snapshot.threads.find(thread => thread.id === _threadId);
    if (thread) thread.status = "cancelled";
    for (const [id, question] of this.questions) {
      if (question.request.threadId === _threadId) { question.resolve(null); this.questions.delete(id); }
    }
    return true;
  }

  async resolveApproval(
    _threadId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<void> {
    const request = this.approvalResolvers.get(approvalId);
    if (!request || request.threadId !== _threadId) throw new Error("This approval request is no longer pending.");
    request.resolve(decision);
  }

  async steerRun(threadId: string, runId: string, requestId: string, text: string, _retry = false, attachments: Attachment[] = []): Promise<TimelineItem> {
    await delay(120);
    if (this.activeRuns.get(threadId) !== runId) throw new Error("这一轮已结束，指令未投递。");
    const item: TimelineItem = { id: `steer-${requestId}`, type: "message", role: "user", content: text,
      time: new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }), attachments,
      steer: { id: requestId, threadId, runId, text, attachments, mode: "native", status: "received", revision: 1,
        retryable: false, createdAt: new Date().toISOString() } };
    this.histories.get(threadId)?.push(item);
    return clone(item);
  }

  async updateRuntime(
    threadId: string,
    update: RuntimeUpdate,
  ): Promise<RuntimeProfile> {
    const thread = snapshot.threads.find(item => item.id === threadId);
    if (!thread) throw new Error("Unknown thread");
    const current = thread.runtime ?? snapshot.runtime;
    const { discardPendingPermissions, ...changes } = update;
    const runtime = { ...current, ...changes, settingsRevision: (current.settingsRevision ?? 0) + 1,
      ...(discardPendingPermissions ? { pendingPermissions: null } : {}) };
    thread.runtime = runtime;
    return clone(runtime);
  }

  async switchHarness(threadId: string, provider: string, model: string, effort?: RuntimeProfile["effort"], permissions?: HarnessPermissions): Promise<RuntimeProfile> {
    const thread = snapshot.threads.find((item) => item.id === threadId);
    if (!thread) throw new Error("Unknown thread");
    const current = thread.runtime ?? snapshot.runtime;
    const runtime = runtimeWithPendingSwitch(current, {
      provider, model, effort: effort ?? null, permissions,
    }, await this.getRuntimeCatalog());
    thread.runtime = runtime;
    return runtime;
  }

  async pickAttachments(): Promise<Attachment[]> {
    return [];
  }

  async prepareAttachments(files: File[]): Promise<Attachment[]> {
    return Promise.all(files.map(async (file, index) => ({
      name: file.name,
      path: `mock-attachment://${index}/${encodeURIComponent(file.name)}`,
      mimeType: file.type || "application/octet-stream",
      size: file.size,
      ...(file.type.startsWith("image/") ? { thumbnail: await mockThumbnailFor(file) } : {}),
    })));
  }

  async pickWorkspace(): Promise<string | null> {
    return null;
  }

  async copyText(value: string): Promise<void> {
    await navigator.clipboard?.writeText(value);
  }

  async revealPath(_value: string): Promise<void> {}

  async openLocalPath(_href: string, _workspacePath: string): Promise<void> {}

  async getConfigTemplates(): Promise<{ cleo: string; harnesses: string }> {
    return { cleo: "{}", harnesses: "{}" };
  }

  async getModelSettings(): Promise<ModelSettings> {
    return clone(this.modelSettings);
  }


  async getConfigStatus(): Promise<ConfigStatus | null> {
    return { version: 1, error: null, restartRequired: false };
  }

  async getRuntimeCatalog(): Promise<RuntimeCatalog> {
    await delay(120);
    return {
      productivityProviders: [
        { id: "codex", type: "codex_sdk", defaultModel: "gpt-5.6-sol", modelSource: "dynamic", permissionOptions: permissionPresets.codex, defaultPermissions: { access: "workspace-write", approval: "user" } },
        { id: "claude", type: "claude_sdk", defaultModel: "claude-opus-5", modelSource: "dynamic", permissionOptions: permissionPresets.claude, defaultPermissions: { approval: "default" } },
      ],
      defaultProductivityProvider: "codex",
      defaultRoutingMode: this.routingSettings.defaultMode,
    };
  }

  async getLocalSkills(): Promise<LocalSkill[]> {
    return [];
  }

  async getHarnessUsage(provider: string): Promise<HarnessUsage> {
    await delay(180);
    const soon = Math.floor(Date.now() / 1000) + 2 * 3600;
    const later = Math.floor(Date.now() / 1000) + 4 * 86400;
    if (provider === "codex") {
      return { windows: [
        { minutes: 300, percent: 42, resetsAt: soon, scope: null },
        { minutes: 10080, percent: 18, resetsAt: later, scope: null },
      ] };
    }
    if (provider === "claude") {
      return { windows: [
        { minutes: 10080, percent: 6, resetsAt: later, scope: null },
        { minutes: 10080, percent: 11, resetsAt: later, scope: "Opus" },
      ] };
    }
    return { windows: [] };
  }

  async getHarnessSync(): Promise<HarnessSyncStatus[]> {
    await delay(120);
    return this.harnessSync.map(status => ({ ...status, items: status.items.map(item => ({ ...item })) }));
  }

  async syncHarnessItems(harness: string, direction: "import" | "export", items: string[], settings = false): Promise<HarnessSyncResult> {
    await delay(120);
    const status = this.harnessSync.find(entry => entry.harness === harness);
    if (!status) throw new Error(`Unknown harness: ${harness}`);
    const copied: string[] = [];
    const skipped: string[] = [];
    for (const id of items) {
      const item = status.items.find(entry => entry.id === id);
      const movable = item && (direction === "import" ? item.state === "local_only" : item.state === "cleo_only");
      if (item && movable) { item.state = "same"; copied.push(id); } else skipped.push(id);
    }
    if (settings && direction === "import") {
      copied.push(...status.settings.missingInCleo.map(key => `${status.settings.file}:${key}`));
      status.settings.missingInCleo = [];
    }
    return { copied, skipped };
  }

  async getProductivityModels(provider: string): Promise<ProductivityModelCatalog> {
    await delay(260);
    return provider === "claude"
      ? {
          provider,
          source: "sdk",
          models: [
            { id: "claude-opus-5", label: "Claude Opus 5", description: "Configured model", isDefault: true, defaultEffort: "high", supportedEfforts: ["low", "medium", "high", "xhigh", "max"] },
            { id: "claude-sonnet-demo", label: "Claude Sonnet (demo)", description: "Mock harness choice", isDefault: false, defaultEffort: null, supportedEfforts: [] },
          ],
        }
      : {
          provider,
          source: "sdk",
          models: [
            { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", description: "Frontier coding model", isDefault: true, defaultEffort: "low", supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
              serviceTiers: [{ id: "fast", label: "Fast", description: "1.5x speed, increased usage" }] },
            { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", description: "Balanced coding model", isDefault: false, defaultEffort: "medium", supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
              serviceTiers: [{ id: "fast", label: "Fast", description: "1.5x speed, increased usage" }] },
            { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", description: "Frontier coding model with Ultrafast", isDefault: false, defaultEffort: "medium", supportedEfforts: ["low", "medium", "high", "xhigh"],
              serviceTiers: [{ id: "fast", label: "Fast", description: "2x speed, increased usage" },
                { id: "ultrafast", label: "Ultrafast", description: "The fastest available responses for latency-sensitive work." }] },
          ],
        };
  }

  async saveModelProfile(profile: ModelProfileInput): Promise<ModelSettings> {
    const existing = this.modelSettings.profiles.find(p => p.name === profile.name);
    const saved = { name: profile.name, displayName: profile.displayName || existing?.displayName, models: profile.models || existing?.models, provider: profile.provider, model: profile.model, baseUrl: profile.baseUrl || null, maxTokens: profile.maxTokens, hasApiKey: !profile.backend || profile.backend === "api", backend: profile.backend || "api", executable: profile.executable };
    this.modelSettings.profiles = [...this.modelSettings.profiles.filter((item) => item.name !== profile.name), saved];
    if (profile.activateAgent) this.modelSettings.activeAgent = profile.name;
    return this.getModelSettings();
  }

  async checkModelConnection(connection: Partial<ModelConnectionInput> & { profileId?: string }): Promise<ModelConnectionProbe> {
    await delay(350);
    const stored = this.modelSettings.profiles.find(p => p.name === connection.profileId);
    if (stored) return { status: "connected", models: stored.models || [stored.model] };
    if (connection.profileId) throw new Error("模型连接不存在。");
    if (connection.backend === "api" && !connection.apiKey) throw new Error("请输入 API Key。");
    return { status: "connected", models: connection.provider === "anthropic" ? ["claude-sonnet", "claude-opus"] : ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.5"] };
  }
  async createModelConnection(connection: ModelConnectionInput): Promise<ModelSettings> {
    if (!connection.models.length) throw new Error("请至少选择一个模型。");
    if (this.modelSettings.profiles.some(p => (p.displayName || p.name) === connection.displayName)) throw new Error("这个连接名称已被使用。");
    this.modelSettings.profiles.push({ name: `connection_${Date.now()}`, displayName: connection.displayName, provider: connection.provider, backend: connection.backend, model: connection.models[0], models: connection.models, baseUrl: connection.baseUrl || null, executable: connection.executable, maxTokens: 100000, hasApiKey: connection.backend === "api" });
    return this.getModelSettings();
  }
  async renameModelConnection(profileId: string, label: string): Promise<ModelSettings> {
    const profile = this.modelSettings.profiles.find(p => p.name === profileId);
    if (!profile || !label.trim()) throw new Error("请填写连接名称。");
    profile.displayName = label.trim();
    return this.getModelSettings();
  }
  async removeModelConnection(profileId: string): Promise<ModelSettings> {
    if ([this.modelSettings.activeAgent].includes(profileId)) throw new Error("这个连接正在被使用。切换所用模型后，才可移除。");
    this.modelSettings.profiles = this.modelSettings.profiles.filter(p => p.name !== profileId);
    return this.getModelSettings();
  }
  async getSubscriptionCatalog(): Promise<SubscriptionRuntime[]> {
    return ["codex", "antigravity", "gemini", "copilot", "grok", "claude_code"].map((backend) => ({ backend, label: backend, login: `${backend === "antigravity" ? "agy" : backend} login`, docs: "https://example.com" }));
  }
  async checkSubscription(_profile: ModelProfileInput): Promise<{ status: string; models: string[] }> {
    return { status: "connected", models: ["demo-model"] };
  }
  async startSubscriptionLogin(_profile: ModelProfileInput): Promise<SubscriptionLogin> {
    return { id: "demo", status: "completed", output: "演示登录", url: null };
  }
  async readSubscriptionLogin(_loginId: string): Promise<SubscriptionLogin> {
    return { id: "demo", status: "completed", output: "演示登录", url: null };
  }
  async cancelSubscriptionLogin(_loginId: string): Promise<SubscriptionLogin> {
    return { id: "demo", status: "cancelled", output: "", url: null };
  }

  async undoChanges(threadId: string): Promise<UndoChangesResult> {
    await delay(220);
    const thread = snapshot.threads.find((candidate) => candidate.id === threadId);
    if (!thread || thread.space !== "productivity") {
      throw new Error("只有开发任务可以回退 Git 改动。");
    }
    const restoredFiles = thread.changes.length;
    thread.changes = [];
    const project = snapshot.projects.find((candidate) => candidate.id === thread.projectId);
    if (project) project.dirtyFiles = 0;
    return { restoredFiles, workspace: this.visibleWorkspace() };
  }

  /** Simulates the desktop git bridge on the mock data so every review action can be exercised. */
  async sourceControl<T = unknown>(op: SourceControlOp, params: Record<string, unknown>): Promise<T> {
    await delay(op === "push" || op === "createPullRequest" ? 500 : 180);
    const thread = snapshot.threads.find((candidate) => candidate.id === params.threadId);
    const project = snapshot.projects.find((candidate) => candidate.path === params.root);
    if (op === "checkout" || op === "checkoutOptions" || op === "switchBranch") {
      if (!project?.branch) throw new Error("没有找到仓库。");
      if (op === "switchBranch") {
        if (project.branch !== params.expectedBranch) throw new Error("分支已更改。");
        project.branch = String(params.branch);
      }
      const base = project.path.split("/.cleo/worktrees/")[0];
      const worktrees = snapshot.projects.filter(item => item.path.split("/.cleo/worktrees/")[0] === base)
        .map(item => ({ path: item.path, branch: item.branch ?? null }));
      const branches = ["main", "develop", "feature/sidebar"].filter(name => !worktrees.some(tree => tree.branch === name));
      return { repository: true, root: project.path, branch: project.branch, worktrees, branches } as T;
    }
    if (op === "status") {
      return { repository: Boolean(project?.branch), branch: project?.branch ?? null, upstream: project?.branch ? `origin/${project.branch}` : null,
        ahead: this.mockAhead, behind: 0, changedFiles: thread?.changes.length ?? 0, remote: "git@github.com:demo/cleo.git",
        canCreatePullRequest: true } as T;
    }
    if (op === "revertFile") {
      if (!thread) throw new Error("没有找到这个任务。");
      thread.changes = thread.changes.filter((file) => file.path !== params.path);
      if (project) project.dirtyFiles = thread.changes.length;
      return { path: params.path, action: "restored" } as T;
    }
    if (op === "root") return { root: project?.branch ? String(params.root) : null } as T;
    if (op === "revertHunk") {
      // Like `git apply --reverse`: the hunk must still be in the file's diff, then it is dropped.
      const patch = String(params.patch || "").replace(/\r\n/g, "\n");
      const path = /^diff --git a\/.+? b\/(.+)$/m.exec(patch)?.[1];
      const file = thread?.changes.find((item) => item.path === path);
      const hunk = patch.slice(patch.indexOf("\n@@") + 1).replace(/\n+$/, "");
      if (!thread || !file || !hunk.startsWith("@@") || !file.diff.includes(hunk)) throw new Error("这段改动已经变化，刷新后再试。");
      file.diff = file.diff.replace(hunk, "").replace(/\n{2,}/g, "\n").trim();
      const body = file.diff.split("\n");
      file.additions = body.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
      file.deletions = body.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
      if (!body.some((line) => line.startsWith("@@"))) thread.changes = thread.changes.filter((item) => item !== file);
      if (project) project.dirtyFiles = thread.changes.length;
      return { path } as T;
    }
    if (op === "commit") {
      if (!String(params.message || "").trim()) throw new Error("先写一句提交说明。");
      const paths = new Set(Array.isArray(params.paths) ? params.paths.map(String) : []);
      if (!paths.size) throw new Error("没有可提交的改动文件。");
      if (thread) thread.changes = thread.changes.filter((file) => !paths.has(file.path));
      if (project) project.dirtyFiles = thread?.changes.length ?? 0;
      this.mockAhead += 1;
      return { sha: "a1b2c3d", files: paths.size } as T;
    }
    if (op === "removeWorktree") {
      if (!project || !/\/\.cleo\/worktrees\//.test(project.path)) throw new Error("只能移除 Cleo 创建的 worktree。");
      return { path: project.path } as T;
    }
    if (op === "push") { this.mockAhead = 0; return { branch: project?.branch ?? "main" } as T; }
    if (op === "createPullRequest") { this.mockPullRequest = true; return { url: "https://github.com/demo/cleo/pull/42" } as T; }
    if (op === "pullRequest") {
      return { pullRequest: this.mockPullRequest ? { number: 42, title: "Build the desktop shell", state: "OPEN",
        url: "https://github.com/demo/cleo/pull/42", draft: false, checks: { passed: 3, failed: 0, pending: 1 } } : null } as T;
    }
    if (op === "listFiles") {
      // The demo repository's files plus whatever the task has changed.
      const files = new Set([...mockRepositoryFiles, ...snapshot.threads.filter((item) => item.projectId === project?.id).flatMap((item) => item.changes.map((file) => file.path))]);
      return { repository: Boolean(project?.branch), files: [...files] } as T;
    }
    if (op === "createWorktree") {
      const base = String(params.name || "task").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "task";
      // Like the desktop bridge: neither the folder nor the cleo/<slug> branch may be reused.
      let slug = base;
      for (let attempt = 2; snapshot.projects.some((item) => item.branch === `cleo/${slug}` || item.id === `productivity:${slug}`); attempt++) slug = `${base}-${attempt}`;
      const path = `${String(params.root)}/.cleo/worktrees/${slug}`;
      const branch = `cleo/${slug}`;
      snapshot.projects.push({ id: `productivity:${slug}`, space: "productivity", name: `${project?.name ?? "repo"} · ${slug}`, path, branch,
        dirtyFiles: 0, accent: project?.accent ?? "#75c9d6", removable: true });
      return { path, branch, name: slug } as T;
    }
    throw new Error(`Unsupported source-control operation: ${op}`);
  }

  private mockAhead = 0;
  private mockPullRequest = false;

  async resetWorkspace(): Promise<void> {}
}

const mockRepositoryFiles = [
  "README.md", "package.json", "tsconfig.json", "vite.config.ts", "index.html",
  "src/App.tsx", "src/main.tsx", "src/types.ts", "src/useCleoWorkspace.ts",
  "src/components/Conversation.tsx", "src/components/Inspector.tsx", "src/components/ThreadSidebar.tsx",
  "src/components/ReviewActions.tsx", "src/components/Overlays.tsx", "src/components/LessonLibrary.tsx",
  "src/services/ipcCleoClient.ts", "src/services/mockCleoClient.ts", "src/styles/tokens.css", "src/styles/theme.css",
  "electron/main.mjs", "electron/preload.cjs", "electron/source-control.mjs", "tests/uiux-regressions.smoke.mjs",
  "docs/adr/0008-single-sidebar-flat-ui-and-review-loop.md",
];

/** Purpose: Downscale a pasted image to a 96px data URL in the browser, as the Electron main process does. */
async function mockThumbnailFor(file: File): Promise<string> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 96 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } catch {
    return mockThumbnail;
  }
}
