import { t as tr } from "../../electron/i18n.mjs";
import { CREATE_WORKFLOW_SKILL } from "../workflow-command";
import type {
  ChangeFile,
  MemoryEntry,
  MemoryOverview,
  Project,
  RuntimeProfile,
  Thread,
  WorkspaceSnapshot,
} from "../types";

/** A 96x60 "screenshot" the mock attaches to a message; the desktop app sends real PNG/JPEG thumbnails. */
export const mockThumbnail = "data:image/svg+xml;utf8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="60" viewBox="0 0 96 60">'
  + '<rect width="96" height="60" rx="6" fill="#1f2430"/><rect x="8" y="8" width="24" height="44" rx="3" fill="#2d3443"/>'
  + '<rect x="38" y="8" width="50" height="10" rx="3" fill="#6b8afd"/><rect x="38" y="24" width="50" height="6" rx="3" fill="#3b4256"/>'
  + '<rect x="38" y="34" width="40" height="6" rx="3" fill="#3b4256"/><rect x="38" y="44" width="30" height="8" rx="4" fill="#4cc38a"/></svg>');

const uiChanges: ChangeFile[] = [
  {
    path: "ui/src/App.tsx",
    status: "added",
    additions: 428,
    deletions: 0,
    diff: `@@ -0,0 +1,18 @@
+export function App() {
+  const workspace = useCleoWorkspace();
+
+  return (
+    <div className="app-shell">
+      <WorkspaceRail />
+      <ThreadSidebar />
+      <Conversation />
+      <Inspector />
+    </div>
+  );
+}`,
  },
  {
    path: "ui/src/index.css",
    status: "added",
    additions: 812,
    deletions: 0,
    diff: `@@ -0,0 +1,12 @@
+:root {
+  --canvas: #0b0d10;
+  --surface: #111419;
+  --text: #eef1f5;
+  --muted: #8b929d;
+  --accent: #6be4ed;
+}
+
+.app-shell {
+  display: grid;
+  height: 100vh;
+}`,
  },
  {
    path: "ui/src/services/mockCleoClient.ts",
    status: "added",
    additions: 146,
    deletions: 0,
    diff: `@@ -0,0 +1,10 @@
+export class MockCleoClient implements CleoClient {
+  async *streamTurn(threadId: string, prompt: string) {
+    yield createThinkingEvent(threadId);
+    await delay(640);
+    yield createPlanEvent(prompt);
+    await delay(520);
+    yield createToolEvent("done");
+  }
+}`,
  },
  {
    path: "ui/electron/main.mjs",
    status: "added",
    additions: 58,
    deletions: 0,
    diff: `@@ -0,0 +1,11 @@
+const window = new BrowserWindow({
+  width: 1440,
+  height: 920,
+  minWidth: 980,
+  minHeight: 680,
+  titleBarStyle: "hidden",
+  webPreferences: {
+    contextIsolation: true,
+    nodeIntegration: false,
+    sandbox: true,
+  },
+});`,
  },
];

/** The presets the backend lists per provider type (cleo/desktop/runtime_permissions.py). */
export const permissionPresets: Record<"codex" | "claude", NonNullable<RuntimeProfile["permissionOptions"]>> = {
  codex: {
    access: [], approval: [],
    presets: [
      { value: "ask", get label() { return tr("permissions.ask"); }, get description() { return tr("permissions.askDescription"); }, update: { approval: "user", access: "workspace-write" } },
      { value: "review", get label() { return tr("permissions.review"); }, get description() { return tr("permissions.reviewDescription"); }, update: { approval: "auto_review", access: "workspace-write" } },
      { value: "full", get label() { return tr("runtime_labels.full_access"); }, get description() { return tr("permissions.fullDescription"); }, update: { approval: "deny_all", access: "full-access" } },
    ],
    get reason() { return tr("permissions.scope"); },
  },
  claude: {
    access: [], approval: [],
    presets: [
      { value: "ask", get label() { return tr("permissions.ask"); }, get description() { return tr("permissions.askDescription"); }, update: { approval: "default" } },
      { value: "review", get label() { return tr("permissions.review"); }, get description() { return tr("permissions.reviewDescription"); }, update: { approval: "auto" } },
      { value: "full", get label() { return tr("runtime_labels.full_access"); }, get description() { return tr("permissions.fullDescription"); }, update: { approval: "bypassPermissions" } },
    ],
    get reason() { return tr("permissions.scope"); },
  },
};

