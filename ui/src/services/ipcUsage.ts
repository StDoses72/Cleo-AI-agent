import type { UsageClient, UsageRange, UsageReport } from "../usage-types";

type Request = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** Purpose: The usage report over the desktop protocol. The backend sums it from the task ledgers of
 * conversations written to in the period, and keeps each log's sums until that conversation changes. */
export class IpcUsageClient implements UsageClient {
  constructor(private readonly request: Request) {}

  report(range: UsageRange): Promise<UsageReport> {
    return this.request("load_usage_report", { days: range });
  }
}
