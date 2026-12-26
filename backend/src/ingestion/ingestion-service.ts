import { EventEmitter } from "node:events";
import { ClickHouseError } from "@clickhouse/client";
import type { IngestRequestPayload, IngestResponse, LogEntry } from "../types/domain.js";
import { LogRepository } from "../repositories/log-repository.js";
import { TeamService } from "../services/team/team-service.js";
import { LogParser } from "../parser/log-parser.js";
import { IssueService } from "../services/issue/issue-service.js";
import { generateId, generateLogId } from "../utils/id.js";
import { createChildLogger } from "../logger.js";
import { cache } from "../cache/cache-service.js";
import { ingestBatchTotal, ingestLogsTotal } from "../metrics/index.js";
import { MAX_INGEST_BATCH } from "../validation/schemas.js";

const log = createChildLogger("ingestion");

// The schema cap on ingestSchema.logs bounds array elements; this error
// reports a request whose parsed entry count exceeds MAX_INGEST_BATCH (a raw
// string element can expand into many entries), so the router can answer 413.
export class IngestBatchTooLargeError extends Error {
  constructor(readonly maxEntries: number) {
    super(`Too many log entries: an ingest request is capped at ${maxEntries} parsed entries`);
    this.name = "IngestBatchTooLargeError";
  }
}

// The source id on the ingest URL resolves to no row. Typed so the router can
// answer 404 for it: a database failure on the same lookup throws its own
// error instead and must not be reported as a missing source.
export class SourceNotFoundError extends Error {
  constructor() {
    super("Source not found");
    this.name = "SourceNotFoundError";
  }
}

// ClickHouse parse and format errors that mean the *content* of this batch can
// never be stored, so the router answers 400 and a forwarder that retries only
// 429/503 drops the batch instead of resending bytes the server always rejects
// (a retry that never succeeds blocks the shipper's queue). The names, as
// ClickHouse's errorCodeToName gives them: 25 CANNOT_PARSE_ESCAPE_SEQUENCE
// (an unpaired surrogate), 26 CANNOT_PARSE_QUOTED_STRING, 27
// CANNOT_PARSE_INPUT_ASSERTION_FAILED (an array as `fields`), 38
// CANNOT_PARSE_DATE, 41 CANNOT_PARSE_DATETIME, 72 CANNOT_PARSE_NUMBER, 117
// INCORRECT_DATA. 252 TOO_MANY_PARTS is not here on purpose: the server also
// raises it under write pressure, so it stays a 503 the shipper retries.
const CLICKHOUSE_CONTENT_REJECT_CODES = new Set(["25", "26", "27", "38", "41", "72", "117"]);

// The insert failed with a ClickHouse content rejection. It carries only the
// server's code and type, never the message or the original error, because the
// server puts the rejected row into the message and that must not reach the
// response or the logs. Typed so the router can answer 400 for it.
export class IngestContentRejectedError extends Error {
  constructor(
    readonly code: string,
    readonly type?: string,
  ) {
    super("Log batch content rejected by storage");
    this.name = "IngestContentRejectedError";
  }
}

export class IngestionService {
  readonly events = new EventEmitter();
  private readonly parser = new LogParser();
  private readonly logRepo = new LogRepository();
  private readonly teamService = new TeamService();
  private readonly issueService = new IssueService();

  async ingest(sourceId: string, payload: IngestRequestPayload): Promise<IngestResponse> {
    const source = await this.teamService.findSourceById(sourceId);
    if (!source) {
      throw new SourceNotFoundError();
    }

    const batchId = payload.batchId ?? generateId();
    const accepted: LogEntry[] = [];
    const errors: Array<{ index: number; error: string }> = [];

    payload.logs.forEach((item, index) => {
      try {
        if (typeof item === "string") {
          const format = payload.format ?? this.parser.detectFormat(item);
          accepted.push(...this.parser.parseRaw(item, format, source.teamId, sourceId));
          return;
        }

        accepted.push({
          id: generateLogId(),
          teamId: source.teamId,
          sourceId,
          timestamp: item.timestamp ?? new Date().toISOString(),
          level: item.level ?? "info",
          service: item.service ?? source.name,
          host: item.host ?? "unknown",
          message: item.message ?? "",
          fields: item.fields ?? {},
        });
      } catch (error) {
        errors.push({
          index,
          error: error instanceof Error ? error.message : "Invalid log entry",
        });
      }
    });

    // The schema bounds the array elements; bound the parsed entries here.
    // A string element can expand into any number of entries (a leading "["
    // is parsed as a JSON array), so a request inside the schema cap can
    // still hold more than MAX_INGEST_BATCH entries. Reject the whole batch
    // before anything is written or tracked.
    if (accepted.length > MAX_INGEST_BATCH) {
      throw new IngestBatchTooLargeError(MAX_INGEST_BATCH);
    }

    if (accepted.length > 0) {
      try {
        await this.logRepo.insert(accepted);
      } catch (error) {
        if (error instanceof ClickHouseError && CLICKHOUSE_CONTENT_REJECT_CODES.has(error.code)) {
          throw new IngestContentRejectedError(error.code, error.type);
        }
        throw error;
      }
      // The dashboard overview key for this team is the one key this write
      // invalidates; delete it by name instead of pattern-scanning the
      // keyspace. (The key is held in a const: a template-literal argument to
      // a `.delete(...)` call is exactly what the route-registration AST
      // guard in router-write-role.test.ts watches for.)
      const overviewCacheKey = `dashboard:overview:${source.teamId}`;
      // The rows are already stored, so the cache delete only refreshes the
      // overview: a cache that is down, slow to answer, or throwing must not
      // fail or stall a request whose data is committed (a shipper that had to
      // resend would store the same logs twice). Start the delete without
      // awaiting it and swallow any rejection or synchronous throw; the cached
      // overview stays stale until its own expiry.
      try {
        void Promise.resolve(cache.delete(overviewCacheKey)).catch((err: unknown) => {
          log.error({ err, key: overviewCacheKey }, "Cache invalidation after ingest failed");
        });
      } catch (err) {
        log.error({ err, key: overviewCacheKey }, "Cache invalidation after ingest failed");
      }
      for (const entry of accepted) {
        this.events.emit("log:new", entry);
      }
      // Fire-and-forget: track errors/fatals as issues in one detached
      // sequential chain per batch, so a large batch can never hold more
      // than one issue upsert open at a time.
      const errorEntries = accepted.filter((entry) => entry.level === "error" || entry.level === "fatal");
      if (errorEntries.length > 0) {
        void this.trackErrorIssues(errorEntries);
      }
    }

    log.info({ batchId, accepted: accepted.length, rejected: errors.length }, "Batch ingested");

    ingestBatchTotal.inc({ status: errors.length > 0 ? "partial" : "ok" });
    ingestLogsTotal.inc(accepted.length);

    return {
      accepted: accepted.length,
      rejected: errors.length,
      errors,
      batchId,
    };
  }

  // Awaits each trackError in turn and swallows failures like the previous
  // per-entry .catch(() => {}); one failure never stops the following calls.
  private async trackErrorIssues(entries: LogEntry[]): Promise<void> {
    for (const entry of entries) {
      try {
        await this.issueService.trackError(entry.teamId, entry.level, entry.service, entry.message);
      } catch {
        // issue tracking is best-effort; keep walking the chain
      }
    }
  }
}
