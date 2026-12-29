import { afterEach, describe, expect, it, vi } from "vitest";
import { LogParser } from "../../src/parser/log-parser.js";
import type { LogEntry, LogFormat } from "../../src/types/domain.js";

// `parseRaw` hands the outcomes of one request element out one after another and
// lazily: an entry, or the error of the element it could not read. A test that
// reads a whole line collects the entries here; an element that could not be read
// gives its error back, which is what the rows that expect a failure assert. The
// rows that pin the one channel itself iterate `parseRaw` directly.
function entriesOf(
  parser: LogParser,
  raw: string,
  format: LogFormat | undefined,
  teamId: string,
  sourceId: string,
  receivedAt: Date,
): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const outcome of parser.parseRaw(raw, format, teamId, sourceId, receivedAt)) {
    if (outcome.entry !== undefined) entries.push(outcome.entry);
    else throw outcome.error;
  }
  return entries;
}

describe("LogParser", () => {
  const parser = new LogParser();

  describe("detectFormat", () => {
    it("detects JSON format", () => {
      expect(parser.detectFormat('{"message":"hello"}')).toBe("json");
    });

    it("detects JSON array format", () => {
      expect(parser.detectFormat('[{"message":"hello"}]')).toBe("json");
    });

    it("detects RFC3164 syslog", () => {
      expect(parser.detectFormat("<34>Oct 11 22:14:15 mymachine su: pam_unix")).toBe("syslog_rfc3164");
    });

    it("detects RFC5424 syslog", () => {
      expect(parser.detectFormat("<165>1 2003-10-11T22:14:15.003Z mymachine evntslog - ID47 - msg")).toBe(
        "syslog_rfc5424",
      );
    });

    it("falls back to plain", () => {
      expect(parser.detectFormat("just a plain log line")).toBe("plain");
    });
  });

  describe("parseRaw", () => {
    it("parses plain logs with error level detection", () => {
      const [entry] = entriesOf(parser, "payment error timeout", "plain", "team-1", "source-1", new Date());
      expect(entry.teamId).toBe("team-1");
      expect(entry.sourceId).toBe("source-1");
      expect(entry.level).toBe("error");
      expect(entry.message).toBe("payment error timeout");
    });

    it("parses plain logs with warn level detection", () => {
      const [entry] = entriesOf(parser, "warning: disk space low", "plain", "t1", "s1", new Date());
      expect(entry.level).toBe("warn");
    });

    it("parses plain logs defaulting to info", () => {
      const [entry] = entriesOf(parser, "user logged in successfully", "plain", "t1", "s1", new Date());
      expect(entry.level).toBe("info");
    });

    it("parses JSON log entry", () => {
      const json = JSON.stringify({
        message: "test",
        level: "error",
        service: "api",
        host: "web-1",
      });
      const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
      expect(entry.level).toBe("error");
      expect(entry.service).toBe("api");
      expect(entry.host).toBe("web-1");
      expect(entry.message).toBe("test");
    });

    it("parses JSON array of logs", () => {
      const json = JSON.stringify([
        { message: "first", level: "info" },
        { message: "second", level: "warn" },
      ]);
      const entries = entriesOf(parser, json, "json", "t1", "s1", new Date());
      expect(entries).toHaveLength(2);
      expect(entries[0].message).toBe("first");
      expect(entries[1].level).toBe("warn");
    });

    it("generates unique IDs for each entry", () => {
      const entries = entriesOf(parser,
        JSON.stringify([{ message: "a" }, { message: "b" }]),
        "json",
        "t1",
        "s1",
        new Date(),
      );
      expect(entries[0].id).not.toBe(entries[1].id);
    });
  });
});

describe("LogParser — parseRaw syslog formats", () => {
  const parser = new LogParser();

  it("parses RFC3164 syslog entry", () => {
    const raw = "<34>Oct 11 22:14:15 mymachine su: pam_unix: session opened for user root";
    const [entry] = entriesOf(parser, raw, "syslog_rfc3164", "t1", "s1", new Date());
    expect(entry.host).toBe("mymachine");
    expect(entry.service).toBe("su");
    expect(entry.message).toBe("pam_unix: session opened for user root");
    expect(entry.teamId).toBe("t1");
    expect(entry.sourceId).toBe("s1");
  });

  it("parses RFC5424 syslog entry", () => {
    const raw =
      "<165>1 2003-10-11T22:14:15.003Z mymachine evntslog - ID47 - BOMAn application event log entry";
    const [entry] = entriesOf(parser, raw, "syslog_rfc5424", "t1", "s1", new Date());
    expect(entry.host).toBe("mymachine");
    expect(entry.service).toBe("evntslog");
    expect(entry.teamId).toBe("t1");
  });

  it("falls back to parsePlain for malformed RFC3164", () => {
    const raw = "not a valid rfc3164 message";
    const [entry] = entriesOf(parser, raw, "syslog_rfc3164", "t1", "s1", new Date());
    expect(entry.message).toBe(raw);
    expect(entry.service).toBe("unknown");
  });

  it("falls back to parsePlain for malformed RFC5424", () => {
    const raw = "not a valid rfc5424 message";
    const [entry] = entriesOf(parser, raw, "syslog_rfc5424", "t1", "s1", new Date());
    expect(entry.message).toBe(raw);
    expect(entry.service).toBe("unknown");
  });
});

