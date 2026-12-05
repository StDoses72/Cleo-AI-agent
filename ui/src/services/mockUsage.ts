import type { UsageClient, UsageDay, UsageModel, UsageRange, UsageReport, UsageSource, UsageTask, UsageTotals } from "../usage-types";

/* The demo's usage report. Each day's figures depend only on how many days ago it was, so the
 * report reads the same whenever it is opened: nothing about it changes while nobody looks. */

const delay = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
const sources: UsageSource[] = ["codex", "claude", "api", "other"];

/** A fixed number in [0, 1) for a day and a channel. */
const noise = (day: number, channel: number) => {
  const value = Math.sin(day * 12.9898 + channel * 78.233) * 43758.5453;
  return value - Math.floor(value);
};

/** The demo runs nothing on another harness. */
const base: Record<UsageSource, number> = { codex: 236_000, claude: 152_000, api: 27_000, other: 0 };
/** Reference USD per token, from the demo task's own ledger. */
const rate: Record<UsageSource, number> = { codex: 5.86e-6, claude: 10.35e-6, api: 1.78e-6, other: 0 };
/** Five working days, then a quiet weekend. */
const week = [1, 0.92, 1.12, 1.04, 0.84, 0.2, 0.12];

function dayTokens(daysAgo: number): Record<UsageSource, number> {
  const tokens = {} as Record<UsageSource, number>;
  sources.forEach((source, channel) => {
    const idle = noise(daysAgo, channel + 11) < 0.07;
    const amount = base[source] * week[daysAgo % 7] * (0.5 + noise(daysAgo, channel)) * (1 - daysAgo / 420);
    tokens[source] = idle ? 0 : Math.round(amount / 10) * 10;
  });
  return tokens;
}

const dayTotal = (tokens: Record<UsageSource, number>) => sources.reduce((sum, source) => sum + tokens[source], 0);

function totals(from: number, days: number): UsageTotals {
  let tokens = 0, referenceUsd = 0, tasks = 0;
  for (let daysAgo = from; daysAgo < from + days; daysAgo += 1) {
    const day = dayTokens(daysAgo);
    tokens += dayTotal(day);
    referenceUsd += sources.reduce((sum, source) => sum + day[source] * rate[source], 0);
    tasks += Math.round(dayTotal(day) / 118_000);
  }
  return { tokens, referenceUsd, tasks };
}

const models: { source: UsageSource; model: string; share: number; perCall: number }[] = [
  { source: "codex", model: "gpt-5.6-sol", share: 0.78, perCall: 21_400 },
  { source: "codex", model: "gpt-5.5", share: 0.22, perCall: 17_800 },
  { source: "claude", model: "claude-opus-5-5", share: 0.61, perCall: 14_200 },
  { source: "claude", model: "claude-sonnet-5-5", share: 0.39, perCall: 9_600 },
  { source: "api", model: "deepseek-v4-flash", share: 1, perCall: 2_400 },
];

const tasks: (Omit<UsageTask, "lastUsedAt" | "referenceUsd"> & { daysAgo: number })[] = [
  { threadId: "session-hub", title: "统一 managed 与 native sessions", project: "Cleo AI agent", source: "claude", model: "claude-opus-5-5", tokens: 412_800, daysAgo: 1 },
  { threadId: null, title: "同步引擎的冲突合并", project: "Orbit Notes", source: "codex", model: "gpt-5.6-sol", tokens: 356_100, daysAgo: 3 },
  { threadId: null, title: "工作流画布支持框选多个节点", project: "Cleo AI agent", source: "codex", model: "gpt-5.6-sol", tokens: 298_400, daysAgo: 5 },
  { threadId: "limits", title: "修正 Codex 用量显示", project: "Cleo AI agent", source: "codex", model: "gpt-5.6-sol", tokens: 184_900, daysAgo: 2 },
  { threadId: "merge-exports", title: "把导出的 CSV 合并成一张表", project: "", source: "claude", model: "claude-sonnet-5-5", tokens: 96_300, daysAgo: 6 },
  { threadId: "desktop-ui", title: "完成独立桌面 UI", project: "Cleo AI agent", source: "codex", model: "gpt-5.6-sol", tokens: 61_240, daysAgo: 0 },
  { threadId: null, title: "排查发布包签名失败", project: "Cleo AI agent", source: "codex", model: "gpt-5.5", tokens: 221_500, daysAgo: 19 },
  { threadId: null, title: "迁移旧版记忆目录", project: "Cleo AI agent", source: "claude", model: "claude-opus-5-5", tokens: 143_700, daysAgo: 12 },
  { threadId: null, title: "首版同步协议设计", project: "Orbit Notes", source: "claude", model: "claude-opus-5-5", tokens: 455_300, daysAgo: 72 },
  { threadId: null, title: "评估向量检索方案", project: "Orbit Notes", source: "claude", model: "claude-opus-5-5", tokens: 388_000, daysAgo: 51 },
  { threadId: null, title: "重写导出模块的测试", project: "Orbit Notes", source: "codex", model: "gpt-5.6-sol", tokens: 132_000, daysAgo: 34 },
];

const localDate = (daysAgo: number) => {
  const at = new Date();
  at.setHours(12, 0, 0, 0);
  at.setDate(at.getDate() - daysAgo);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
};

export class MockUsageClient implements UsageClient {
  async report(range: UsageRange): Promise<UsageReport> {
    await delay(360);
    const days: UsageDay[] = [];
    for (let daysAgo = range - 1; daysAgo >= 0; daysAgo -= 1) days.push({ date: localDate(daysAgo), tokens: dayTokens(daysAgo) });
    const previousDays: UsageDay[] = [];
    for (let daysAgo = range * 2 - 1; daysAgo >= range; daysAgo -= 1) previousDays.push({ date: localDate(daysAgo), tokens: dayTokens(daysAgo) });
    const bySource = (source: UsageSource) => days.reduce((sum, day) => sum + day.tokens[source], 0);
    const byModel: UsageModel[] = models.map(({ source, model, share, perCall }) => {
      const tokens = Math.round(bySource(source) * share);
      return { source, model, tokens, calls: Math.max(tokens ? 1 : 0, Math.round(tokens / perCall)), referenceUsd: tokens * rate[source] };
    }).filter((model) => model.tokens > 0).sort((a, b) => b.tokens - a.tokens);
    const top: UsageTask[] = tasks.filter((task) => task.daysAgo < range)
      .sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0)).slice(0, 6)
      .map(({ daysAgo, ...task }) => ({ ...task, referenceUsd: task.tokens == null ? null : task.tokens * rate[task.source],
        lastUsedAt: new Date(Date.now() - daysAgo * 86_400_000 - 3 * 3_600_000).toISOString() }));
    return {
      range,
      totals: totals(0, range),
      previous: totals(range, range),
      missingCalls: Math.round(range / 10),
      days,
      previousDays,
      models: byModel,
      tasks: top,
    };
  }
}
