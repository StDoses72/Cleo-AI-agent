/** What tasks have consumed over a period, summed from their token ledgers. */

/** The period a report covers, in days ending today. */
export type UsageRange = 7 | 30 | 90;

/** Where a call ran: a signed-in coding harness, or a model reached with an API key. */
export type UsageSource = "codex" | "claude" | "api";

export interface UsageTotals {
  /** Null where no call in the period reported tokens: unknown, never zero. */
  tokens: number | null;
  /** An offline comparison at list prices, not an invoice; null where a price is unknown. */
  referenceUsd: number | null;
  tasks: number;
}

export interface UsageDay {
  /** Local calendar day, `YYYY-MM-DD`. */
  date: string;
  tokens: Record<UsageSource, number>;
}

export interface UsageModel {
  source: UsageSource;
  model: string;
  tokens: number;
  calls: number;
  referenceUsd: number | null;
}

export interface UsageTask {
  /** The conversation the task ran in; null once it has been deleted. */
  threadId: string | null;
  title: string;
  project: string;
  source: UsageSource;
  model: string;
  tokens: number | null;
  referenceUsd: number | null;
  finishedAt: string;
}

export interface UsageReport {
  range: UsageRange;
  totals: UsageTotals;
  /** The same sums over the period before this one, for the change beside each figure. */
  previous: UsageTotals;
  /** Calls in the period whose tokens were not reported and are missing from every sum. */
  missingCalls: number;
  /** One entry per day of the period, oldest first, days without usage included. */
  days: UsageDay[];
  /** The period before this one, day for day and oldest first; shorter where history ends. */
  previousDays: UsageDay[];
  models: UsageModel[];
  /** The tasks that used the most, largest first. */
  tasks: UsageTask[];
}

/** Absent on a backend that keeps no usage report, and the entry is not offered. */
export interface UsageClient {
  report(range: UsageRange): Promise<UsageReport>;
}
