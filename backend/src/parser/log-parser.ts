import type { LogEntry, LogFormat, LogLevel } from "../types/domain.js";
import { generateLogId } from "../utils/id.js";

const RFC3164_PATTERN = /^<\d+>([A-Z][a-z]{2}\s+\d+\s[\d:]+)\s(\S+)\s([^:]+):\s?(.*)$/;
const RFC5424_PATTERN = /^<\d+>1\s([^\s]+)\s([^\s]+)\s([^\s]+)\s([^\s]+)\s([^\s]+)\s-?\s?(.*)$/;

// How far ahead of the receive time an accepted timestamp may lie. The parser
// needs it because an RFC 3164 line carries no year: read with the current
// year, a line that would come more than this far in the future is from the
// previous year. IngestionService.ingest applies the same bound to every
// accepted entry as the future edge of its time window.
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

// A timestamp that does not parse stays the text it came as instead of
// throwing: IngestionService.ingest recognises a value it cannot read, stores
// the entry at the batch's receive time and keeps that text for it.
function isoOrText(value: unknown): string {
  if (typeof value !== "string") return new Date().toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

// RFC 3164 names no year, and the line is read as UTC, so the year is the UTC
// year of the receive time. A reading more than MAX_FUTURE_SKEW_MS ahead of
// that time cannot be this year's, so the line is read with the previous year
// instead. That year may not have the day the line names (29 February); Date
// reads such a day as the next one, which stays a valid instant. A reading
// that is still no valid date stays the line's own text, which
// IngestionService.ingest stores at the receive time.
function rfc3164Timestamp(stamp: string, now: Date): string {
  const year = now.getUTCFullYear();
  const thisYear = new Date(`${year} ${stamp} UTC`);
  if (!Number.isNaN(thisYear.getTime()) && thisYear.getTime() - now.getTime() > MAX_FUTURE_SKEW_MS) {
    const previousYear = new Date(`${year - 1} ${stamp} UTC`);
    if (!Number.isNaN(previousYear.getTime())) {
      return previousYear.toISOString();
    }
  }
  return Number.isNaN(thisYear.getTime()) ? stamp : thisYear.toISOString();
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

  parseRaw(raw: string, format: LogFormat, teamId: string, sourceId: string): LogEntry[] {
    if (format === "json") {
      return this.parseJson(raw, teamId, sourceId);
    }
    if (format === "syslog_rfc3164") {
      return [this.parseRfc3164(raw, teamId, sourceId)];
    }
    if (format === "syslog_rfc5424") {
      return [this.parseRfc5424(raw, teamId, sourceId)];
    }
    return [this.parsePlain(raw, teamId, sourceId)];
  }

  private parseJson(raw: string, teamId: string, sourceId: string): LogEntry[] {
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.map((entry) => {
      const record = entry as Record<string, unknown>;
      return {
        id: generateLogId(),
        teamId,
        sourceId,
        timestamp: isoOrText(record.timestamp),
        level: normalizeLevel(typeof record.level === "string" ? record.level : undefined),
        service: typeof record.service === "string" ? record.service : "unknown",
        host: typeof record.host === "string" ? record.host : "unknown",
        message: typeof record.message === "string" ? record.message : JSON.stringify(record),
        fields:
          typeof record.fields === "object" && record.fields !== null
            ? (record.fields as Record<string, string | number | boolean>)
            : {},
      };
    });
  }

  private parseRfc3164(raw: string, teamId: string, sourceId: string): LogEntry {
    const match = raw.match(RFC3164_PATTERN);
    if (!match) {
      return this.parsePlain(raw, teamId, sourceId);
    }
    const [, timestamp, host, service, message] = match;
    return {
      id: generateLogId(),
      teamId,
      sourceId,
      timestamp: rfc3164Timestamp(timestamp, new Date()),
      level: normalizeLevel(message),
      service,
      host,
      message,
      fields: {},
    };
  }

  private parseRfc5424(raw: string, teamId: string, sourceId: string): LogEntry {
    const match = raw.match(RFC5424_PATTERN);
    if (!match) {
      return this.parsePlain(raw, teamId, sourceId);
    }
    const [, timestamp, host, appName, , , message] = match;
    return {
      id: generateLogId(),
      teamId,
      sourceId,
      timestamp: isoOrText(timestamp),
      level: normalizeLevel(message),
      service: appName,
      host,
      message,
      fields: {},
    };
  }

  private parsePlain(raw: string, teamId: string, sourceId: string): LogEntry {
    return {
      id: generateLogId(),
      teamId,
      sourceId,
      timestamp: new Date().toISOString(),
      level: normalizeLevel(raw),
      service: "unknown",
      host: "unknown",
      message: raw,
      fields: {},
    };
  }
}
