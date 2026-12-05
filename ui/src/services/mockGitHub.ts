import type {
  GitHubClient,
  GitHubIssue,
  GitHubLabel,
  GitHubLinkedPullRequest,
  GitHubListing,
  GitHubPullRequest,
  GitHubRepositories,
  PullRequestState,
} from "../github-types";
import { snapshot } from "./mockData";

/* The demo's GitHub: two repositories behind the demo projects, read as one user, with a fixed set of
 * pull requests and issues. Ages are counted back from now, so the lists read the same whenever they
 * are opened. An issue is tied to the pull requests that close it and to the demo task started from it. */

const delay = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const viewer = "doses72";

const label = {
  bug: { name: "bug", color: "d73a4a" },
  enhancement: { name: "enhancement", color: "a2eeef" },
  docs: { name: "documentation", color: "0075ca" },
  firstIssue: { name: "good first issue", color: "7057ff" },
  dependencies: { name: "dependencies", color: "0366d6" },
  ui: { name: "ui", color: "c5def5" },
  memory: { name: "memory", color: "bfd4f2" },
  workflows: { name: "workflows", color: "d4c5f9" },
  harness: { name: "harness", color: "fbca04" },
  performance: { name: "performance", color: "f9d0c4" },
  release: { name: "release", color: "0e8a16" },
  linux: { name: "linux", color: "e99695" },
  sync: { name: "sync", color: "1d76db" },
} satisfies Record<string, GitHubLabel>;

type PullSeed = Omit<GitHubPullRequest, "url" | "createdAt" | "updatedAt" | "base" | "closes"> & { updated: number; created: number; base?: string; closes?: number[] };
/** An issue names the demo task started from it by that task's title. */
type IssueSeed = Omit<GitHubIssue, "url" | "createdAt" | "updatedAt" | "pullRequests" | "taskThreadId"> & { updated: number; created: number; task?: string };

