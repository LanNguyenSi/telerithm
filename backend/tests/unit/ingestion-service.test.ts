import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClickHouseError } from "@clickhouse/client";
import type { IngestRequestPayload, LogEntry } from "../../src/types/domain.js";

// ---------------------------------------------------------------------------
// Mocks — must appear before any import that resolves the mocked modules
// ---------------------------------------------------------------------------

const {
  mockFindSourceById,
  mockLogRepoInsert,
  mockCacheDelete,
  mockTrackError,
  mockIngestBatchInc,
  mockIngestLogsInc,
  mockLogError,
  mockLogWarn,
} = vi.hoisted(() => ({
  mockFindSourceById: vi.fn(),
  mockLogRepoInsert: vi.fn(),
  mockCacheDelete: vi.fn(),
  mockTrackError: vi.fn(),
  mockIngestBatchInc: vi.fn(),
  mockIngestLogsInc: vi.fn(),
  mockLogError: vi.fn(),
  mockLogWarn: vi.fn(),
}));

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  // One shared error spy: the service builds its child logger at import time,
  // so the cache-failure test below can see the error it logs.
  createChildLogger: () => ({
    info: vi.fn(),
    warn: mockLogWarn,
    error: mockLogError,
    debug: vi.fn(),
  }),
}));

vi.mock("../../src/repositories/log-repository.js", () => ({
  LogRepository: vi.fn().mockImplementation(function () {
    return { insert: mockLogRepoInsert };
  }),
}));

vi.mock("../../src/services/team/team-service.js", () => ({
  TeamService: vi.fn().mockImplementation(function () {
    return { findSourceById: mockFindSourceById };
  }),
}));

// The service itself is mocked (the tests below drive it through its one
// call), but the real module is kept for everything else it exports: the
// ingest path cuts entry fields with its real cutShortText, so the length
// tests below run the production helper, not a stand-in. Loading the real
// module pulls its imports, hence the config and prisma mocks next.
vi.mock("../../src/config/index.js", () => ({ config: { issuesMaxPerTeam: 10000 } }));
vi.mock("../../src/repositories/prisma.js", () => ({ prisma: {} }));

vi.mock(
  "../../src/services/issue/issue-service.js",
  async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/services/issue/issue-service.js")>()),
    IssueService: vi.fn().mockImplementation(function () {
      return { trackError: mockTrackError };
    }),
  }),
);

vi.mock("../../src/cache/cache-service.js", () => ({
  cache: { delete: mockCacheDelete },
}));

vi.mock("../../src/metrics/index.js", () => ({
  ingestBatchTotal: { inc: mockIngestBatchInc },
  ingestLogsTotal: { inc: mockIngestLogsInc },
}));

import {
  IngestionService,
  IngestBatchTooLargeError,
  IngestContentRejectedError,
  SourceNotFoundError,
} from "../../src/ingestion/ingestion-service.js";
import { MAX_INGEST_BATCH } from "../../src/validation/schemas.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SOURCE_ID = "src-1";
const TEAM_ID = "team-1";

