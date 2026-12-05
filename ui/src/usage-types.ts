/** What tasks have consumed over a period, summed from their token ledgers. */

/** The period a report covers, in days ending today. */
export type UsageRange = 7 | 30 | 90;

/** Where a call ran: Codex or Claude signed in, a model reached with an API key, or any other harness. */
export type UsageSource = "codex" | "claude" | "api" | "other";

export interface UsageTotals {
  /** Null where no call in the period reported tokens: unknown, never zero. */
  tokens: number | null;
  /** An offline comparison at list prices, not an invoice; null where reported tokens cannot be priced. */
  referenceUsd: number | null;
  /** Tasks that used tokens in the period, or made calls whose tokens were not reported. */
  tasks: number;
}

export interface UsageDay {
  /** Local calendar day, `YYYY-MM-DD`. */
  date: string;
  tokens: Record<UsageSource, number>;
}

export interface UsageModel {
  source: UsageSource;
  /** Null where the log names no model. */
  model: string | null;
  tokens: number;
  calls: number;
  referenceUsd: number | null;
}

export interface UsageTask {
  /** The conversation the task ran in; null when that conversation is gone. */
  threadId: string | null;
  title: string;
  /** Empty for a space's general project, which has no name in the interface. */
  project: string;
  /** Where most of the task's tokens went, and on which model. */
  source: UsageSource;
  model: string | null;
  tokens: number | null;
  referenceUsd: number | null;
  /** When the task last reported tokens in the period; null where it reported none. */
  lastUsedAt: string | null;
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
