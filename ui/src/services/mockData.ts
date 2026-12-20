import { t as tr } from "../../electron/i18n.mjs";
import type {
  ChangeFile,
  Project,
  RuntimeProfile,
  SwarmRun,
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
          "距离好用就差一点了。我需要完整的 UI，前端按附件里的参考图来，但先不要和后端结合；另外不要做成 Web UI，要做成独立应用。",
        time: "16:38",
        attachments: [
          { name: "ui-reference.png", path: "C:/Users/demo/Pictures/ui-reference.png", mimeType: "image/png", size: 184_320, thumbnail: mockThumbnail },
          { name: "desktop-requirements.md", path: "C:/Users/demo/Documents/desktop-requirements.md", mimeType: "text/markdown", size: 4_812 },
        ],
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
      // The agent's own swarm: its card sits under this stretch of work.
      {
        id: "tool-desktop-swarm",
        type: "tool",
        name: "mcp__cleo__swarm_start",
        command: "{\"tasks\": [{\"id\": \"sidebar\", \"part\": \"侧栏与导航重构\"}, {\"id\": \"tests\", \"part\": \"补充回归测试\"}], \"concurrency\": 2}",
        status: "done",
        output: "{\"id\": \"swarm_5d1c0a7e9b3f4c2a8e6d1f0b7a9c3e51\", \"status\": \"completed\"}",
      },
      // Old history keeps the tool names it was recorded under. This one is from the weeks Cleo's
      // tools were split over six servers,
      {
        id: "tool-desktop-swarm-status",
        type: "tool",
        name: "mcp__cleo_swarm__status",
        command: "{\"swarm_id\": \"swarm_5d1c0a7e9b3f4c2a8e6d1f0b7a9c3e51\"}",
        status: "done",
        output: "{\"id\": \"swarm_5d1c0a7e9b3f4c2a8e6d1f0b7a9c3e51\", \"status\": \"completed\", \"tasks\": [{\"id\": \"sidebar\", \"status\": \"completed\"}, {\"id\": \"tests\", \"status\": \"completed\"}]}",
      },
      // and this one from before that, when every tool sat on the memory server.
      {
        id: "tool-desktop-memory",
        type: "tool",
        name: "mcp__cleo_memory__browse_memory_source",
        command: "{\"source_id\": \"codex\"}",
        status: "done",
        output: "{\"entries\": [{\"entry\": \"memories/MEMORY.md\"}]}",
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
      // The user's swarm: its card sits under the message that asked for it.
      { id: "user-desktop-swarm", type: "message", role: "user", content: "/swarm 检查安装包在 Windows 和 macOS 上的兼容性", time: "16:52" },
      {
        id: "assistant-desktop-swarm",
        type: "message",
        role: "assistant",
        content: "打包配置已核对：两个平台的入口和图标都正确。Windows 安装路径的检查没有启动，交叉验证因此没有运行。",
        time: "16:55",
      },
    ],
  },
  // The subtasks of the two swarms in "完成独立桌面 UI" (opened from their cards there, not listed as tasks of their own).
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
    id: "agent-packaging-check",
    parentId: "desktop-ui",
    routingTaskId: "task_packaging",
    runtime: { provider: "claude", model: "claude-opus-5-5", effort: null, access: "workspace-write", approval: "user", permissionOptions: permissionPresets.claude },
    space: "productivity",
    projectId: "cleo-agent",
    title: "核对打包配置",
    summary: "检查两个平台的打包入口与图标",
    updatedAt: "5 分钟前",
    status: "completed",
    changes: [],
    usage: { used: 5320, limit: 200000, input: 4610, output: 710 },
    items: [
      { id: "user-packaging-sub", type: "message", role: "user", content: "核对 Windows 和 macOS 的打包入口与图标配置。", time: "16:52" },
      { id: "assistant-packaging-sub", type: "message", role: "assistant", content: "两个平台的入口和图标都正确。", time: "16:54" },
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
    // A chat from before Chat was removed, migrated to a standalone task on the development harness.
    runtime: { provider: "codex", model: "gpt-5.6-sol", effort: null, access: "workspace-write", approval: "user", permissionOptions: permissionPresets.codex },
    space: "productivity",
    projectId: "productivity:general",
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
    // A chat from before Chat was removed, migrated to a standalone task on the development harness.
    runtime: { provider: "codex", model: "gpt-5.6-sol", effort: null, access: "workspace-write", approval: "user", permissionOptions: permissionPresets.codex },
    space: "productivity",
    projectId: "productivity:general",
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

const mockClock = (hour: number, minute: number) => new Date(2026, 0, 12, hour, minute).getTime();

/** The swarms of "完成独立桌面 UI", newest first as the backend lists them: one the user asked
 * for that did not finish, and one the agent started that did. */
export const swarms: Record<string, SwarmRun[]> = {
  "desktop-ui": [
    {
      id: "swarm_8a2f6c1d4e7b4f90a3c5d2e1b6f7a804", manual: true, planned: true, status: "failed", concurrency: 2,
      createdAt: mockClock(16, 52), updatedAt: mockClock(16, 55),
      tasks: [
        { id: "packaging", part: "核对打包配置", after: [], role: "worker", agentId: "agent_packaging", provider: "claude", model: "claude-opus-5-5",
          status: "completed", threadId: "agent-packaging-check", attempts: 1, output: "两个平台的入口和图标都正确。" },
        { id: "install-path", part: "检查 Windows 安装路径", after: [], role: "worker", agentId: "agent_install_path", provider: "codex", model: "gpt-5.6-sol",
          status: "failed", attempts: 1, error: "Codex 登录已过期，任务没有启动。" },
        { id: "verify", part: "交叉验证", after: ["packaging", "install-path"], role: "verifier", agentId: "agent_verify", status: "blocked", attempts: 0 },
      ],
    },
    {
      id: "swarm_5d1c0a7e9b3f4c2a8e6d1f0b7a9c3e51", manual: false, status: "completed", concurrency: 2,
      createdAt: mockClock(16, 40), updatedAt: mockClock(16, 46),
      tasks: [
        { id: "sidebar", part: "侧栏与导航重构", after: [], role: "worker", agentId: "agent_sidebar", provider: "claude", model: "claude-opus-5-5",
          status: "completed", threadId: "agent-sidebar-refactor", attempts: 1, output: "侧栏已合并。" },
        { id: "tests", part: "补充回归测试", after: [], role: "worker", agentId: "agent_tests", provider: "codex", model: "gpt-5.6-sol",
          status: "completed", threadId: "agent-regression-tests", attempts: 1, output: "回归测试已补充。" },
      ],
    },
  ],
};

export const snapshot: WorkspaceSnapshot = {
  backend: {
    connected: false,
    mode: "mock",
    commands: { productivity: ["/create-workflow", "/swarm"] },
  },
  projects,
  threads,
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