function makeSource(overrides: Record<string, unknown> = {}) {
  return {
    id: SOURCE_ID,
    teamId: TEAM_ID,
    name: "web-app",
    type: "HTTP",
    config: {},
    retentionDays: 7,
    apiKey: "lf_abc",
    createdAt: new Date("2024-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

// Let the detached error-tracking chain run to completion (macrotask flush).
function flushChain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("IngestionService.ingest", () => {
  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTrackError.mockResolvedValue("recorded");
    service = new IngestionService();
  });

  it("accepts a structured log object, writes it, invalidates cache, and emits log:new", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    const emitted: unknown[] = [];
    service.events.on("log:new", (entry) => emitted.push(entry));

    const result = await service.ingest(SOURCE_ID, {
      logs: [{ level: "warn", message: "disk usage high" }],
    });

    expect(mockFindSourceById).toHaveBeenCalledWith(SOURCE_ID);
    expect(mockLogRepoInsert).toHaveBeenCalledWith([
      expect.objectContaining({
        teamId: TEAM_ID,
        sourceId: SOURCE_ID,
        level: "warn",
        service: "web-app",
        host: "unknown",
        message: "disk usage high",
        fields: {},
      }),
    ]);
    expect(mockCacheDelete).toHaveBeenCalledWith(`dashboard:overview:${TEAM_ID}`);
    expect(emitted).toHaveLength(1);
    // level "warn" must NOT be tracked as an issue
    expect(mockTrackError).not.toHaveBeenCalled();

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(0);
    expect(result.errors).toEqual([]);
    expect(typeof result.batchId).toBe("string");
    expect(mockIngestBatchInc).toHaveBeenCalledWith({ status: "ok" });
    expect(mockIngestLogsInc).toHaveBeenCalledWith(1);
  });

  it("tracks an issue (fire-and-forget) when an accepted entry has level error or fatal", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    await service.ingest(SOURCE_ID, {
      logs: [
        { level: "error", message: "boom" },
        { level: "fatal", message: "oom" },
      ],
    });
    await flushChain();

    expect(mockTrackError).toHaveBeenCalledTimes(2);
    expect(mockTrackError).toHaveBeenCalledWith(TEAM_ID, "error", "web-app", "boom");
    expect(mockTrackError).toHaveBeenCalledWith(TEAM_ID, "fatal", "web-app", "oom");
  });

  it("runs at most one trackError at a time for a batch of several error entries", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    mockTrackError.mockImplementation(async (_teamId: string, _level: string, _svc: string, msg: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(msg);
      // resolve on a later macrotask so parallel fan-out would overlap
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    });

    await service.ingest(SOURCE_ID, {
      logs: [
        { level: "error", message: "e1" },
        { level: "error", message: "e2" },
        { level: "fatal", message: "e3" },
        { level: "warn", message: "ignored" },
        { level: "error", message: "e4" },
      ],
    });

    // ingest must not wait for the detached chain
    expect(order.length).toBeLessThanOrEqual(1);

    await vi.waitFor(() => expect(mockTrackError).toHaveBeenCalledTimes(4));
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(["e1", "e2", "e3", "e4"]);
  });

  it("returns before the error-tracking chain finishes", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    let releaseChain!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    mockTrackError.mockImplementation(async () => {
      await gate;
    });

    const result = await service.ingest(SOURCE_ID, {
      logs: [
        { level: "error", message: "e1" },
        { level: "error", message: "e2" },
      ],
    });

    // The call resolved while the tracking chain is still blocked.
    expect(result).toMatchObject({ accepted: 2 });
    expect(mockTrackError).toHaveBeenCalledTimes(1);

    releaseChain();
    await vi.waitFor(() => expect(mockTrackError).toHaveBeenCalledTimes(2));
  });

  it("keeps calling trackError after one rejects", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    mockTrackError.mockImplementation(async (_teamId: string, _level: string, _svc: string, msg: string) => {
      if (msg === "bad") throw new Error("issue write failed");
    });

    await service.ingest(SOURCE_ID, {
      logs: [
        { level: "error", message: "ok1" },
        { level: "error", message: "bad" },
        { level: "error", message: "ok2" },
      ],
    });

    await vi.waitFor(() => expect(mockTrackError).toHaveBeenCalledTimes(3));
    expect(mockTrackError).toHaveBeenCalledWith(TEAM_ID, "error", "web-app", "ok2");
  });

  it("does not let a rejected trackError promise reject the ingest call", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockTrackError.mockRejectedValue(new Error("issue write failed"));

    await expect(
      service.ingest(SOURCE_ID, { logs: [{ level: "error", message: "boom" }] }),
    ).resolves.toMatchObject({ accepted: 1 });
  });

  it("preserves an explicit batchId when provided", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    const result = await service.ingest(SOURCE_ID, {
      logs: [{ message: "hi" }],
      batchId: "batch-xyz",
    });

    expect(result.batchId).toBe("batch-xyz");
  });

  it("throws and never writes when the source does not exist", async () => {
    mockFindSourceById.mockResolvedValue(null);

    await expect(service.ingest("missing-source", { logs: [{ message: "hi" }] })).rejects.toThrow(
      SourceNotFoundError,
    );
    await expect(service.ingest("missing-source", { logs: [{ message: "hi" }] })).rejects.toThrow(
      "Source not found",
    );

    expect(mockLogRepoInsert).not.toHaveBeenCalled();
    expect(mockCacheDelete).not.toHaveBeenCalled();
    expect(mockIngestBatchInc).not.toHaveBeenCalled();
  });

  it("still answers the batch when the cache delete after the insert fails: rows written, events emitted, errors tracked, failure logged", async () => {
    // The rows are in ClickHouse by then; failing the request would make the
    // shipper resend logs that are already stored, so only the cached
    // overview suffers and the failure is only logged.
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockRejectedValue(new Error("redis ECONNREFUSED"));

    const emitted: unknown[] = [];
    service.events.on("log:new", (entry) => emitted.push(entry));

    const result = await service.ingest(SOURCE_ID, {
      logs: [{ level: "error", message: "boom" }],
    });

    expect(result).toMatchObject({ accepted: 1, rejected: 0 });
    expect(mockLogRepoInsert).toHaveBeenCalledOnce();
    expect(emitted).toHaveLength(1);
    await flushChain();
    expect(mockTrackError).toHaveBeenCalledOnce();
    expect(mockIngestBatchInc).toHaveBeenCalledWith({ status: "ok" });
    expect(mockIngestLogsInc).toHaveBeenCalledWith(1);
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ key: `dashboard:overview:${TEAM_ID}` }),
      expect.any(String),
    );
  });

  it("collects a per-item error and continues when a raw string log entry fails to parse, without dropping valid entries", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    const result = await service.ingest(SOURCE_ID, {
      logs: ["{ not valid json", { message: "still ok" }],
    });

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.errors).toEqual([{ index: 0, error: expect.any(String) }]);
    // the valid entry must still be written
    expect(mockLogRepoInsert).toHaveBeenCalledWith([
      expect.objectContaining({ message: "still ok" }),
    ]);
    expect(mockIngestBatchInc).toHaveBeenCalledWith({ status: "partial" });
    expect(mockIngestLogsInc).toHaveBeenCalledWith(1);
  });

  it("does not write, invalidate cache, or emit when every entry is rejected", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());

    const result = await service.ingest(SOURCE_ID, {
      logs: ["{ still not valid json"],
    });

    expect(result.accepted).toBe(0);
    expect(result.rejected).toBe(1);
    expect(mockLogRepoInsert).not.toHaveBeenCalled();
    expect(mockCacheDelete).not.toHaveBeenCalled();
    expect(mockIngestBatchInc).toHaveBeenCalledWith({ status: "partial" });
    expect(mockIngestLogsInc).toHaveBeenCalledWith(0);
  });

  it("rejects a request whose single string element parses into more than MAX_INGEST_BATCH entries, writing and tracking nothing", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    // level error on every entry: without the parsed-count check the
    // request would also fan out MAX_INGEST_BATCH + 1 trackError calls.
    const expanded = Array.from({ length: MAX_INGEST_BATCH + 1 }, (_, i) => ({
      level: "error",
      message: `boom ${i}`,
    }));

    await expect(service.ingest(SOURCE_ID, { logs: [JSON.stringify(expanded)] })).rejects.toThrow(
      IngestBatchTooLargeError,
    );
    await expect(service.ingest(SOURCE_ID, { logs: [JSON.stringify(expanded)] })).rejects.toThrow(
      String(MAX_INGEST_BATCH),
    );

    await flushChain();
    expect(mockLogRepoInsert).not.toHaveBeenCalled();
    expect(mockCacheDelete).not.toHaveBeenCalled();
    expect(mockTrackError).not.toHaveBeenCalled();
    expect(mockIngestBatchInc).not.toHaveBeenCalled();
    expect(mockIngestLogsInc).not.toHaveBeenCalled();
  });

  it("accepts a request that parses into exactly MAX_INGEST_BATCH entries", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    const expanded = Array.from({ length: MAX_INGEST_BATCH }, (_, i) => ({ message: `line ${i}` }));

    const result = await service.ingest(SOURCE_ID, { logs: [JSON.stringify(expanded)] });

    expect(result.accepted).toBe(MAX_INGEST_BATCH);
    expect(mockLogRepoInsert).toHaveBeenCalledOnce();
    expect(mockLogRepoInsert.mock.calls[0][0]).toHaveLength(MAX_INGEST_BATCH);
    expect(mockIngestLogsInc).toHaveBeenCalledWith(MAX_INGEST_BATCH);
  });

  it("propagates the error when the source lookup itself fails, instead of reporting a missing source", async () => {
    // A database failure on the lookup is not a missing source: the router
    // must see the failure (a 503), not SourceNotFoundError (a 404).
    const dbError = new Error("postgres connection lost");
    mockFindSourceById.mockRejectedValue(dbError);

    await expect(service.ingest(SOURCE_ID, { logs: [{ message: "hi" }] })).rejects.toBe(dbError);
    expect(mockLogRepoInsert).not.toHaveBeenCalled();
  });

  // Codes ClickHouse returns when the batch content itself cannot be parsed or
  // read; the service turns each into IngestContentRejectedError so the route
  // answers 400. The server message quotes the rejected row, so the typed
  // error must carry only code and type.
  it.each(["25", "26", "27", "38", "41", "72", "117"])(
    "turns ClickHouse content-rejection code %s into IngestContentRejectedError carrying code and type but not the message",
    async (code) => {
      mockFindSourceById.mockResolvedValue(makeSource());
      const serverMessage = `Can't parse column near 'REJECTED_ROW_SENTINEL_${code}'`;
      mockLogRepoInsert.mockRejectedValue(
        new ClickHouseError({ message: serverMessage, code, type: "CONTENT_TYPE" }),
      );

      const thrown = (await service
        .ingest(SOURCE_ID, { logs: [{ message: "x" }] })
        .catch((e) => e)) as IngestContentRejectedError;

      expect(thrown).toBeInstanceOf(IngestContentRejectedError);
      expect(thrown.code).toBe(code);
      expect(thrown.type).toBe("CONTENT_TYPE");
      expect(thrown.message).not.toContain("REJECTED_ROW_SENTINEL");
      expect(mockCacheDelete).not.toHaveBeenCalled();
      expect(mockTrackError).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["code 252 (too many parts, also raised under write pressure)", "252"],
    ["an empty code", ""],
  ])(
    "propagates a ClickHouse error that is not a content rejection (%s) as its own error, so the route keeps it a 503",
    async (_label, code) => {
      mockFindSourceById.mockResolvedValue(makeSource());
      const original = new ClickHouseError({ message: "server busy", code, type: "NOT_CONTENT" });
      mockLogRepoInsert.mockRejectedValue(original);

      await expect(service.ingest(SOURCE_ID, { logs: [{ message: "x" }] })).rejects.toBe(original);
    },
  );

  it("propagates a plain (non-ClickHouse) insert failure as its own error", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    const driverError = new Error("clickhouse ECONNREFUSED");
    mockLogRepoInsert.mockRejectedValue(driverError);

    await expect(service.ingest(SOURCE_ID, { logs: [{ message: "x" }] })).rejects.toBe(driverError);
  });

  it("returns without waiting for the cache delete: a delete that never settles does not hold ingest", async () => {
    // The rows are stored; the detached invalidation must not keep the request
    // open when Redis accepts the call and never answers.
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockReturnValue(new Promise<never>(() => {}));

    const emitted: unknown[] = [];
    service.events.on("log:new", (entry) => emitted.push(entry));

    const result = await service.ingest(SOURCE_ID, { logs: [{ message: "x" }] });

    expect(result).toMatchObject({ accepted: 1 });
    expect(emitted).toHaveLength(1);
  });
});

