import { cleoClient } from "../../src/services/cleoClient";
import { snapshot } from "../../src/services/mockData";
import type { SwarmRun, Thread, TimelineItem } from "../../src/types";
import type { BrowserContextState } from "../../src/computer-types";

const parent = snapshot.threads[0];
const clients = [
  ["标签切换", "codex", "gpt-6.3-astra"],
  ["草稿恢复", "claude", "claude-opus-5-5"],
  ["分屏拖放", "antigravity", "gemini-4-neon"],
  ["回归测试", "codex", "gpt-6.3-astra"],
];
const now = Date.now();
const batch: SwarmRun = {
  id: "demo-batch", anchorItemId: "launch", manual: false, createdAt: now, updatedAt: now,
  status: "running", concurrency: 3,
  tasks: clients.map(([part, provider, model], i) => ({
    id: String(i), threadId: "demo-" + i, part, provider, model, attempts: i === 3 ? 0 : 1,
    after: i === 3 ? ["0", "1", "2"] : [], role: i === 3 ? "verifier" : "worker",
    status: i === 0 ? "completed" : i === 3 ? "queued" : "running",
  })),
};
const message = (id: string, role: "user" | "assistant", content: string): TimelineItem =>
  ({ id, type: "message", role, content, time: "16:28" });
const replies = [
  "侧栏点击会复用当前标签，已打开的任务可以直接切换。",
  "正在检查新任务草稿和会话草稿能否分别恢复。",
  "正在对照单栏和左右分屏时的拖放位置。",
  "等各项检查结束后再跑一轮回归。",
];
const children = batch.tasks.map((task, i): Thread => ({
  ...parent, id: task.threadId!, parentId: parent.id, routingTaskId: task.id, swarmId: batch.id,
  title: task.part, summary: replies[i], taskUsage: undefined, changes: [], changeHistory: [],
  status: i === 0 ? "completed" : i === 3 ? "idle" : "running",
  runtime: { ...parent.runtime!, provider: task.provider!, model: task.model! },
  items: [message("request", "user", task.part), message("response", "assistant", replies[i])],
}));
const finish = (cancel = false) => {
  for (const [i, task] of batch.tasks.entries()) {
    if (task.status === "completed") continue;
    if (!cancel && task.status === "queued") { task.status = "running"; task.attempts++; }
    else task.status = cancel ? "cancelled" : "completed";
    children[i].status = task.status;
  }
  if (!batch.tasks.some(t => t.status === "running")) {
    batch.status = cancel ? "cancelled" : "completed";
    parent.backgroundRunId = null;
    parent.status = "completed";
  }
};
export const advance = () => finish();

export function seed() {
  snapshot.threads = [parent, ...children, ...snapshot.threads.slice(1).filter(t => t.parentId !== parent.id)];
  snapshot.activeThreadId = parent.id;
  Object.assign(parent, {
    title: "优化工作区标签切换", summary: "验证草稿恢复和分屏拖放",
    status: "running", backgroundRunId: batch.id, taskUsage: undefined,
    runtime: { ...parent.runtime, model: "gpt-6.3-astra" },
    changes: [], changeHistory: [],
    items: [
      message("launch", "user", "帮我检查一下标签切换、草稿恢复和分屏拖放，最后跑一轮回归测试。"),
      message("plan", "assistant", "我会先分别检查这三个场景，等结果齐了再跑回归测试。"),
      message("question", "user", "如果我想留着当前的对话，同时打开另一个任务呢？"),
      message("answer", "assistant", "把侧栏里的任务拖到顶部标签栏。想左右对照，可以直接拖到对话区的右边缘。"),
    ],
  });
  const list = cleoClient.listSwarms.bind(cleoClient);
  const cancel = cleoClient.cancelRun.bind(cleoClient);
  cleoClient.listSwarms = async id => id === parent.id ? [structuredClone(batch)] : list(id);
  cleoClient.cancelRun = async (id, token) => {
    if (id !== parent.id || token !== batch.id) return cancel(id, token);
    finish(true);
    return true;
  };

}

// Let the real tab menu and browser toolbar run offline, without Electron.
export function installBrowser() {
  const contexts: Record<string, BrowserContextState> = {};
  const browser = { contexts, tabs: [], downloads: [], notices: [] };
  const state = { browser, threads: {}, control: {}, siteRequests: [], inflight: [] };
  window.cleoDesktop = {
    confirmHealthy: async () => {}, getUpdateState: async () => ({ phase: "unsupported" }),
    onUpdateState: () => () => {},
    async computer(action: string, data: Record<string, string> = {}) {
      if (action !== "browser") return structuredClone(state);
      const group = contexts[data.threadId] ??= { activeTabId: null, tabs: [], downloads: [], notices: [] };
      const tab = group.tabs.find(t => t.id === data.tabId);
      if (data.action === "newTab") {
        const id = crypto.randomUUID();
        group.tabs.push({ id, title: "", url: "about:blank", zoom: 1, loading: false, canGoBack: false, canGoForward: false,
          crashed: null, unresponsive: false, error: null, dialog: null, fileChooser: null });
        group.activeTabId = id;
        return structuredClone({ ...state, createdTabId: id });
      }
      if (tab && data.action === "close") group.tabs = group.tabs.filter(t => t !== tab);
      if (tab && data.action === "activate") group.activeTabId = tab.id;
      if (tab && data.action === "navigate") tab.url = tab.title = data.url;
      return structuredClone(state);
    },
  } as unknown as Window["cleoDesktop"];
}
