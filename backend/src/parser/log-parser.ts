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

// The field that keeps the JSON text of a `fields` the sender did not send as a
// plain object (a JSON line can carry an array there, and the store's field
// column holds strings). `wellFormedEntry` below writes it, and
// `addOriginalTimestamp` below writes it too when it has to keep an unreadable
// timestamp beside such a `fields`, so that neither is lost.
const ORIGINAL_FIELDS_FIELD = "original_fields";

// The text free of unpaired surrogates: ClickHouse refuses a whole batch for one
// of them. Node has `toWellFormed`; only its type is newer than the ES2022 target.
function wellFormed(text: string): string {
  return (text as unknown as { toWellFormed(): string }).toWellFormed();
}

// The one text reported for an entry whose `fields` holds a value that cannot be
// written as text (`errors[].error` of the ingest answer). One fixed text, so the
// reason is never the reason of a JavaScript failure deep inside a value, and no
// part of the entry is ever quoted back.
const FIELD_VALUE_NOT_TEXT = "A log field value cannot be stored as text";

// The same repair one level deeper: every string inside a value that is not a
// string yet (an object, an array) is repaired, keys included, before the value
// is written out as text. Repairing first is what makes the text carry U+FFFD for
// an unpaired surrogate inside a nested value: written as it is, `JSON.stringify`
// would escape a lone half as a `\udXXX` escape instead. Nothing tracks the path
// being written: a value that refers to itself runs the recursion out of stack,
// which the caller reads as the same one text it reads for any other value it
// cannot write, and one value used as two siblings is written twice, as plain
// `JSON.stringify` writes it.
function repairedValue(value: unknown): unknown {
  if (typeof value === "string") return wellFormed(value);
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => repairedValue(item));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [wellFormed(key), repairedValue(item)]),
  );
}

// The JSON text of a value the field column cannot hold as it is (an object, an
// array) and of a parsed JSON record that carries no `message` string, the whole
// record written as the entry's message. A value that cannot be written at all (a
// function, a symbol, a big integer, a value that refers to itself, nesting too
// deep to walk) throws with the one fixed text, and the caller rejects that entry
// alone: the reason a JavaScript failure gave is never the reason reported, and
// nothing of the entry is quoted back.
function wellFormedJsonText(value: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(repairedValue(value));
  } catch {
    throw new TypeError(FIELD_VALUE_NOT_TEXT);
  }
  if (text === undefined) throw new TypeError(FIELD_VALUE_NOT_TEXT);
  return text;
}

// One field of an accepted entry, as the field column holds it: a string
// repaired, a number or boolean kept as it is (as before), a `null` as empty text
// (the word `null` would read as a facet value of its own), a number the store
// cannot read (Infinity, NaN) as its text, anything else as its JSON text.
function fieldValueText(value: unknown): string | number | boolean {
  if (value === null) return "";
  if (typeof value === "string") return wellFormed(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  return wellFormedJsonText(value);
}

// The `fields` of an accepted entry as the field column holds it: a plain object
// keeps its keys (each one repaired) and its values through `fieldValueText`; the
// array a JSON line can carry in `fields` is kept whole as its JSON text in
// `ORIGINAL_FIELDS_FIELD` instead of being dropped, so the entry is stored rather
// than refused. A `fields` that is no object at all stays the empty object the
// parser already reads for it. Two keys that the repair makes equal keep the last
// value, the order `JSON.parse` read them in being the order they are written in.
// A plain object is rebuilt with `Object.fromEntries`, which defines every key as
// an own property: that is what keeps a key named `__proto__` of a JSON line a
// field of the row, because such a key out of `JSON.parse` is an own property and
// writing the keys through an assignment would run the inherited `__proto__`
// setter and move that value onto the object's prototype instead. A structured
// entry over HTTP brings no such key: the ingest schema reads its `fields` first,
// and that read drops a `__proto__` key. The input object is never written to.
function fieldsAsText(fields: unknown): Record<string, string | number | boolean> {
  if (Array.isArray(fields)) return { [ORIGINAL_FIELDS_FIELD]: wellFormedJsonText(fields) };
  if (typeof fields !== "object" || fields === null) return {};
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [wellFormed(key), fieldValueText(value)]),
  );
}

// The single place an accepted entry is made storable: every string it carries
// (message, service, host, and every field key and value, nested ones included)
// is free of unpaired surrogates, and every field value the field column cannot
// hold is its JSON text. The timestamp is not repaired: the parser hands on only
// valid ISO instants and the ingest time window replaces anything else with the
// batch's receive time, so the text that reaches storage is already an instant.
// `IngestionService.ingest` calls it at the
// two places that accept an entry (a parsed raw line, a structured entry), before
// the time-window pass, so the store, the `log:new` events a live tail reads and
// the issue tracking all read the same text, and one malformed string of one
// entry costs no other entry of the batch. A value that cannot be written as
// text throws: the caller rejects that entry alone, with its index. The entry
// object handed in is never written to.
export function wellFormedEntry(entry: LogEntry): LogEntry {
  return {
    ...entry,
    service: wellFormed(entry.service),
    host: wellFormed(entry.host),
    message: wellFormed(entry.message),
    fields: fieldsAsText(entry.fields),
  };
}