describe("LogParser: parseRaw with a stated or an unstated format", () => {
  const parser = new LogParser();
  const RECEIVED = new Date("2026-06-15T12:00:00.000Z");

  // With no format stated the detection decides how the line is read, and a
  // line that only looks like JSON (it starts with `{` or `[`) but does not
  // parse is stored as a plain line: its whole text is the message and its
  // level comes from its words. Each row names the reading that wins. Catches:
  // the fallback missing (the call throws and the caller loses the entry), a
  // fallback that stores less than the whole line, the level of such a line not
  // coming from its words, and a detection that never reaches the JSON path.
  it.each([
    {
      name: "reads a JSON object line as JSON",
      raw: '{"message":"a","level":"error"}',
      messages: ["a"],
      levels: ["error"],
    },
    {
      name: "reads a JSON array line as JSON",
      raw: '[{"message":"a"},{"message":"b"}]',
      messages: ["a", "b"],
      levels: ["info", "info"],
    },
    {
      name: "stores a bracketed line that is no JSON as a plain line",
      raw: "[notice] server started",
      messages: ["[notice] server started"],
      levels: ["info"],
    },
    {
      name: "stores a line that opens a JSON object and is no JSON as a plain line",
      raw: "{ not json",
      messages: ["{ not json"],
      levels: ["info"],
    },
    {
      name: "stores a JSON array cut in the middle as a plain line",
      raw: '[{"message":"a"},',
      messages: ['[{"message":"a"},'],
      levels: ["info"],
    },
    {
      name: "takes the level of such a plain line from its words",
      raw: "[err] disk full",
      messages: ["[err] disk full"],
      levels: ["error"],
    },
    {
      name: "stores a long line with white space around it unchanged",
      raw: `  [notice] ${"x".repeat(5000)} end \t`,
      messages: [`  [notice] ${"x".repeat(5000)} end \t`],
      levels: ["info"],
    },
    {
      name: "replaces an unpaired surrogate in such a plain line",
      raw: '{"message":"cut \uD83D',
      messages: ['{"message":"cut \uFFFD'],
      levels: ["info"],
    },
    {
      name: "still detects an RFC 3164 line",
      raw: "<34>Oct 11 22:14:15 mymachine su: pam_unix",
      messages: ["pam_unix"],
      levels: ["info"],
    },
  ])("with no stated format, $name", ({ raw, messages, levels }) => {
    const entries = entriesOf(parser, raw, undefined, "t1", "s1", RECEIVED);
    expect(entries.map((entry) => entry.message)).toEqual(messages);
    expect(entries.map((entry) => entry.level)).toEqual(levels);
  });

  // A stated format wins over the detection, so a line that would be read as JSON
  // stays one plain line under any other stated format (a syslog format it does
  // not match stores it as a plain line). Catches a stated format that is
  // detected again.
  it.each(["plain", "syslog_rfc3164", "syslog_rfc5424"] as LogFormat[])(
    "reads a JSON line as one plain line when %s is stated",
    (format) => {
      const raw = '{"message":"a","level":"warn"}';
      expect(entriesOf(parser, raw, format, "t1", "s1", RECEIVED).map((entry) => entry.message)).toEqual([raw]);
    },
  );

  // Only a failed `JSON.parse` falls back to the plain line, so a stated format
  // stays as strict as it was: text that parses under a stated `json` is read as
  // JSON, and text that does not is the caller's failure for that element.
  // Catches: a fallback given to a stated format too, and a catch that widened
  // around the parse so the failure of the element became a stored plain line.
  it.each([
    { name: "a stated json format that does not parse", raw: "[notice] server started", format: "json" as LogFormat },
    { name: "a stated json format holding a broken object", raw: "{ not json", format: "json" as LogFormat },
  ])("throws for $name", ({ raw, format }) => {
    expect(() => entriesOf(parser, raw, format, "t1", "s1", RECEIVED)).toThrow();
  });

  // An element of a line that parses as JSON but cannot be read as an entry gives
  // one outcome whose error is set, on the same channel as the entries and with no
  // exception the caller could miss: `[null]` parses, and reading the entry out of
  // it is what fails, stated or not. Catches: the per-element catch gone (the row
  // throws instead of reporting an outcome), that catch reporting the element twice
  // or dropping it, and the fallback reading such a line as a plain line.
  it.each([
    { name: "no stated format", raw: "[null]", format: undefined },
    { name: "a stated json format", raw: "[null]", format: "json" as LogFormat },
  ])("gives one error outcome and no entry for $name", ({ raw, format }) => {
    const outcomes = [...parser.parseRaw(raw, format, "t1", "s1", RECEIVED)];

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].entry).toBeUndefined();
    expect(outcomes[0].error).toBeInstanceOf(Error);
  });
});