export const projects: Project[] = [
  {
    id: "cleo-agent",
    space: "productivity",
    name: "Cleo AI agent",
    path: "C:\\Projects\\Cleo-AI-agent",
    branch: "main",
    dirtyFiles: 5,
    accent: "#6be4ed",
    removable: true,
  },
  {
    id: "orbit-notes",
    space: "productivity",
    name: "Orbit Notes",
    path: "D:\\projects\\orbit-notes",
    branch: "feat/sync-engine",
    dirtyFiles: 0,
    accent: "#a78bfa",
    removable: true,
  },
  {
    id: "productivity:general",
    space: "productivity",
    name: "general",
    path: "C:\\Users\\cleo\\AppData\\Local\\Cleo\\workspaces\\general",
    accent: "#9aa39c",
    removable: false,
    managed: true,
  },
  {
    id: "general",
    space: "chat",
    name: "General",
    path: "memory://general",
    accent: "#f3b768",
  },
];

export const threads: Thread[] = [
  {
    id: "desktop-ui",
    runtime: { provider: "codex", model: "gpt-5.6-sol", effort: null, access: "workspace-write", approval: "user" , permissionOptions: permissionPresets.codex },
    space: "productivity",
    projectId: "cleo-agent",
    title: "完成独立桌面 UI",
    summary: "Electron 前端、mock 数据层与完整交互流程",
    updatedAt: "刚刚",
    status: "completed",
    changes: uiChanges,
    changeHistory: [
      {
        id: "desktop-ui-foundation",
        title: "建立桌面 UI 骨架",
        createdAt: "12 分钟前",
        changes: uiChanges.slice(0, 2),
      },
    ],
    usage: { used: 38420, limit: 128000, input: 34002, output: 4418 },
    // A routed task: the main session plus two delegated subtasks and the evaluator that judged them.
    taskUsage: {
      scope: "task", title: "完成独立桌面 UI", total: 61240, input: 51200, output: 10040, reportedCalls: 4, missingCalls: 0, complete: true,
      referenceUsd: 0.4126,
      // Shaped like the backend ledger: one row per (session, model), a worker's `part` names its job,
      // and the task-boundary classifier is also recorded as an evaluator.
      breakdown: [
        { role: "main", part: "主任务执行与调度", provider: "codex", model: "gpt-5.6-sol", total: 38420 },
        { role: "worker", part: "侧栏与导航重构", provider: "claude", model: "claude-opus-5-5", total: 14210 },
        { role: "worker", part: "补充回归测试", provider: "codex", model: "gpt-5.6-sol", total: 6140 },
        { role: "evaluator", part: "验收评审", provider: "deepseek", model: "deepseek-v4-flash", total: 2210 },
        { role: "evaluator", part: "任务边界判断", provider: "deepseek", model: "deepseek-v4-flash", total: 260 },
      ],
      models: [
        { provider: "codex", model: "gpt-5.6-sol", total: 44560, input: 37000, output: 7560, reportedCalls: 2, referenceUsd: 0.2611 },
        { provider: "claude", model: "claude-opus-5-5", total: 14210, input: 12100, output: 2110, reportedCalls: 1, referenceUsd: 0.1471 },
        { provider: "deepseek", model: "deepseek-v4-flash", total: 2470, input: 2100, output: 370, reportedCalls: 1, referenceUsd: 0.0044 },
      ],
    },
    items: [
      {
        id: "user-desktop",
        type: "message",
        role: "user",
        content:
          "距离好用就差一点了。我需要完整的 UI，前端参照 T3 Code，但先不要和后端结合；另外不要做成 Web UI，要做成独立应用。",
        time: "16:38",
        attachments: [
          { name: "t3-code-reference.png", path: "C:/Users/demo/Pictures/t3-code-reference.png", mimeType: "image/png", size: 184_320, thumbnail: mockThumbnail },
          { name: "desktop-requirements.md", path: "C:/Users/demo/Documents/desktop-requirements.md", mimeType: "text/markdown", size: 4_812 },
        ],
        // As the backend records it: the project's preferences given to the agent before this turn.
        memoryContext: { count: 2, entries: [
          { id: "pref-desktop", content: "体验型 UI 应以独立应用交付，不把浏览器页面当作最终产品表面。" },
          { id: "project-local-first", content: "在这个项目中，每次修改后简短列出变更文件和验证结果。" },
        ] },
      },
      {
        id: "thought-desktop",
        type: "thought",
        content: "梳理 Cleo 的 session、harness、memory 与 runtime 边界",
        status: "done",
      },
      {
        id: "plan-desktop",
        type: "plan",
        title: "实现计划",
        steps: [
          { label: "确认桌面产品结构与视觉方向", status: "done" },
          { label: "建立 Electron 与 mock client 边界", status: "done" },
          { label: "完成会话、变更、记忆和设置界面", status: "done" },
          { label: "启动应用并完成体验验收", status: "running" },
        ],
      },
      {
        id: "tool-desktop-memory",
        type: "tool",
        name: "mcp__cleo_memory__search_long_term_memory",
        command: "{\"query\": \"桌面 UI 偏好\"}",
        status: "done",
        output: "{\"results\": [{\"id\": \"pref-desktop\", \"content\": \"偏好独立桌面应用\"}]}",
      },
      {
        id: "tool-desktop-test",
        type: "tool",
        name: "shell",
        command: "npm test",
        status: "done",
        exitCode: 1,
        durationMs: 8420,
        output: "✖ sidebar keeps the active thread visible\n  expected 3 rows, got 2\n1 failed, 41 passed",
      },
      {
        id: "tool-desktop",
        type: "tool",
        name: "workspace",
        command: "npm run build",
        status: "done",
        exitCode: 0,
        durationMs: 3210,
        output: "renderer built · electron entry ready · 0 type errors",
      },
      {
        id: "notice-desktop",
        type: "notice",
        tone: "success",
        title: "独立桌面体验版已就绪",
        detail: "当前使用本地 mock runtime；消息、工具、计划与变更均可交互。",
      },
      {
        id: "assistant-desktop",
        type: "message",
        role: "assistant",
        content:
          "第一版桌面工作区已经成形。界面层只依赖 CleoClient 协议，当前实现是可流式返回事件的 mock client。后续接入 Python 后端时，只需要新增 IPC bridge，不会改动消息流、侧栏或检查器组件。你可以先新建一个任务，完整体验发送、执行、工具展开和变更查看。",
        time: "16:47",
      },
    ],
  },
  // Two subtasks that subtask routing delegated from "完成独立桌面 UI" (listed under it, not as tasks of their own).
  {
    id: "agent-sidebar-refactor",
    parentId: "desktop-ui",
    routingTaskId: "task_sidebar",
    runtime: { provider: "claude", model: "claude-opus-5-5", effort: null, access: "workspace-write", approval: "user", permissionOptions: permissionPresets.claude },
    space: "productivity",
    projectId: "cleo-agent",
    title: "侧栏与导航重构",
    summary: "把四个空间合并成一条侧栏",
    updatedAt: "12 分钟前",
    status: "completed",
    changes: [],
    usage: { used: 14210, limit: 200000, input: 12100, output: 2110 },
    items: [
      { id: "user-sidebar-sub", type: "message", role: "user", content: "把四个空间合并成一条侧栏，保留记忆入口。", time: "16:40" },
      { id: "assistant-sidebar-sub", type: "message", role: "assistant", content: "侧栏已合并：新任务、搜索、记忆在顶部，下面按项目列出任务。", time: "16:44" },
    ],
  },
  {
    id: "agent-regression-tests",
    parentId: "desktop-ui",
    routingTaskId: "task_tests",
    runtime: { provider: "codex", model: "gpt-5.6-sol", effort: null, access: "workspace-write", approval: "user", permissionOptions: permissionPresets.codex },
    space: "productivity",
    projectId: "cleo-agent",
    title: "补充回归测试",
    summary: "为侧栏和检查器补测试",
    updatedAt: "10 分钟前",
    status: "completed",
    changes: [],
    usage: { used: 6140, limit: 128000, input: 5200, output: 940 },
    items: [
      { id: "user-tests-sub", type: "message", role: "user", content: "为新的侧栏和检查器补回归测试。", time: "16:44" },
      { id: "assistant-tests-sub", type: "message", role: "assistant", content: "新增 4 项回归测试，其中 1 项暴露了侧栏行数问题，已交给主任务处理。", time: "16:46" },
    ],
  },
  {
    id: "session-hub",
    runtime: { provider: "claude", model: "claude-opus-5-5", effort: null, access: "workspace-write", approval: "user" , permissionOptions: permissionPresets.claude },
    space: "productivity",
    projectId: "cleo-agent",
    title: "统一 managed 与 native sessions",
    summary: "检查 SessionHub 的恢复与去重路径",
    updatedAt: "今天 14:22",
    status: "attention",
    changes: [],
    usage: { used: 21980, limit: 128000, input: 18889, output: 3091 },
    items: [
      {
        id: "user-session",
        type: "message",
        role: "user",
        content: "检查 managed 和 native thread 合并后是否还会重复。",
        time: "14:04",
        attachments: [
          { name: "session-hub-trace.log", path: "D:/doses72Proj/Cleo-AI-agent/logs/session-hub-trace.log", mimeType: "text/plain", size: 27_904 },
        ],
      },
      {
        id: "assistant-session",
        type: "message",
        role: "assistant",
        content: "我确认了聚合层按 native id 去重，但恢复失败时缺少明确的可恢复提示。下一步建议补一条针对 provider history 不可用的回归测试。",
        time: "14:22",
      },
    ],
  },
  {
    id: "limits",
    runtime: { provider: "codex", model: "gpt-5.6-sol", effort: null, access: "workspace-write", approval: "user" , permissionOptions: permissionPresets.codex },
    space: "productivity",
    projectId: "cleo-agent",
    title: "修正 Codex 用量显示",
    summary: "统一 5 小时和每周额度的状态投影",
    updatedAt: "昨天",
    status: "completed",
    changes: [],
    usage: { used: 8870, limit: 128000, input: 7768, output: 1102 },
    items: [
      {
        id: "assistant-limits",
        type: "message",
        role: "assistant",
        content: "用量栏现在优先显示账户限额，SDK 没有返回限额时才回退到上下文窗口，避免把两种百分比混在一起。",
        time: "昨天 18:10",
      },
    ],
  },
  {
    id: "merge-exports",
    runtime: { provider: "claude", model: "claude-sonnet-5-5", effort: null, access: "workspace-write", approval: "user" , permissionOptions: permissionPresets.claude },
    space: "productivity",
    projectId: "productivity:general",
    title: "把导出的 CSV 合并成一张表",
    summary: "不关联项目的一次性脚本",
    updatedAt: "前天",
    status: "completed",
    changes: [],
    usage: { used: 5120, limit: 128000, input: 4480, output: 640 },
    items: [
      {
        id: "user-merge",
        type: "message",
        role: "user",
        content: "桌面上有 12 个导出的 CSV，字段一样，帮我合并成一张表并去掉重复行。",
        time: "前天 21:04",
      },
      {
        id: "assistant-merge",
        type: "message",
        role: "assistant",
        content: "已合并为 `merged.csv`，共 3,418 行，去掉了 97 条重复记录。脚本保存为 `merge_exports.py`，下次导出后可以直接重跑。",
        time: "前天 21:06",
      },
    ],
  },
  {
    id: "weekly-plan",
    runtime: { provider: "deepseek", model: "deepseek-v4-flash", effort: null, access: "workspace-write", approval: "user" },
    space: "chat",
    projectId: "general",
    title: "这周真正重要的三件事",
    summary: "收束 UI、稳定 session、安排一次完整体验",
    updatedAt: "今天 09:10",
    status: "idle",
    changes: [],
    usage: { used: 5260, limit: 128000, input: 4390, output: 870 },
    items: [
      {
        id: "user-plan",
        type: "message",
        role: "user",
        content: "我这周事情很多，帮我把注意力收回来。",
        time: "09:02",
      },
      {
        id: "assistant-plan",
        type: "message",
        role: "assistant",
        content:
          "先只守住三件事：把 Cleo 的桌面体验做完整；把 session 恢复路径跑通；留一段不被打断的时间亲自使用它。其他事情先放进停车场，不需要同时推进。",
        time: "09:10",
      },
    ],
  },
  {
    id: "product-tone",
    runtime: { provider: "deepseek", model: "deepseek-v4-flash", effort: null, access: "workspace-write", approval: "user" },
    space: "chat",
    projectId: "general",
    title: "Cleo 的产品语气",
    summary: "聪明、克制、有温度，但不表演亲密",
    updatedAt: "周六",
    status: "idle",
    changes: [],
    usage: { used: 9030, limit: 128000, input: 7690, output: 1340 },
    items: [
      {
        id: "assistant-tone",
        type: "message",
        role: "assistant",
        content: "Cleo 不应该像客服，也不应该像一层套在模型外面的吉祥物。她需要准确理解上下文，在需要的时候给出判断，其他时候安静地把工作做好。",
        time: "周六 22:18",
      },
    ],
  },
];