const pulls: Record<string, PullSeed[]> = {
  "demo/cleo": [
    { number: 268, title: "给侧栏底栏加上 GitHub 与用量入口", state: "open", draft: true, author: "doses72", branch: "feat/sidebar-entries",
      labels: [label.ui, label.enhancement], comments: 0, additions: 412, deletions: 38, changedFiles: 9,
      checks: { passed: 1, failed: 0, pending: 2 }, review: null, reviewers: [], closes: [263], updated: 2, created: 5,
      body: "底栏的设置入口改为图标，旁边新增 Pull requests、Issues 和用量三个入口，点击后各自打开一个弹窗。\n\n- 入口只在后端提供对应能力时显示\n- 命令面板里也能打开\n\n还差：窄窗口下弹窗的布局。\n\nCloses #263" },
    { number: 266, title: "运行中切换 harness 时保留排队的消息", state: "open", draft: false, author: "doses72", branch: "fix/queue-on-harness-switch",
      labels: [label.bug, label.harness], comments: 3, additions: 96, deletions: 21, changedFiles: 4,
      checks: { passed: 4, failed: 0, pending: 0 }, review: "approved", reviewers: [], closes: [262], updated: 5, created: 27,
      body: "切换 harness 会重建输入框上方的队列，排队中的消息因此丢失。\n\n现在队列按对话保存，切换后原样恢复；交接失败时也不清空。\n\nFixes #262" },
    { number: 264, title: "工作流画布支持框选多个节点", state: "open", draft: false, author: "doses72", branch: "feat/canvas-marquee",
      labels: [label.workflows, label.enhancement], comments: 7, additions: 534, deletions: 112, changedFiles: 12,
      checks: { passed: 3, failed: 1, pending: 0 }, review: "changes_requested", reviewers: [], updated: 26, created: 96,
      body: "在画布空白处拖动可以框选节点，选中的节点一起移动、一起删除。\n\n按住 Shift 追加选择。smoke:workflows 里有一条用例在窄窗口下还没过。" },
    { number: 261, title: "记忆整理失败时在记忆页给出重试", state: "open", draft: false, author: "qiao-an", branch: "fix/dream-retry",
      labels: [label.memory, label.bug], comments: 1, additions: 141, deletions: 17, changedFiles: 5,
      checks: { passed: 4, failed: 0, pending: 0 }, review: "review_required", reviewers: ["doses72", "lin-mo"], updated: 50, created: 74,
      body: "整理失败的来源此前只在日志里留痕。记忆页现在列出失败的来源和原因，并提供重试。" },
    { number: 259, title: "把上下文圆环的读数缓存到线程", state: "open", draft: false, author: "doses72", branch: "perf/context-ring-cache",
      labels: [label.performance], comments: 2, additions: 73, deletions: 40, changedFiles: 3,
      checks: { passed: 4, failed: 0, pending: 0 }, review: "review_required", reviewers: ["qiao-an"], updated: 76, created: 120,
      body: "切换对话时圆环会先消失再出现。读数随线程缓存后，回到对话立即显示上一次的占用。" },
    { number: 255, title: "升级 Electron 到 39 并修复沙盒预加载", state: "open", draft: false, author: "renovate-bot", branch: "deps/electron-39",
      labels: [label.dependencies], comments: 4, additions: 208, deletions: 187, changedFiles: 6,
      checks: { passed: 3, failed: 0, pending: 1 }, review: "review_required", reviewers: ["doses72"], updated: 150, created: 212,
      body: "Electron 38 → 39。预加载脚本在沙盒里不能再 require 相对路径，改为打包进单个文件。" },
    { number: 258, title: "停止任务时逐个结束后台进程", state: "merged", draft: false, author: "doses72", branch: "fix/stop-background-tasks",
      labels: [label.bug], comments: 2, additions: 187, deletions: 64, changedFiles: 7,
      checks: { passed: 4, failed: 0, pending: 0 }, review: "approved", reviewers: [], updated: 98, created: 140,
      body: "停止不再直接丢弃 Claude 进程，而是逐个结束这次运行启动的后台任务，进程留给下一条消息。" },
    { number: 256, title: "跳过先于提示到达的旧结果", state: "merged", draft: false, author: "doses72", branch: "fix/stale-result",
      labels: [label.bug, label.harness], comments: 3, additions: 84, deletions: 19, changedFiles: 4,
      checks: { passed: 4, failed: 0, pending: 0 }, review: "approved", reviewers: [], closes: [253], updated: 46, created: 60,
      body: "上一轮迟到的 result 不再被当作新一轮的回复。\n\nFixes #253" },
    { number: 252, title: "v0.15.7 发布准备", state: "merged", draft: false, author: "doses72", branch: "release/v0.15.7",
      labels: [label.release], comments: 0, additions: 61, deletions: 12, changedFiles: 5,
      checks: { passed: 4, failed: 0, pending: 0 }, review: "approved", reviewers: [], updated: 122, created: 126,
      body: "版本号、发布说明和依赖锁。" },
    { number: 249, title: "按最后一条用户消息排序对话", state: "merged", draft: false, author: "qiao-an", branch: "fix/session-order-by-last-query",
      labels: [label.ui], comments: 5, additions: 118, deletions: 46, changedFiles: 6,
      checks: { passed: 4, failed: 0, pending: 0 }, review: "approved", reviewers: [], updated: 190, created: 236,
      body: "侧栏原先按更新时间排序，后台事件会把旧对话顶上来。现在只有用户发送的消息改变顺序。" },
    { number: 245, title: "README 截图按语言与主题区分", state: "merged", draft: false, author: "doses72", branch: "docs/readme-screenshots-language-and-theme",
      labels: [label.docs], comments: 1, additions: 94, deletions: 58, changedFiles: 20,
      checks: { passed: 2, failed: 0, pending: 0 }, review: null, reviewers: [], updated: 214, created: 220,
      body: "每张截图有中英文、明暗四个版本，随读者的 GitHub 主题切换。" },
    { number: 243, title: "尝试用 WebGL 重画时间线", state: "closed", draft: false, author: "lin-mo", branch: "spike/webgl-timeline",
      labels: [label.performance], comments: 9, additions: 1420, deletions: 310, changedFiles: 18,
      checks: { passed: 2, failed: 2, pending: 0 }, review: null, reviewers: [], updated: 290, created: 410,
      body: "长对话滚动的试验。文字渲染和选中都要自己实现，收益不足以覆盖成本，先关闭。" },
  ],
  "demo/orbit-notes": [
    { number: 41, title: "同步引擎：冲突时保留两份笔记", state: "open", draft: false, author: "doses72", branch: "feat/sync-engine",
      labels: [label.sync, label.enhancement], comments: 6, additions: 862, deletions: 143, changedFiles: 21,
      checks: { passed: 2, failed: 1, pending: 0 }, review: "review_required", reviewers: ["wen-zhou"], updated: 7, created: 168,
      body: "两端同时修改同一篇笔记时不再后写覆盖先写，而是保留两份并在列表里标出冲突。\n\n合并策略见 docs/sync.md。离线队列的测试还有一条不稳定。" },
    { number: 39, title: "导出接口的分页参数校验", state: "open", draft: false, author: "wen-zhou", branch: "fix/export-paging",
      labels: [label.bug], comments: 2, additions: 58, deletions: 9, changedFiles: 3,
      checks: { passed: 3, failed: 0, pending: 0 }, review: "approved", reviewers: [], closes: [40], updated: 31, created: 55,
      body: "page 与 page_size 为负数或超过上限时返回 422，末页的游标返回 null。\n\nFixes #40" },
    { number: 37, title: "笔记列表虚拟滚动", state: "merged", draft: false, author: "doses72", branch: "perf/virtual-list",
      labels: [label.performance], comments: 3, additions: 276, deletions: 91, changedFiles: 8,
      checks: { passed: 3, failed: 0, pending: 0 }, review: "approved", reviewers: [], updated: 260, created: 300,
      body: "一万篇笔记时列表只渲染可见的行。" },
  ],
};