describe("LogParser — JSON edge cases", () => {
  const parser = new LogParser();

  it("uses message as fallback for non-string JSON content", () => {
    const json = JSON.stringify({ level: "error", data: { nested: true } });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    // message should be stringified JSON when no message field
    expect(typeof entry.message).toBe("string");
  });

  it("handles JSON with timestamp field", () => {
    const ts = "2026-04-02T12:00:00.000Z";
    const json = JSON.stringify({ message: "test", level: "info", timestamp: ts });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    expect(entry.timestamp).toBe(ts);
  });

  it("handles JSON with fields object", () => {
    const json = JSON.stringify({
      message: "test",
      level: "info",
      fields: { requestId: "abc123", duration: 42 },
    });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    expect(entry.fields).toEqual({ requestId: "abc123", duration: 42 });
  });

  it("uses unknown service/host for JSON without those fields", () => {
    const json = JSON.stringify({ message: "test", level: "info" });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    expect(entry.service).toBe("unknown");
    expect(entry.host).toBe("unknown");
  });
});

describe("LogParser — normalizeLevel edge cases", () => {
  const parser = new LogParser();

  it("detects error level from 'fatal error' in plain log (normalizeLevel detects 'err' in text)", () => {
    const [entry] = entriesOf(parser, "fatal error: system crash", "plain", "t1", "s1", new Date());
    // plain mode uses normalizeLevel on raw text; 'error' appears → level=error
    expect(entry.level).toBe("error");
  });

  it("detects info level from debug message without error/warn keywords", () => {
    const [entry] = entriesOf(parser, "processing request id abc123", "plain", "t1", "s1", new Date());
    // no level keywords → defaults to info
    expect(entry.level).toBe("info");
  });

  it("detects fatal level in JSON log", () => {
    const json = JSON.stringify({ message: "crash", level: "fatal" });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    expect(entry.level).toBe("fatal");
  });

  it("detects debug level in JSON log", () => {
    const json = JSON.stringify({ message: "debug info", level: "debug" });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    expect(entry.level).toBe("debug");
  });

  it("normalizes 'err' level variants to error in JSON", () => {
    const json = JSON.stringify({ message: "test", level: "ERR" });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    expect(entry.level).toBe("error");
  });

  it("normalizes 'WARNING' level to warn in JSON", () => {
    const json = JSON.stringify({ message: "test", level: "WARNING" });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    expect(entry.level).toBe("warn");
  });

  it("defaults unknown level to info in JSON", () => {
    const json = JSON.stringify({ message: "test", level: "unknown-level" });
    const [entry] = entriesOf(parser, json, "json", "t1", "s1", new Date());
    expect(entry.level).toBe("info");
  });
});

