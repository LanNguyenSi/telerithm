import type { LogEntry, LogFormat, LogLevel } from "../types/domain.js";
import { generateLogId } from "../utils/id.js";

const RFC3164_PATTERN = /^<\d+>([A-Z][a-z]{2}\s+\d+\s[\d:]+)\s(\S+)\s([^:]+):\s?(.*)$/;
const RFC5424_PATTERN = /^<\d+>1\s([^\s]+)\s([^\s]+)\s([^\s]+)\s([^\s]+)\s([^\s]+)\s-?\s?(.*)$/;

// How far ahead of the receive time an accepted timestamp may lie. The parser
// needs it because an RFC 3164 line carries no year: read with the current
// year, a line that would come more than this far in the future is from the
// previous year, and a line whose reading with the next year still lies within
// it is from that next year. IngestionService.ingest applies the same bound to
// every accepted entry as the future edge of its time window.
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

// The field that keeps the timestamp a replaced entry carried, and the most of
// its text kept when it is no date. IngestionService.ingest's time-window pass
// reaches the same field through addOriginalTimestamp below, so both places
// agree on the field name and the cut.
const ORIGINAL_TIMESTAMP_FIELD = "original_timestamp";
const ORIGINAL_TIMESTAMP_MAX_CHARS = 100;

// The text free of unpaired surrogates: ClickHouse refuses a whole batch for one
// of them. Node has `toWellFormed`; only its type is newer than the ES2022 target.
function wellFormed(text: string): string {
  return (text as unknown as { toWellFormed(): string }).toWellFormed();
}

// Add the kept text to an entry's `fields`, cut to its length first, because the
// cut can split a surrogate pair. A field of that name the sender
// already sent is kept as sent, and a `fields` that is not a plain object (an
// array, which storage already refuses for its own reason, or null) is returned
// untouched so the entry fails, if it fails, only for the reason it already
// had. The input object is never written to.
export function addOriginalTimestamp(fields: unknown, text: string): unknown {
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return fields;
  const carried = fields as Record<string, unknown>;
  if (ORIGINAL_TIMESTAMP_FIELD in carried) return fields;
  return { ...carried, [ORIGINAL_TIMESTAMP_FIELD]: wellFormed(text.slice(0, ORIGINAL_TIMESTAMP_MAX_CHARS)) };
}

// A timestamp is read as a UTC instant. A value that is no date (not a string,
// or a string Date cannot read) does not throw: the entry is stored at the
// receive time and the text it came as is returned for `fields.original_timestamp`,
// so a timestamp that reaches IngestionService.ingest's window pass is always a
// valid ISO instant and is never parsed a second time.
interface ResolvedTimestamp {
  timestamp: string;
  originalText?: string;
}

function resolveTimestamp(value: unknown, receivedAt: Date): ResolvedTimestamp {
  const receivedIso = receivedAt.toISOString();
  // A missing or non-string timestamp has no text to keep: the entry simply
  // takes the receive time, with no original_timestamp field added.
  if (typeof value !== "string") return { timestamp: receivedIso };
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return { timestamp: receivedIso, originalText: value };
  return { timestamp: parsed.toISOString() };
}

// RFC 3164 names no year, and the line is read as UTC, so the year is first
// taken from the receive time's UTC year. Two readings of a nameless year are
// wrong at the turn of the year and are corrected here, both against
// MAX_FUTURE_SKEW_MS (the same bound the ingest time window uses):
//   - a reading more than that far ahead cannot be this year's, so the previous
//     year is taken (a missing year usually means "last year" near the turn);
//   - otherwise, if the same day with the NEXT year lies within that bound
//     ahead of the receive time (not yet a year away, e.g. a January line that
//     arrives on 31 December), the next year is taken, because the line has not
//     happened yet this year.
// In a year without the day the line names (29 February) Date reads the next
// day, which stays a valid instant. A stamp Date cannot read at all is stored at
// the receive time and keeps its raw text.
function rfc3164Timestamp(stamp: string, receivedAt: Date): ResolvedTimestamp {
  const year = receivedAt.getUTCFullYear();
  const recvMs = receivedAt.getTime();
  const thisYear = new Date(`${year} ${stamp} UTC`);
  const thisYearMs = thisYear.getTime();
  if (Number.isNaN(thisYearMs)) {
    return { timestamp: receivedAt.toISOString(), originalText: stamp };
  }
  if (thisYearMs - recvMs > MAX_FUTURE_SKEW_MS) {
    return { timestamp: new Date(`${year - 1} ${stamp} UTC`).toISOString() };
  }
  const nextYear = new Date(`${year + 1} ${stamp} UTC`);
  if (nextYear.getTime() - recvMs <= MAX_FUTURE_SKEW_MS) {
    return { timestamp: nextYear.toISOString() };
  }
  return { timestamp: thisYear.toISOString() };
}

function normalizeLevel(input?: string): LogLevel {
  const value = (input ?? "info").toLowerCase();
  if (["debug", "info", "warn", "error", "fatal"].includes(value)) {
    return value as LogLevel;
  }
  if (value.includes("err")) {
    return "error";
  }
  if (value.includes("warning")) {
    return "warn";
  }
  return "info";
}