const issues: Record<string, IssueSeed[]> = {
  "demo/cleo": [
    { number: 267, title: "窄窗口下设置弹窗的导航被截断", state: "open", closedAs: null, author: "lin-mo", assignees: ["doses72"],
      labels: [label.bug, label.ui], comments: 2, updated: 3, created: 20,
      body: "窗口宽度小于 540px 时，设置弹窗顶部的横向导航只能看到前三项，后面的页面无法到达。\n\n复现：把窗口拖到最窄，打开设置。\n期望：导航可以横向滚动，或换成下拉。" },
    { number: 265, title: "Claude 任务在锁屏唤醒后重复收到上一条消息", state: "open", closedAs: null, author: "qiao-an", assignees: ["doses72"],
      labels: [label.bug, label.harness], comments: 5, updated: 9, created: 44, task: "统一 managed 与 native sessions",
      body: "任务运行中合上电脑，唤醒后同一条消息在对话里出现两次，agent 也执行了两遍。\n\n只在 Claude 上见到，Codex 正常。日志里有两次 resume。" },
    { number: 263, title: "希望可以从 Issue 直接新建任务", state: "open", closedAs: null, author: "wen-zhou", assignees: ["doses72"],
      labels: [label.enhancement], comments: 4, updated: 28, created: 70, task: "完成独立桌面 UI",
      body: "现在要把 Issue 的链接和描述手动粘进输入框。希望在 Cleo 里能看到仓库的 Issue，选一个就开始任务。" },
    { number: 262, title: "切换 harness 后排队的消息丢失", state: "open", closedAs: null, author: "lin-mo", assignees: ["doses72"],
      labels: [label.bug, label.harness], comments: 3, updated: 30, created: 60,
      body: "任务运行中先排了两条消息，再把 harness 从 Codex 换成 Claude，输入框上方的队列被清空。" },
    { number: 260, title: "用量面板：按项目查看 token 消耗", state: "open", closedAs: null, author: "doses72", assignees: ["doses72"],
      labels: [label.enhancement], comments: 1, updated: 52, created: 52, task: "修正 Codex 用量显示",
      body: "任务用量只在每个对话的检查器里。需要一个汇总：最近一段时间各 harness、各模型、各项目用了多少。" },
    { number: 257, title: "工作流运行记录导出为 Markdown", state: "open", closedAs: null, author: "lin-mo", assignees: [],
      labels: [label.enhancement, label.workflows], comments: 0, updated: 80, created: 80,
      body: "评审类的工作流跑完后，想把每个节点的结论导出成一份 Markdown，贴到 PR 里。" },
    { number: 254, title: "Linux 上托盘图标在 Wayland 不显示", state: "open", closedAs: null, author: "hao-ran", assignees: [],
      labels: [label.bug, label.linux], comments: 6, updated: 146, created: 300,
      body: "GNOME 46 + Wayland，关闭窗口后进程还在，但托盘里没有图标，无法再打开窗口。X11 下正常。" },
    { number: 251, title: "记忆页搜索不区分全角与半角", state: "open", closedAs: null, author: "qiao-an", assignees: [],
      labels: [label.bug, label.memory, label.firstIssue], comments: 1, updated: 170, created: 196,
      body: "搜索“ＵＩ”找不到写作“UI”的记忆。比较前应当先做 NFKC 归一化。" },
    { number: 248, title: "文档：补充 ACP harness 的接入步骤", state: "open", closedAs: null, author: "wen-zhou", assignees: ["lin-mo"],
      labels: [label.docs], comments: 3, updated: 240, created: 330,
      body: "配置说明里只有 Codex 和 Claude。ACP harness 需要的字段和权限选项没有写。" },
    { number: 253, title: "先于提示到达的旧结果被当作本轮回复", state: "closed", closedAs: "completed", author: "doses72", assignees: ["doses72"],
      labels: [label.bug, label.harness], comments: 4, updated: 46, created: 150,
      body: "上一轮迟到的 result 在新提示之后才到，被显示成新一轮的回复。" },
    { number: 228, title: "运行中的 Claude 回合支持原生引导", state: "closed", closedAs: "completed", author: "lin-mo", assignees: ["doses72"],
      labels: [label.enhancement, label.harness], comments: 8, updated: 47, created: 520,
      body: "Steer 目前对 Claude 是排队到回合结束。SDK 已经支持回合中途送入消息。" },
    { number: 246, title: "支持 Windows 7", state: "closed", closedAs: "not_planned", author: "guest-1024", assignees: [],
      labels: [], comments: 2, updated: 262, created: 280,
      body: "公司电脑还是 Windows 7，安装包打不开。" },
  ],
  "demo/orbit-notes": [
    { number: 40, title: "导出接口没有校验分页参数", state: "open", closedAs: null, author: "doses72", assignees: ["wen-zhou"],
      labels: [label.bug], comments: 2, updated: 31, created: 90, task: "为笔记导出接口补上分页参数的校验",
      body: "page=-1 时接口返回 500。page 与 page_size 都应当校验范围。" },
    { number: 36, title: "导出文件名缺少日期后缀", state: "closed", closedAs: "completed", author: "wen-zhou", assignees: ["doses72"],
      labels: [label.bug], comments: 1, updated: 72, created: 110,
      body: "同一天导出两次会互相覆盖。" },
  ],
};