export const memories: MemoryEntry[] = [
  {
    id: "pref-desktop",
    scope: "preference",
    title: "偏好独立桌面应用",
    content: "体验型 UI 应以独立应用交付，不把浏览器页面当作最终产品表面。",
    source: "完成独立桌面 UI",
    updatedAt: "刚刚",
  },
  {
    id: "project-local-first",
    scope: "project",
    title: "修改后列出变更文件",
    content: "在这个项目中，每次修改后简短列出变更文件和验证结果。",
    source: "Cleo AI agent / MEMORY.md",
    updatedAt: "昨天",
  },
  {
    id: "project-boundaries",
    scope: "project",
    title: "解释先给结论",
    content: "解释这个项目的实现时，先给结论再说明依据。",
    source: "Architecture review",
    updatedAt: "3 天前",
  },
];

export const memoryOverview: MemoryOverview = {
  schema_version: 1,
  summary: {
    active_memories: memories.length,
    project_memories: 3,
    project_scopes: 2,
    pending_sources: 2,
  },
  dream_agent: {
    status: "attention",
    last_processed_at: new Date(Date.now() - 8 * 60 * 1000).toISOString(),
    pending_count: 1,
    running_count: 0,
    failed_count: 1,
  },
  project_summaries: [
    { space: "productivity", project: "Cleo-AI-agent", memory_count: 2, updated_at: new Date(Date.now() - 5 * 60 * 1000).toISOString() },
    { space: "non_productivity", project: "general", memory_count: 1, updated_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() },
  ],
  review_sources: [
    {
      id: "productivity:Cleo-AI-agent:desktop-ui",
      space: "productivity",
      project: "Cleo-AI-agent",
      session_id: "desktop-ui",
      title: "完成独立桌面 UI",
      status: "pending",
      source_version: 3,
      last_event_seq: 28,
      failure_count: 0,
      last_error: null,
      updated_at: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
    },
    {
      id: "non_productivity:general:product-tone",
      space: "non_productivity",
      project: "general",
      session_id: "product-tone",
      title: "Cleo 的产品语气",
      status: "failed",
      source_version: 2,
      last_event_seq: 11,
      failure_count: 1,
      last_error: "模型请求在整理完成前中断，可以重新运行。",
      updated_at: new Date(Date.now() - 42 * 60 * 1000).toISOString(),
    },
  ],
  entries: [
    {
      id: "pref-desktop",
      scope: "project",
      space: "non_productivity",
      project: "general",
      category: "preference",
      title: "偏好独立桌面应用",
      content: "体验型 UI 应以独立应用交付，不把浏览器页面当作最终产品表面。",
      confidence: 0.98,
      importance: 5,
      tags: ["desktop", "product"],
      evidence: [{ space: "non_productivity", project: "general", session_id: "desktop-ui", event_id: "user-desktop", observed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString() }],
      evidence_count: 1,
      updated_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    },
    {
      id: "project-local-first",
      scope: "project",
      space: "productivity",
      project: "Cleo-AI-agent",
      category: "preference",
      title: "修改后列出变更文件",
      history: [{ commit: "0123456789abcdef0123456789abcdef01234567", created_at: new Date().toISOString(), summary: "Update change-report preference" }],
      content: "在这个项目中，每次修改后简短列出变更文件和验证结果。",
      confidence: 0.96,
      importance: 5,
      tags: ["architecture", "local-first"],
      evidence: [{ space: "productivity", project: "Cleo-AI-agent", session_id: "desktop-ui", event_id: "assistant-desktop", observed_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() }],
      evidence_count: 1,
      updated_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    },
    {
      id: "project-boundaries",
      scope: "project",
      space: "productivity",
      project: "Cleo-AI-agent",
      category: "preference",
      title: "解释先给结论",
      content: "解释这个项目的实现时，先给结论再说明依据。",
      confidence: 0.94,
      importance: 4,
      tags: ["memory", "isolation"],
      evidence: [{ space: "productivity", project: "Cleo-AI-agent", session_id: "session-hub", event_id: "assistant-session", observed_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString() }],
      evidence_count: 1,
      updated_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    },
  ],
};

export const snapshot: WorkspaceSnapshot = {
  backend: {
    connected: false,
    mode: "mock",
    commands: { chat: [], productivity: [CREATE_WORKFLOW_SKILL] },
  },
  projects,
  threads,
  memories,
  memoryOverview,
  runtime: {
    provider: "Codex",
    model: "gpt-5.5",
    serviceTier: "default",
    supportsFastMode: true,
    effort: "high",
    access: "workspace-write",
    approval: "按需确认",
  },
};

export { uiChanges };