// The ingest time window: an entry whose timestamp lies more than 24 hours in
// the future or more than 30 days in the past is stored at the batch's receive
// time and keeps the value it carried in `fields.original_timestamp`. The
// receive time is fixed here, so every bound and every kept value is absolute.
describe("IngestionService.ingest time window", () => {
  const NOW = new Date("2026-06-15T12:00:00.000Z");
  const NOW_ISO = NOW.toISOString();
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const FUTURE_EDGE = new Date(NOW.getTime() + DAY);
  const PAST_EDGE = new Date(NOW.getTime() - 30 * DAY);

  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTrackError.mockResolvedValue("recorded");
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockFindSourceById.mockResolvedValue(makeSource());
    // Only Date is faked: flushChain and the detached chain keep real timers.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    service = new IngestionService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function stored(call = 0): LogEntry[] {
    return mockLogRepoInsert.mock.calls[call][0] as LogEntry[];
  }

  // Each row is one accepted shape arriving from outside the window: it must be
  // stored at the receive time, carry its own original value, and stay accepted
  // with nothing in `errors`. A row catches the window rule not applying to its
  // shape (a shape whose timestamp never reaches the pass, or a parse that
  // throws and drops the entry).
  const replaced: Array<{ name: string; logs: IngestRequestPayload["logs"]; original: string }> = [
    {
      name: "structured entry 24 hours and 1 millisecond ahead",
      logs: [{ message: "ahead", timestamp: new Date(FUTURE_EDGE.getTime() + 1).toISOString() }],
      original: new Date(FUTURE_EDGE.getTime() + 1).toISOString(),
    },
    {
      name: "structured entry 30 days and 1 millisecond back",
      logs: [{ message: "back", timestamp: new Date(PAST_EDGE.getTime() - 1).toISOString() }],
      original: new Date(PAST_EDGE.getTime() - 1).toISOString(),
    },
    {
      name: "JSON string entry a year ahead",
      logs: [JSON.stringify({ message: "ahead", timestamp: "2126-06-15T12:00:00.000Z" })],
      original: "2126-06-15T12:00:00.000Z",
    },
    {
      name: "RFC 5424 line from 2003",
      logs: ["<165>1 2003-10-11T22:14:15.003Z mymachine evntslog - ID47 - old line"],
      original: "2003-10-11T22:14:15.003Z",
    },
    {
      name: "RFC 3164 line read with the previous year, which is then too far back",
      logs: ["<34>Aug 01 00:00:00 mymachine su: last summer"],
      original: "2025-08-01T00:00:00.000Z",
    },
    {
      name: "RFC 5424 line whose timestamp is no date",
      logs: ["<165>1 2003-13-45T99:99:99Z mymachine evntslog - ID47 - broken"],
      original: "2003-13-45T99:99:99Z",
    },
    {
      name: "JSON string entry whose timestamp is no date",
      logs: [JSON.stringify({ message: "bad", timestamp: "not a timestamp" })],
      original: "not a timestamp",
    },
    {
      name: "JSON string entry with a year outside 0000 to 9999",
      logs: [JSON.stringify({ message: "far", timestamp: "+010000-01-01T00:00:00Z" })],
      original: "+010000-01-01T00:00:00.000Z",
    },
    {
      name: "JSON string entry whose unparseable timestamp is longer than 100 characters",
      logs: [JSON.stringify({ message: "long", timestamp: "t".repeat(140) })],
      original: "t".repeat(100),
    },
    {
      name: "RFC 3164 line whose stamp is no date at all",
      logs: ["<34>Xyz 99 12:00:00 mymachine su: unreadable"],
      original: "Xyz 99 12:00:00",
    },
    {
      name: "RFC 3164 line whose stamp parses only when its year is dropped",
      logs: ["<34>Dec 2026 12:00:00 mymachine su: unreadable"],
      original: "Dec 2026 12:00:00",
    },
    {
      name: "JSON string entry whose unparseable timestamp holds a lone surrogate",
      logs: [JSON.stringify({ message: "lone", timestamp: "A\uD800B" })],
      original: "A" + "\uFFFD" + "B",
    },
    {
      name: "JSON string entry whose unparseable timestamp has an emoji across the 100-character cut",
      logs: [JSON.stringify({ message: "cut", timestamp: "x".repeat(99) + "\u{1F600}" })],
      original: "x".repeat(99) + "\uFFFD",
    },
  ];

  it.each(replaced)("stores a $name at the receive time", async ({ logs, original }) => {
    const result = await service.ingest(SOURCE_ID, { logs });

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(0);
    expect(result.errors).toEqual([]);
    const [entry] = stored();
    expect(entry.timestamp).toBe(NOW_ISO);
    expect(entry.fields.original_timestamp).toBe(original);
  });

  // Inside the window nothing changes: the timestamp is stored as it came and
  // no field is added. The two boundary rows catch a bound off by one
  // millisecond, which would rewrite entries that belong at their own time.
  const kept: Array<{
    name: string;
    logs: IngestRequestPayload["logs"];
    timestamp: string;
    fields: Record<string, string | number | boolean>;
  }> = [
    {
      name: "structured entry exactly 24 hours ahead",
      logs: [{ message: "edge", timestamp: FUTURE_EDGE.toISOString() }],
      timestamp: FUTURE_EDGE.toISOString(),
      fields: {},
    },
    {
      name: "structured entry exactly 30 days back",
      logs: [{ message: "edge", timestamp: PAST_EDGE.toISOString() }],
      timestamp: PAST_EDGE.toISOString(),
      fields: {},
    },
    {
      name: "structured entry with no timestamp",
      logs: [{ message: "no timestamp" }],
      timestamp: NOW_ISO,
      fields: {},
    },
    {
      name: "JSON string entry a day back",
      logs: [
        JSON.stringify({
          message: "ok",
          timestamp: new Date(NOW.getTime() - DAY).toISOString(),
          fields: { env: "prod" },
        }),
      ],
      timestamp: new Date(NOW.getTime() - DAY).toISOString(),
      fields: { env: "prod" },
    },
    {
      name: "RFC 5424 line of this minute",
      logs: [`<165>1 ${NOW_ISO} mymachine evntslog - ID47 - now`],
      timestamp: NOW_ISO,
      fields: {},
    },
    {
      name: "RFC 3164 line of this hour",
      logs: ["<34>Jun 15 11:00:00 mymachine su: today"],
      timestamp: "2026-06-15T11:00:00.000Z",
      fields: {},
    },
  ];

  it.each(kept)("stores a $name as it came", async ({ logs, timestamp, fields }) => {
    const result = await service.ingest(SOURCE_ID, { logs });

    expect(result.accepted).toBe(1);
    expect(result.errors).toEqual([]);
    const [entry] = stored();
    expect(entry.timestamp).toBe(timestamp);
    expect(entry.fields).toEqual(fields);
  });

  // A sender that already uses the field name keeps what it sent: the entry is
  // still stored at the receive time, but the field is neither overwritten nor
  // turned into the entry's own timestamp. Catches: writing the field without
  // looking at whether the sender put a value there.
  it.each([
    { name: "a string", fields: { original_timestamp: "sent by the client" } },
    { name: "a number", fields: { original_timestamp: 42 } },
  ])("keeps the sender's own original_timestamp field ($name) as sent", async ({ fields }) => {
    const farFuture = new Date(NOW.getTime() + 10 * DAY).toISOString();

    await service.ingest(SOURCE_ID, { logs: [{ message: "x", timestamp: farFuture, fields }] });

    const [entry] = stored();
    expect(entry.timestamp).toBe(NOW_ISO);
    expect(entry.fields).toEqual(fields);
  });

  // The `fields` of a JSON string entry can be an array, which storage already
  // refuses for its own reason. The pass must neither throw nor reshape it
  // (a reshaped array would fail storage for a new reason). Catches: adding the
  // field without checking the shape, which turns the entry into a different
  // failure or breaks the ingest call.
  it("leaves a fields array of a JSON string entry as it is and still replaces the timestamp", async () => {
    const json = JSON.stringify({
      message: "array fields",
      timestamp: "2126-06-15T12:00:00.000Z",
      fields: ["first", "second"],
    });

    const result = await service.ingest(SOURCE_ID, { logs: [json] });

    expect(result).toMatchObject({ accepted: 1, rejected: 0, errors: [] });
    const [entry] = stored();
    expect(entry.timestamp).toBe(NOW_ISO);
    expect(entry.fields).toEqual(["first", "second"]);
  });

  it("gives every replaced entry of one batch the same receive time, and each batch its own", async () => {
    await service.ingest(SOURCE_ID, {
      logs: [
        { message: "ahead", timestamp: new Date(NOW.getTime() + 3 * DAY).toISOString() },
        JSON.stringify({ message: "back", timestamp: "1999-01-01T00:00:00.000Z" }),
        "<165>1 2003-10-11T22:14:15.003Z mymachine evntslog - ID47 - old line",
      ],
    });

    const entries = stored();
    expect(entries).toHaveLength(3);
    expect(new Set(entries.map((entry) => entry.timestamp))).toEqual(new Set([NOW_ISO]));
    expect(entries.map((entry) => entry.fields.original_timestamp)).toEqual([
      new Date(NOW.getTime() + 3 * DAY).toISOString(),
      "1999-01-01T00:00:00.000Z",
      "2003-10-11T22:14:15.003Z",
    ]);

    // The receive time belongs to the batch: once the clock has moved on, the
    // next batch is stored at its own. Catches a receive time read once and
    // then kept for every later batch.
    const later = new Date(NOW.getTime() + HOUR);
    vi.setSystemTime(later);

    await service.ingest(SOURCE_ID, {
      logs: [{ message: "ahead again", timestamp: "2126-06-15T12:00:00.000Z" }],
    });

    expect(stored(1)).toHaveLength(1);
    expect(stored(1)[0].timestamp).toBe(later.toISOString());
    expect(stored(1)[0].fields.original_timestamp).toBe("2126-06-15T12:00:00.000Z");
  });

  // The pass sits before the write, the events and the issue tracking: what
  // leaves the ingest must already be inside the window. The values are read
  // while storage and the event run, because a later pass over the same entry
  // objects would otherwise still show the replaced timestamp here.
  it("applies the window before the insert and the events", async () => {
    const atInsert: string[] = [];
    mockLogRepoInsert.mockImplementation(async (entries: LogEntry[]) => {
      atInsert.push(...entries.map((entry) => entry.timestamp));
    });
    const emitted: string[] = [];
    service.events.on("log:new", (entry) => emitted.push(entry.timestamp));

    await service.ingest(SOURCE_ID, {
      logs: [
        { message: "ahead", timestamp: "2126-06-15T12:00:00.000Z" },
        "<165>1 2003-10-11T22:14:15.003Z mymachine evntslog - ID47 - old line",
      ],
    });

    expect(atInsert).toEqual([NOW_ISO, NOW_ISO]);
    expect(emitted).toEqual([NOW_ISO, NOW_ISO]);
  });

  // The entry objects of a structured payload belong to the caller: the pass
  // may not write through them. Catches: adding the field to the caller's own
  // `fields` object or replacing the caller's timestamp in place.
  it("does not change the request payload of a structured entry", async () => {
    const farFuture = new Date(NOW.getTime() + 5 * DAY).toISOString();
    const fields = { env: "prod" };
    const logs: IngestRequestPayload["logs"] = [{ message: "x", timestamp: farFuture, fields }];

    await service.ingest(SOURCE_ID, { logs });

    expect(fields).toEqual({ env: "prod" });
    expect(logs[0]).toEqual({ message: "x", timestamp: farFuture, fields });
    const [entry] = stored();
    expect(entry.timestamp).toBe(NOW_ISO);
    expect(entry.fields).toEqual({ env: "prod", original_timestamp: farFuture });
  });

  // 101 entries on 101 different days must all be stored: no batch may span
  // more days than the window, because ClickHouse answers more than 100 days
  // of one insert with too many parts (code 252, a permanent 503 before).
  it("stores a batch whose entries sit on 101 different days", async () => {
    const items = Array.from({ length: 101 }, (_, i) => ({
      message: `day ${i}`,
      timestamp: new Date(NOW.getTime() - (i + 1) * DAY).toISOString(),
    }));

    const result = await service.ingest(SOURCE_ID, { logs: [JSON.stringify(items)] });

    expect(result.accepted).toBe(101);
    expect(result.errors).toEqual([]);
    const entries = stored();
    expect(entries).toHaveLength(101);
    for (const entry of entries) {
      const storedMs = new Date(entry.timestamp).getTime();
      expect(storedMs).toBeGreaterThanOrEqual(PAST_EDGE.getTime());
      expect(storedMs).toBeLessThanOrEqual(FUTURE_EDGE.getTime());
    }
    // the first 30 days keep their own day, everything further back arrives
    expect(entries[0].timestamp).toBe(items[0].timestamp);
    expect(entries[29].timestamp).toBe(items[29].timestamp);
    expect(entries[30].timestamp).toBe(NOW_ISO);
    expect(entries[100].timestamp).toBe(NOW_ISO);
  });
});