const stamp = <T extends { updated: number; created: number; number: number }>(slug: string, path: "pull" | "issues", seed: T) => {
  const { updated, created, ...item } = seed;
  return { ...item, createdAt: hoursAgo(created), updatedAt: hoursAgo(updated), url: `https://github.com/${slug}/${path}/${seed.number}` };
};

/** Older items that a read does not bring: a repository's history is longer than one read. */
const older: Record<string, Partial<Record<PullRequestState, number>>> = {
  "demo/cleo:issues": { closed: 38 },
};

const listing = <T extends { state: PullRequestState }>(key: string, items: T[]): GitHubListing<T> => {
  const totals = { open: 0, merged: 0, closed: 0, ...older[key] };
  for (const item of items) totals[item.state] += 1;
  return { items, totals };
};

export class MockGitHubClient implements GitHubClient {
  /** Tasks started from an issue in this run, by `slug#number`. */
  private readonly linked = new Map<string, string>();

  async repositories(): Promise<GitHubRepositories> {
    await delay(160);
    return { unavailable: null, viewer, repositories: [
      { slug: "demo/cleo", projectId: "cleo-agent", projectName: "Cleo AI agent" },
      { slug: "demo/orbit-notes", projectId: "orbit-notes", projectName: "Orbit Notes" },
    ] };
  }

  async pullRequests(slug: string): Promise<GitHubListing<GitHubPullRequest>> {
    await delay(420);
    return listing(`${slug}:pulls`, (pulls[slug] ?? []).map((seed) => ({ base: "main", closes: [], ...stamp(slug, "pull", seed) })));
  }

  async issues(slug: string): Promise<GitHubListing<GitHubIssue>> {
    await delay(420);
    return listing(`${slug}:issues`, (issues[slug] ?? []).map(({ task: title, ...seed }) => {
      const pullRequests: GitHubLinkedPullRequest[] = (pulls[slug] ?? []).filter((pull) => pull.closes?.includes(seed.number))
        .map(({ number, title: name, state, draft, checks }) => ({ number, title: name, state, draft, checks }));
      // The task is looked up when the list is read: the demo's workflow conversations get their ids at start.
      const thread = title ? snapshot.threads.find((candidate) => candidate.title === title) : undefined;
      return { ...stamp(slug, "issues", seed), pullRequests, taskThreadId: this.linked.get(`${slug}#${seed.number}`) ?? thread?.id ?? null };
    }));
  }

  async linkTask(slug: string, issue: number, threadId: string): Promise<void> {
    this.linked.set(`${slug}#${issue}`, threadId);
  }
}
