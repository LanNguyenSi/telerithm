import { createChildLogger } from "../../logger.js";
import { IssueService } from "./issue-service.js";

const log = createChildLogger("issue-expiry");

// The first expiry run waits this long after the process started, so a restart
// during a crash loop does not delete on every attempt, and the hourly pass
// runs on this interval after that. Neither can be switched off.
export const ISSUE_EXPIRY_FIRST_RUN_MS = 60_000;
export const ISSUE_EXPIRY_INTERVAL_MS = 60 * 60_000;

// Deletes the issues nobody has seen for ISSUE_STALE_AFTER_MS on a timer
// (IssueService.deleteStale, which keeps the assigned and IGNORED exceptions
// in the delete's own where). It runs one minute after start and then every
// hour. deleteStale logs its own count, never rejects and reports a failing
// run as zero deletions, so a bad run costs only itself: the next tick still
// runs. Built and started by server.ts, stopped on shutdown.
export class IssueExpiryWorker {
  private firstRun: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private readonly issueService = new IssueService();

  constructor(
    private readonly firstRunMs = ISSUE_EXPIRY_FIRST_RUN_MS,
    private readonly intervalMs = ISSUE_EXPIRY_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.firstRun || this.interval) return;
    log.info({ firstRunMs: this.firstRunMs, intervalMs: this.intervalMs }, "Issue expiry worker started");
    this.firstRun = setTimeout(() => {
      this.firstRun = null;
      void this.issueService.deleteStale();
    }, this.firstRunMs);
    this.interval = setInterval(() => {
      void this.issueService.deleteStale();
    }, this.intervalMs);
  }

  // Clears the pending first run and the interval, so a stop before the first
  // run deletes nothing and a stop between two hourly runs deletes no more.
  stop(): void {
    if (this.firstRun) {
      clearTimeout(this.firstRun);
      this.firstRun = null;
    }
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    log.info("Issue expiry worker stopped");
  }
}
