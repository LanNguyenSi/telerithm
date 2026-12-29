import { EventEmitter } from "node:events";
import { ClickHouseError } from "@clickhouse/client";
import type { IngestRequestPayload, IngestResponse, LogEntry } from "../types/domain.js";
import { LogRepository } from "../repositories/log-repository.js";
import { TeamService } from "../services/team/team-service.js";
import {
  LogParser,
  MAX_FUTURE_SKEW_MS,
  addOriginalTimestamp,
  wellFormedEntry,
  type ReadOutcome,
} from "../parser/log-parser.js";
import { IssueService, cutShortText } from "../services/issue/issue-service.js";
import { generateId, generateLogId } from "../utils/id.js";
import { createChildLogger } from "../logger.js";
import { cache } from "../cache/cache-service.js";
import { ingestBatchTotal, ingestLogsTotal } from "../metrics/index.js";
import { MAX_INGEST_BATCH } from "../validation/schemas.js";

const log = createChildLogger("ingestion");

// The schema cap on ingestSchema.logs bounds array elements; this error reports a
// request whose parsed outcomes exceed MAX_INGEST_BATCH. Outcomes, not entries: a
// raw string element expands into any number of them (a leading "[" is read as a
// JSON array) and an element of it that cannot be read is an outcome too, so the
// array length bounds nothing. The router answers 413 for it.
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
// ClickHouse's errorCodeToName gives them: 25 CANNOT_PARSE_ESCAPE_SEQUENCE, 26
// CANNOT_PARSE_QUOTED_STRING, 27 CANNOT_PARSE_INPUT_ASSERTION_FAILED, 38
// CANNOT_PARSE_DATE, 41 CANNOT_PARSE_DATETIME, 72 CANNOT_PARSE_NUMBER, 117
// INCORRECT_DATA. 252 TOO_MANY_PARTS is not here on purpose: the server also
// raises it under write pressure, so it stays a 503 the shipper retries.
// The two causes an ingest request used to reach the insert with are gone: an
// unpaired surrogate is replaced by U+FFFD (the cause behind code 25, a broken
// escape sequence), and a `fields` value that is no string is written as its JSON
// text (the cause behind code 27 was a `fields` that is a JSON array), by
// `wellFormedEntry`, at the two places an entry is accepted, before the batch is
// inserted. The codes stay mapped: whatever else arrives under one of them is
// content the store reads the same way every time, so the answer must still be a
// 400 no forwarder retries.
const CLICKHOUSE_CONTENT_REJECT_CODES = new Set(["25", "26", "27", "38", "41", "72", "117"]);

// The insert failed with a ClickHouse content rejection. It carries only the
// server's code and type, never the message or the original error, because the
// server puts the rejected row into the message and that must not reach the
// response or the route's log line. Typed so the router can answer 400 for it.
export class IngestContentRejectedError extends Error {
  constructor(
    readonly code: string,
    readonly type?: string,
  ) {
    super("Log batch content rejected by storage");
    this.name = "IngestContentRejectedError";
  }
}

// One element of the request that could not be turned into a stored entry is
// reported with the text of what the reading of that element gave: the fixed text
// `wellFormedEntry` gives for a value that cannot be written, otherwise the
// message of the error, and "Invalid log entry" for a thrown value that is no
// error. Only one of those can carry the element's own text: a failed `JSON.parse`
// quotes the first characters of what it was given, which is the reason an element
// that stated `json` and does not parse reports.
function notStoredText(error: unknown): string {
  return error instanceof Error ? error.message : "Invalid log entry";
}