export class LogParser {
  detectFormat(sample: string): LogFormat {
    const trimmed = sample.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return "json";
    }
    if (RFC5424_PATTERN.test(trimmed)) {
      return "syslog_rfc5424";
    }
    if (RFC3164_PATTERN.test(trimmed)) {
      return "syslog_rfc3164";
    }
    return "plain";
  }

  // `format` is the format the sender stated, or undefined when it stated none.
  // A stated format is never replaced by a detected one. For a stated json, text
  // that does not parse throws and the caller rejects that entry; a line that
  // does not match a stated syslog format is stored as a plain line. Without a stated format the format is
  // detected, and a line that only looks like JSON (it starts with `{` or `[`)
  // but does not parse is stored as a plain line: the fallback covers the
  // `JSON.parse` call alone, so a failure while the parsed value is mapped to
  // entries stays a failure and is never read as a plain line. The line was
  // refused alone before, so an unpaired surrogate in it (a forwarder's cut can
  // leave one) is replaced: it must not cost the other lines of the batch.
  parseRaw(
    raw: string,
    format: LogFormat | undefined,
    teamId: string,
    sourceId: string,
    receivedAt: Date,
  ): LogEntry[] {
    if (format !== undefined) {
      return this.parseAs(format, raw, teamId, sourceId, receivedAt);
    }
    const detected = this.detectFormat(raw);
    if (detected !== "json") {
      return this.parseAs(detected, raw, teamId, sourceId, receivedAt);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [this.parsePlain(wellFormed(raw), teamId, sourceId, receivedAt)];
    }
    return this.entriesFromJson(parsed, teamId, sourceId, receivedAt);
  }

  private parseAs(
    format: LogFormat,
    raw: string,
    teamId: string,
    sourceId: string,
    receivedAt: Date,
  ): LogEntry[] {
    if (format === "json") {
      return this.entriesFromJson(JSON.parse(raw), teamId, sourceId, receivedAt);
    }
    if (format === "syslog_rfc3164") {
      return [this.parseRfc3164(raw, teamId, sourceId, receivedAt)];
    }
    if (format === "syslog_rfc5424") {
      return [this.parseRfc5424(raw, teamId, sourceId, receivedAt)];
    }
    return [this.parsePlain(raw, teamId, sourceId, receivedAt)];
  }

  private entriesFromJson(parsed: unknown, teamId: string, sourceId: string, receivedAt: Date): LogEntry[] {
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.map((entry) => {
      const record = entry as Record<string, unknown>;
      const resolved = resolveTimestamp(record.timestamp, receivedAt);
      const fields =
        typeof record.fields === "object" && record.fields !== null
          ? (record.fields as Record<string, string | number | boolean>)
          : {};
      return {
        id: generateLogId(),
        teamId,
        sourceId,
        timestamp: resolved.timestamp,
        level: normalizeLevel(typeof record.level === "string" ? record.level : undefined),
        service: typeof record.service === "string" ? record.service : "unknown",
        host: typeof record.host === "string" ? record.host : "unknown",
        message: typeof record.message === "string" ? record.message : JSON.stringify(record),
        fields:
          resolved.originalText === undefined
            ? fields
            : (addOriginalTimestamp(fields, resolved.originalText) as Record<
                string,
                string | number | boolean
              >),
      };
    });
  }

  private parseRfc3164(raw: string, teamId: string, sourceId: string, receivedAt: Date): LogEntry {
    const match = raw.match(RFC3164_PATTERN);
    if (!match) {
      return this.parsePlain(raw, teamId, sourceId, receivedAt);
    }
    const [, timestamp, host, service, message] = match;
    const resolved = rfc3164Timestamp(timestamp, receivedAt);
    return {
      id: generateLogId(),
      teamId,
      sourceId,
      timestamp: resolved.timestamp,
      level: normalizeLevel(message),
      service,
      host,
      message,
      fields:
        resolved.originalText === undefined
          ? {}
          : (addOriginalTimestamp({}, resolved.originalText) as Record<string, string | number | boolean>),
    };
  }

  private parseRfc5424(raw: string, teamId: string, sourceId: string, receivedAt: Date): LogEntry {
    const match = raw.match(RFC5424_PATTERN);
    if (!match) {
      return this.parsePlain(raw, teamId, sourceId, receivedAt);
    }
    const [, timestamp, host, appName, , , message] = match;
    const resolved = resolveTimestamp(timestamp, receivedAt);
    return {
      id: generateLogId(),
      teamId,
      sourceId,
      timestamp: resolved.timestamp,
      level: normalizeLevel(message),
      service: appName,
      host,
      message,
      fields:
        resolved.originalText === undefined
          ? {}
          : (addOriginalTimestamp({}, resolved.originalText) as Record<string, string | number | boolean>),
    };
  }

  private parsePlain(raw: string, teamId: string, sourceId: string, receivedAt: Date): LogEntry {
    return {
      id: generateLogId(),
      teamId,
      sourceId,
      timestamp: receivedAt.toISOString(),
      level: normalizeLevel(raw),
      service: "unknown",
      host: "unknown",
      message: raw,
      fields: {},
    };
  }
}