// The per-entry pass of ingest cuts an entry's service and host to 200
// characters (SHORT_TEXT_MAX_CHARS in issue-service.ts) without splitting a
// surrogate pair, before the entry is stored, emitted or tracked.
describe("IngestionService.ingest field length bound", () => {
  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockTrackError.mockResolvedValue("recorded");
    service = new IngestionService();
  });

  function stored(): LogEntry[] {
    return mockLogRepoInsert.mock.calls[0][0] as LogEntry[];
  }

  const rows: Array<{
    name: string;
    logs: IngestRequestPayload["logs"];
    service: string;
    host: string;
  }> = [
    {
      name: "structured entry with a 250-character service and host",
      logs: [{ level: "warn", service: "s".repeat(250), host: "h".repeat(250), message: "x" }],
      service: "s".repeat(200),
      host: "h".repeat(200),
    },
    {
      name: "structured entry with a 200-character service and host",
      logs: [{ level: "warn", service: "s".repeat(200), host: "h".repeat(200), message: "x" }],
      service: "s".repeat(200),
      host: "h".repeat(200),
    },
    {
      name: "structured entry whose service and host each hold an emoji straddling the 200th character",
      logs: [
        {
          level: "warn",
          service: "s".repeat(199) + "\u{1F600}" + "z",
          host: "h".repeat(199) + "\u{1F600}" + "z",
          message: "x",
        },
      ],
      service: "s".repeat(199),
      host: "h".repeat(199),
    },
    {
      name: "RFC 5424 line with a 250-character host name and app name",
      logs: [
        `<165>1 ${new Date().toISOString()} ${"h".repeat(250)} ${"a".repeat(250)} ID47 - long ids`,
      ],
      service: "a".repeat(200),
      host: "h".repeat(200),
    },
  ];

  it.each(rows)("stores and emits the $name with cut service and host", async ({ logs, service: wantService, host }) => {
    const emitted: LogEntry[] = [];
    service.events.on("log:new", (entry) => emitted.push(entry));

    const result = await service.ingest(SOURCE_ID, { logs });

    expect(result.accepted).toBe(1);
    expect(stored()[0].service).toBe(wantService);
    expect(stored()[0].host).toBe(host);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].service).toBe(wantService);
    expect(emitted[0].host).toBe(host);
  });

  it("tracks the error with the cut service", async () => {
    await service.ingest(SOURCE_ID, {
      logs: [{ level: "error", service: "s".repeat(250), message: "boom" }],
    });
    await flushChain();

    expect(mockTrackError).toHaveBeenCalledWith(TEAM_ID, "error", "s".repeat(200), "boom");
  });
});