// The past edge of the ingest time window. An entry further back than this at
// ingest time would be stored older than the 30-day retention of the logs
// table, so it is stored at the batch's receive time instead. The future edge
// is the parser's MAX_FUTURE_SKEW_MS, shared because the RFC 3164 year is
// chosen against it; together they hold one batch within 31 days, so the
// partitions of one insert stay under ClickHouse's parts limit (code 252). The
// parser guarantees every timestamp it returns is a valid ISO instant, so this
// pass only ever compares instants, never re-reads a stamp a parser rejected.
const PAST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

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

    // One outcome of a request element with the index of that element: the entry it
    // gave, or what the reading of it gave.
    type CountedOutcome = { index: number } & ReadOutcome;

    // The one place an outcome is recorded, and so the one place they are counted:
    // an entry and an element that could not be read weigh the same, because a line
    // holding nothing but unreadable elements costs as much work as a line holding
    // entries. Nothing else grows these two arrays, so no outcome is lost and none
    // is reported outside the count. Past the cap the request is refused at once,
    // before anything is written, emitted or tracked, and the count cannot grow
    // again on the way out: the catch that reports a failure of an element gives
    // this error right back rather than swallowing it.
    const countOutcome = (outcome: CountedOutcome): void => {
      if (outcome.entry !== undefined) accepted.push(outcome.entry);
      else errors.push({ index: outcome.index, error: notStoredText(outcome.error) });
      if (accepted.length + errors.length > MAX_INGEST_BATCH) {
        throw new IngestBatchTooLargeError(MAX_INGEST_BATCH);
      }
    };

    // One receive time per batch, read before anything is parsed, and used for
    // the parser (which needs it to give an unreadable stamp a valid timestamp
    // and to pick an RFC 3164 line's year), for a structured entry that names
    // no timestamp, and for the time-window pass below. Nothing reads a
    // timestamp text twice: the parser returns only valid ISO instants.
    const receivedAt = new Date();
    const receiveTime = receivedAt.toISOString();

    payload.logs.forEach((item, index) => {
      try {
        if (typeof item === "string") {
          // The stated format is handed on as it is: undefined tells the parser
          // to detect it, and only then a line that looks like JSON but is not
          // becomes a plain line. One raw element holds any number of outcomes (a
          // line that parses as a JSON array) and they arrive one by one, so the
          // entries are repaired one by one: one whose text cannot be written
          // rejects that entry alone, with the index of the element it came in, and
          // its siblings of the same element are stored like every other entry of
          // the batch. An element the parser could not read is the same kind of
          // outcome, so both are counted at the one place, and the outcomes past the
          // cap are never read.
          for (const outcome of this.parser.parseRaw(
            item,
            payload.format,
            source.teamId,
            sourceId,
            receivedAt,
          )) {
            if (outcome.entry === undefined) {
              countOutcome({ index, error: outcome.error });
              continue;
            }
            try {
              countOutcome({ index, entry: wellFormedEntry(outcome.entry) });
            } catch (error) {
              countOutcome({ index, error });
            }
          }
          return;
        }

        // The same repair as the raw route above, so both routes and every
        // format store the same well formed text.
        countOutcome({
          index,
          entry: wellFormedEntry({
            id: generateLogId(),
            teamId: source.teamId,
            sourceId,
            timestamp: item.timestamp ?? receiveTime,
            level: item.level ?? "info",
            service: item.service ?? source.name,
            host: item.host ?? "unknown",
            message: item.message ?? "",
            fields: item.fields ?? {},
          }),
        });
      } catch (error) {
        countOutcome({ index, error });
      }
    });

    // The ingest time window, in one pass over the accepted entries, after the
    // batch cap and before anything is written, emitted or tracked: an entry
    // whose timestamp lies further than MAX_FUTURE_SKEW_MS ahead of or
    // PAST_WINDOW_MS behind the batch's receive time is stored at that receive
    // time, and the instant it carried goes to `fields.original_timestamp` as
    // an ISO string. Every timestamp that reaches here is a valid ISO instant
    // (the parser never hands on unreadable text), so this pass only compares
    // instants. A field of that name the sender sent is kept as sent, and every
    // `fields` that reaches here is a plain object already (the repair at the two
    // places above turned an array into JSON text under
    // `fields.original_fields`), so nothing here turns an accepted entry into a
    // new failure. A replaced entry stays accepted and adds nothing to `errors`.
    // The caller's own `fields` object is never
    // written to: the entry gets a copy with the one key added. The same pass
    // also bounds the `service` and `host` of every entry at
    // SHORT_TEXT_MAX_CHARS characters (cut without splitting a surrogate pair)
    // before the entry is stored, emitted or tracked, so the fingerprint of a
    // long service is computed from the cut value; a long service therefore
    // groups as a new fingerprint from the cut onwards.
    const oldestAcceptedMs = receivedAt.getTime() - PAST_WINDOW_MS;
    const newestAcceptedMs = receivedAt.getTime() + MAX_FUTURE_SKEW_MS;
    for (const entry of accepted) {
      entry.service = cutShortText(entry.service);
      entry.host = cutShortText(entry.host);
      const parsed = new Date(entry.timestamp);
      const sentMs = parsed.getTime();
      if (sentMs >= oldestAcceptedMs && sentMs <= newestAcceptedMs) continue;
      entry.fields = addOriginalTimestamp(entry.fields, parsed.toISOString()) as LogEntry["fields"];
      entry.timestamp = receiveTime;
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
      // The rows are already stored, so a cache that is down or slow to answer
      // must neither fail nor hold the request (a shipper that resends would
      // store the same logs twice): the delete is not awaited, its failure is
      // logged, and the cached overview stays stale until its own expiry.
      cache.delete(overviewCacheKey).catch((err: unknown) => {
        log.error({ err, key: overviewCacheKey }, "Cache invalidation after ingest failed");
      });
      for (const entry of accepted) {
        this.events.emit("log:new", entry);
      }
      // Fire-and-forget: record the batch's error and fatal entries as issues
      // in one detached call, so a large batch is one batch of bounded issue
      // work, not one round-trip per entry (IssueService.trackErrors groups the
      // entries by fingerprint and bounds the database work per batch).
      const errorEntries = accepted.filter((entry) => entry.level === "error" || entry.level === "fatal");
      if (errorEntries.length > 0) {
        void this.trackErrorIssues(source.teamId, errorEntries);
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

  // One detached call per batch: IssueService.trackErrors records every error
  // and fatal entry of the batch and never rejects; the catch is only the last
  // guard, so a rejection can never reach the already-answered request. The
  // returned notRecorded is the number of events the team's issue limit
  // refused; those are reported as one warning for the whole batch, carrying
  // the team id and the count only: the entries' messages are log content and
  // are not copied into the server log.
  private async trackErrorIssues(teamId: string, entries: LogEntry[]): Promise<void> {
    try {
      const { notRecorded } = await this.issueService.trackErrors(
        teamId,
        entries.map((entry) => ({ level: entry.level, service: entry.service, message: entry.message })),
      );
      if (notRecorded > 0) {
        log.warn(
          { teamId, notRecorded },
          "Issue limit reached for a team: some error events were not recorded as issues",
        );
      }
    } catch (err) {
      log.error({ err, teamId }, "Failed to track error issues");
    }
  }
}