describe("LogParser: RFC 3164 year and timestamps that are no date", () => {
  const parser = new LogParser();

  afterEach(() => {
    vi.useRealTimers();
  });

  // An RFC 3164 line names no year, so it is read as UTC with the receive
  // time's UTC year, corrected at the turn of the year against the 24-hour
  // bound: the previous year when the current-year reading would come more
  // than 24 hours after the receive time, the next year when the reading with
  // the next year still lies within 24 hours ahead of it. The receive time is
  // passed to parseRaw, so each row is absolute. Each row is the regression it
  // catches: the previous-year rule, its bound one second off, the next-year
  // rule, its bound exactly on and one second beyond, and a previous year
  // without 29 February (that day is then read as the following one, so the
  // line stays a valid date and is never dropped).
  it.each([
    {
      name: "keeps the current year for a line already in the past",
      receivedAt: "2026-06-15T12:00:00.000Z",
      stamp: "Jan 01 00:00:00",
      expected: "2026-01-01T00:00:00.000Z",
    },
    {
      name: "keeps the current year exactly 24 hours ahead",
      receivedAt: "2026-06-15T12:00:00.000Z",
      stamp: "Jun 16 12:00:00",
      expected: "2026-06-16T12:00:00.000Z",
    },
    {
      name: "takes the previous year 24 hours and 1 second ahead",
      receivedAt: "2026-06-15T12:00:00.000Z",
      stamp: "Jun 16 12:00:01",
      expected: "2025-06-16T12:00:01.000Z",
    },
    {
      name: "takes the previous year across the turn of the year",
      receivedAt: "2027-01-02T00:00:00.000Z",
      stamp: "Dec 31 23:00:00",
      expected: "2026-12-31T23:00:00.000Z",
    },
    {
      name: "reads a 1 January line that arrives on 31 December exactly 24 hours ahead as the next year",
      receivedAt: "2026-12-31T00:00:00.000Z",
      stamp: "Jan 01 00:00:00",
      expected: "2027-01-01T00:00:00.000Z",
    },
    {
      name: "keeps the current year when the same day with the next year is 24 hours and 1 second ahead",
      receivedAt: "2026-12-30T23:59:59.000Z",
      stamp: "Jan 01 00:00:00",
      expected: "2026-01-01T00:00:00.000Z",
    },
    {
      name: "keeps the current year when the same day with the next year is more than 24 hours ahead",
      receivedAt: "2026-12-01T00:00:00.000Z",
      stamp: "Jan 01 00:00:00",
      expected: "2026-01-01T00:00:00.000Z",
    },
    {
      name: "reads 29 February ahead of a leap year with the previous year, which lacks that day",
      receivedAt: "2028-01-15T00:00:00.000Z",
      stamp: "Feb 29 12:00:00",
      expected: "2027-03-01T12:00:00.000Z",
    },
    {
      name: "reads 29 February of a non-leap current year as the next day of the previous year",
      receivedAt: "2027-01-15T00:00:00.000Z",
      stamp: "Feb 29 12:00:00",
      expected: "2026-03-01T12:00:00.000Z",
    },
  ])("$name", ({ receivedAt, stamp, expected }) => {
    const [entry] = entriesOf(parser,
      `<34>${stamp} mymachine su: msg`,
      "syslog_rfc3164",
      "t1",
      "s1",
      new Date(receivedAt),
    );
    expect(entry.timestamp).toBe(expected);
    expect(entry.fields).toEqual({});
  });

  // The stamp is read as UTC, never as the wall-clock time of the zone the
  // server runs in. The zone is set inside the test (and restored), so these
  // rows fail on a runner whose own zone is UTC as soon as one of the three
  // readings below loses its ` UTC` suffix: in Pacific/Pago_Pago (UTC-11, no
  // daylight saving) a stamp read without a zone lands 11 hours later than the
  // same text read as UTC, which moves each row's timestamp, or moves it out of
  // the 24-hour bound and so out of the branch the row pins. One row per branch
  // of the year choice, because the current-, previous- and next-year readings
  // are three separate reads.
  it.each([
    {
      zone: "Pacific/Pago_Pago",
      name: "keeps a line of the current year",
      receivedAt: "2026-06-15T12:00:00.000Z",
      stamp: "Jun 10 12:00:00",
      expected: "2026-06-10T12:00:00.000Z",
    },
    {
      zone: "Pacific/Pago_Pago",
      name: "takes the previous year for a line already past",
      receivedAt: "2027-01-02T00:00:00.000Z",
      stamp: "Dec 31 23:00:00",
      expected: "2026-12-31T23:00:00.000Z",
    },
    {
      zone: "Pacific/Pago_Pago",
      name: "takes the next year for a line that has not happened yet",
      receivedAt: "2026-12-31T00:00:00.000Z",
      stamp: "Jan 01 00:00:00",
      expected: "2027-01-01T00:00:00.000Z",
    },
  ])(
    "fills the year from UTC, not from the local zone of the server ($zone), when it $name",
    ({ zone, receivedAt, stamp, expected }) => {
      const savedZone = process.env.TZ;
      process.env.TZ = zone;
      try {
        const [entry] = entriesOf(parser,
          `<34>${stamp} mymachine su: msg`,
          "syslog_rfc3164",
          "t1",
          "s1",
          new Date(receivedAt),
        );
        expect(entry.timestamp).toBe(expected);
      } finally {
        if (savedZone === undefined) delete process.env.TZ;
        else process.env.TZ = savedZone;
      }
    },
  );

  // A timestamp the parser cannot read no longer reaches the ingest time window
  // as its own text: the parser stores the entry at the batch's receive time
  // and keeps the text in `fields.original_timestamp` itself, so every
  // timestamp the parser returns is a valid ISO instant and is never parsed a
  // second time. Catches: a parse throw that drops the entry, or handing an
  // unreadable stamp on as the entry's timestamp. Each row is the shape whose
  // stamp is no date.
  const RECEIVED = new Date("2026-06-15T12:00:00.000Z");
  const RECEIVED_ISO = RECEIVED.toISOString();
  it.each([
    {
      name: "RFC 3164",
      format: "syslog_rfc3164" as LogFormat,
      raw: "<34>Xyz 99 12:00:00 mymachine su: msg",
      expected: "Xyz 99 12:00:00",
    },
    {
      name: "RFC 5424",
      format: "syslog_rfc5424" as LogFormat,
      raw: "<165>1 2003-13-45T99:99:99Z mymachine evntslog - ID47 - msg",
      expected: "2003-13-45T99:99:99Z",
    },
    {
      name: "JSON with a year outside 0000 to 9999",
      format: "json" as LogFormat,
      raw: JSON.stringify({ message: "x", timestamp: "99999-01-01T00:00:00Z" }),
      expected: "99999-01-01T00:00:00Z",
    },
  ])("stores a $name entry whose timestamp is no date at the receive time and keeps its text", ({
    format,
    raw,
    expected,
  }) => {
    const [entry] = entriesOf(parser, raw, format, "t1", "s1", RECEIVED);
    expect(entry.timestamp).toBe(RECEIVED_ISO);
    expect(entry.fields.original_timestamp).toBe(expected);
  });

  // The kept text must be safe to store: ClickHouse refuses a whole batch whose
  // column value holds an unpaired surrogate. The text is cut to 100 characters
  // first, so an astral character (an emoji, a surrogate pair) split by the cut
  // leaves a lone surrogate at the end; the repair after the cut must remove it.
  // A lone surrogate in the middle of the text is repaired the same way. Each
  // row asserts the kept value carries no surrogate half.
  it.each([
    {
      name: "a lone surrogate in the middle",
      timestamp: "2026-ab\uD800cd",
      kept: "2026-ab" + "\uFFFD" + "cd",
    },
    {
      name: "an emoji split by the 100-character cut",
      timestamp: "x".repeat(99) + "\u{1F600}",
      kept: "x".repeat(99) + "\uFFFD",
    },
  ])("keeps an unreadable timestamp ($name) well formed", ({ timestamp, kept }) => {
    const raw = JSON.stringify({ message: "x", timestamp });
    const [entry] = entriesOf(parser, raw, "json", "t1", "s1", RECEIVED);
    const actual = entry.fields.original_timestamp as string;
    expect(entry.timestamp).toBe(RECEIVED_ISO);
    expect(actual).toBe(kept);
    // No lone surrogate anywhere: no code unit left in the surrogate ranges.
    expect(/[\uD800-\uDFFF]/.test(actual)).toBe(false);
  });

  // What an unreadable stamp adds to a `fields` that already holds something: a
  // field named original_timestamp the sender already sent is kept as sent and is
  // never overwritten; a `fields` that is an array keeps its JSON text in
  // original_fields beside the stamp's text, so neither is lost (the same field
  // name `IngestionService.ingest` reads back for the stored entry, tested in
  // `ingestion-service.test.ts`). Both with an unreadable timestamp.
  it.each([
    {
      name: "a field of that name the sender sent",
      fields: { original_timestamp: "sent by the client", env: "prod" },
      expected: { original_timestamp: "sent by the client", env: "prod" },
    },
    {
      name: "a fields array",
      fields: ["first", "second"],
      expected: { original_fields: '["first","second"]', original_timestamp: "no date" },
    },
  ])("keeps $name when the timestamp is no date", ({ fields, expected }) => {
    const raw = JSON.stringify({ message: "x", timestamp: "no date", fields });
    const [entry] = entriesOf(parser, raw, "json", "t1", "s1", RECEIVED);
    expect(entry.timestamp).toBe(RECEIVED_ISO);
    expect(entry.fields).toEqual(expected);
  });
});