// One warning per batch for the error events whose issue was not recorded
// because the team owns ISSUES_MAX_PER_TEAM issues (the refusal itself comes
// from IssueService.trackError; the chain here only counts it). The warning
// carries the count and no entry message.
describe("IngestionService.ingest unrecorded-issue warning", () => {
  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockTrackError.mockResolvedValue("recorded");
    service = new IngestionService();
  });

  const rows: Array<{
    name: string;
    outcomes: Record<string, string>;
    notRecorded: number;
  }> = [
    { name: "does not warn when every error is recorded", outcomes: {}, notRecorded: 0 },
    {
      name: "warns once with the count when both errors of the batch are refused",
      outcomes: { "*": "capped" },
      notRecorded: 2,
    },
    {
      name: "counts only the refused events of a mixed batch",
      outcomes: { "e2 secret payload": "capped" },
      notRecorded: 1,
    },
    {
      name: "does not warn for failed tracking, which is already logged per call",
      outcomes: { "*": "failed" },
      notRecorded: 0,
    },
  ];

  it.each(rows)("$name", async ({ outcomes, notRecorded }) => {
    mockTrackError.mockImplementation(async (_teamId: string, _level: string, _svc: string, msg: string) =>
      outcomes["*"] ?? outcomes[msg] ?? "recorded",
    );

    await service.ingest(SOURCE_ID, {
      logs: [
        { level: "error", message: "e1 secret payload" },
        { level: "error", message: "e2 secret payload" },
        { level: "warn", message: "not an error" },
      ],
    });
    await flushChain();

    expect(mockTrackError).toHaveBeenCalledTimes(2);
    if (notRecorded > 0) {
      expect(mockLogWarn).toHaveBeenCalledTimes(1);
      const [fields, text] = mockLogWarn.mock.calls[0] as [Record<string, unknown>, string];
      expect(fields).toEqual({ notRecorded });
      expect(text).toEqual(expect.not.stringContaining("secret payload"));
      expect(text).toEqual(expect.not.stringContaining("not an error"));
    } else {
      expect(mockLogWarn).not.toHaveBeenCalled();
    }
  });
});