// Add the kept text to an entry's `fields`, cut to its length first, because the
// cut can split a surrogate pair. A field of that name the sender
// already sent is kept as sent. A `fields` that is an array (which the JSON path
// can hand on) keeps its JSON text in `ORIGINAL_FIELDS_FIELD` beside the kept
// text, so an unreadable timestamp costs that `fields` nothing and the kept text
// nothing either; `wellFormedEntry` writes the same field for such a `fields` that
// needs no kept text. A `fields` that is no object at all is returned untouched.
// The input object is never written to.
export function addOriginalTimestamp(fields: unknown, text: string): unknown {
  const kept = wellFormed(text.slice(0, ORIGINAL_TIMESTAMP_MAX_CHARS));
  if (Array.isArray(fields)) {
    return { [ORIGINAL_FIELDS_FIELD]: wellFormedJsonText(fields), [ORIGINAL_TIMESTAMP_FIELD]: kept };
  }
  if (typeof fields !== "object" || fields === null) return fields;
  const carried = fields as Record<string, unknown>;
  if (ORIGINAL_TIMESTAMP_FIELD in carried) return fields;
  return { ...carried, [ORIGINAL_TIMESTAMP_FIELD]: kept };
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

// One outcome of a request element: the entry the parser read out of it, or the
// error of the element it could not read. Exactly one of the two is set, and
// `LogParser.parseRaw` is the only channel outcomes travel over: an element can
// therefore be neither dropped nor reported twice.
export interface ReadOutcome {
  entry?: LogEntry;
  error?: unknown;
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
  // that does not parse throws, and that throw is the one outcome of the request
  // element. A line that does not match a stated syslog format is stored as a
  // plain line. Without a stated format the format is detected, and a line that
  // only looks like JSON (it starts with `{` or `[`) but does not parse is stored
  // as a plain line: the fallback covers the `JSON.parse` call alone, so an
  // element the mapping cannot read is never read as a plain line. Every text the
  // line yields (a JSON line's message, service, host and fields, a syslog line's
  // host, app name and message) is repaired by `wellFormedEntry`, which
  // `IngestionService.ingest` calls on every entry it accepts, whichever format
  // the line came in; the plain fallback repairs its text itself, because what the
  // parser hands out is already text.
  //
  // The outcomes come out here one after another and lazily: the elements of a
  // JSON array are mapped only as far as the caller reads, so a caller that stops
  // at its own limit never maps the rest of the line.
  *parseRaw(
    raw: string,
    format: LogFormat | undefined,
    teamId: string,
    sourceId: string,
    receivedAt: Date,
  ): Generator<ReadOutcome> {
    const reading = format ?? this.detectFormat(raw);
    if (reading !== "json") {
      yield { entry: this.parseText(reading, raw, teamId, sourceId, receivedAt) };
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if (format === "json") throw error;
      yield { entry: this.parsePlain(wellFormed(raw), teamId, sourceId, receivedAt) };
      return;
    }
    for (const element of Array.isArray(parsed) ? parsed : [parsed]) {
      yield this.readOne(element, teamId, sourceId, receivedAt);
    }
  }

  // The element's failure is carried as the error of its outcome, so an element
  // is never reported anywhere else and never silently dropped.
  private readOne(element: unknown, teamId: string, sourceId: string, receivedAt: Date): ReadOutcome {
    try {
      return { entry: this.entryFromJson(element, teamId, sourceId, receivedAt) };
    } catch (error) {
      return { error };
    }
  }

  private parseText(
    format: LogFormat,
    raw: string,
    teamId: string,
    sourceId: string,
    receivedAt: Date,
  ): LogEntry {
    if (format === "syslog_rfc3164") {
      return this.parseRfc3164(raw, teamId, sourceId, receivedAt);
    }
    if (format === "syslog_rfc5424") {
      return this.parseRfc5424(raw, teamId, sourceId, receivedAt);
    }
    return this.parsePlain(raw, teamId, sourceId, receivedAt);
  }

  private entryFromJson(entry: unknown, teamId: string, sourceId: string, receivedAt: Date): LogEntry {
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
      // A record that names no `message` string becomes its own JSON text,
      // repaired on the way out by the same helper a field value takes, so this
      // text carries U+FFFD for an unpaired surrogate instead of the escape
      // `JSON.stringify` picks for a surrogate half.
      message: typeof record.message === "string" ? record.message : wellFormedJsonText(record),
      fields:
        resolved.originalText === undefined
          ? fields
          : (addOriginalTimestamp(fields, resolved.originalText) as Record<
              string,
              string | number | boolean
            >),
    };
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
