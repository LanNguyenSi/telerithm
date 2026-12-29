import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClickHouseError } from "@clickhouse/client";
import type { IngestRequestPayload, LogEntry, LogLevel } from "../../src/types/domain.js";

// ---------------------------------------------------------------------------
// Mocks — must appear before any import that resolves the mocked modules
// ---------------------------------------------------------------------------

const {
  mockFindSourceById,
  mockLogRepoInsert,
  mockCacheDelete,
  mockTrackErrors,
  mockIngestBatchInc,
  mockIngestLogsInc,
  mockLogError,
  mockLogWarn,
} = vi.hoisted(() => ({
  mockFindSourceById: vi.fn(),
  mockLogRepoInsert: vi.fn(),
  mockCacheDelete: vi.fn(),
  mockTrackErrors: vi.fn(),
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

vi.mock("../../src/services/issue/issue-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/issue/issue-service.js")>()),
  IssueService: vi.fn().mockImplementation(function () {
    return { trackErrors: mockTrackErrors };
  }),
}));

vi.mock("../../src/cache/cache-service.js", () => ({
  cache: { delete: mockCacheDelete },
}));

vi.mock("../../src/metrics/index.js", () => ({
  ingestBatchTotal: { inc: mockIngestBatchInc },
  ingestLogsTotal: { inc: mockIngestLogsInc },
}));

// One test below needs to know how many entries the parser really built: both the
// parser and the service call `generateLogId` once per entry, so the real module is
// kept behind a spy that only counts. Nothing about the reading changes.
const { mockGenerateLogId } = vi.hoisted(() => ({ mockGenerateLogId: vi.fn() }));

vi.mock("../../src/utils/id.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/id.js")>();
  return {
    ...actual,
    generateLogId: () => {
      mockGenerateLogId();
      return actual.generateLogId();
    },
  };
});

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
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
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
    expect(mockTrackErrors).not.toHaveBeenCalled();

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(0);
    expect(result.errors).toEqual([]);
    expect(typeof result.batchId).toBe("string");
    expect(mockIngestBatchInc).toHaveBeenCalledWith({ status: "ok" });
    expect(mockIngestLogsInc).toHaveBeenCalledWith(1);
  });

  it("records the error and fatal entries of a batch in one detached call", async () => {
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

    expect(mockTrackErrors).toHaveBeenCalledTimes(1);
    expect(mockTrackErrors).toHaveBeenCalledWith(TEAM_ID, [
      { level: "error", service: "web-app", message: "boom" },
      { level: "fatal", service: "web-app", message: "oom" },
    ]);
  });

  // One call per batch, not one per entry: the batch's error entries arrive as
  // one array (warn entries excluded), so the whole batch is one round of
  // bounded issue work. A per-entry call would fire once per error entry.
  it("makes one call per batch carrying every error entry, not one per entry", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    await service.ingest(SOURCE_ID, {
      logs: [
        { level: "error", message: "e1" },
        { level: "error", message: "e2" },
        { level: "fatal", message: "e3" },
        { level: "warn", message: "ignored" },
        { level: "error", message: "e4" },
      ],
    });
    await flushChain();

    expect(mockTrackErrors).toHaveBeenCalledTimes(1);
    expect(mockTrackErrors).toHaveBeenCalledWith(TEAM_ID, [
      { level: "error", service: "web-app", message: "e1" },
      { level: "error", service: "web-app", message: "e2" },
      { level: "fatal", service: "web-app", message: "e3" },
      { level: "error", service: "web-app", message: "e4" },
    ]);
  });

  it("returns before the detached issue call finishes", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    let releaseChain!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseChain = resolve;
    });
    mockTrackErrors.mockImplementation(async () => {
      await gate;
      return { notRecorded: 0 };
    });

    const result = await service.ingest(SOURCE_ID, {
      logs: [
        { level: "error", message: "e1" },
        { level: "error", message: "e2" },
      ],
    });

    // The call resolved while the detached issue call is still blocked.
    expect(result).toMatchObject({ accepted: 2 });
    expect(mockTrackErrors).toHaveBeenCalledTimes(1);

    releaseChain();
    // Still one call: the batch is a single call, not a chain that fans out.
    await flushChain();
    expect(mockTrackErrors).toHaveBeenCalledTimes(1);
  });

  it("does not let a rejected issue call reject the ingest call, and logs it", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockTrackErrors.mockRejectedValue(new Error("issue write failed"));

    await expect(
      service.ingest(SOURCE_ID, { logs: [{ level: "error", message: "boom" }] }),
    ).resolves.toMatchObject({ accepted: 1 });
    await flushChain();
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: TEAM_ID }),
      "Failed to track error issues",
    );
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
    expect(mockTrackErrors).toHaveBeenCalledOnce();
    expect(mockIngestBatchInc).toHaveBeenCalledWith({ status: "ok" });
    expect(mockIngestLogsInc).toHaveBeenCalledWith(1);
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ key: `dashboard:overview:${TEAM_ID}` }),
      expect.any(String),
    );
  });

  it("collects a per-item error and continues when a raw string log entry stated json and does not parse, without dropping valid entries", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);

    const result = await service.ingest(SOURCE_ID, {
      logs: ["{ not valid json", { message: "still ok" }],
      format: "json",
    });

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.errors).toEqual([{ index: 0, error: expect.any(String) }]);
    // the valid entry must still be written
    expect(mockLogRepoInsert).toHaveBeenCalledWith([expect.objectContaining({ message: "still ok" })]);
    expect(mockIngestBatchInc).toHaveBeenCalledWith({ status: "partial" });
    expect(mockIngestLogsInc).toHaveBeenCalledWith(1);
  });

  it("does not write, invalidate cache, or emit when every entry is rejected because it stated json and does not parse", async () => {
    mockFindSourceById.mockResolvedValue(makeSource());

    const result = await service.ingest(SOURCE_ID, {
      logs: ["{ still not valid json"],
      format: "json",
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
    // request would also fan the errors out into an issue-tracking call.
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
    expect(mockTrackErrors).not.toHaveBeenCalled();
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

  // A raw element holds any number of outcomes and the request's outcomes are
  // counted at one place, so an element that could not be read weighs the same as
  // an entry: a line of nothing but unreadable elements costs the same work as a
  // line of entries and fills the cap the same way. Each row is one side of the
  // bound, with both kinds of outcome spread over several request elements. Catches:
  // a count of accepted entries only (the refused row would be answered 202 with
  // 998 stored), a count of rejected elements only, a check moved after the write,
  // and a refusal that writes or tracks what it read before it stopped.
  it.each([
    { name: "exactly the cap", good: MAX_INGEST_BATCH - 3, bad: 3, refused: false },
    { name: "one past the cap", good: MAX_INGEST_BATCH - 2, bad: 3, refused: true },
  ])(
    "answers a batch of $name mixed outcomes, refused past the cap and stored up to it",
    async ({ good, bad, refused }) => {
      const logs: IngestRequestPayload["logs"] = [
        JSON.stringify(Array.from({ length: good }, (_, i) => ({ message: `line ${i}` }))),
        ...Array.from({ length: bad }, () => "[null]"),
      ];

      if (refused) {
        await expect(service.ingest(SOURCE_ID, { logs })).rejects.toThrow(IngestBatchTooLargeError);
        await flushChain();
        expect(mockLogRepoInsert).not.toHaveBeenCalled();
        expect(mockCacheDelete).not.toHaveBeenCalled();
        expect(mockTrackErrors).not.toHaveBeenCalled();
        expect(mockIngestBatchInc).not.toHaveBeenCalled();
        return;
      }

      const result = await service.ingest(SOURCE_ID, { logs });

      expect(result).toMatchObject({ accepted: good, rejected: bad });
      expect(result.errors.map((item) => item.index)).toEqual([1, 2, 3]);
      expect(mockLogRepoInsert.mock.calls[0][0]).toHaveLength(good);
    },
  );

  // A single line of nothing but unreadable elements is refused by the same count,
  // not answered with one error per element: before this count it gave two million
  // errors, a 150 MB answer and seconds of a blocked event loop.
  it("refuses one line holding far more unreadable elements than the cap, writing nothing", async () => {
    const line = `[${Array.from({ length: MAX_INGEST_BATCH * 4 }, () => "null").join(",")}]`;

    await expect(service.ingest(SOURCE_ID, { logs: [line] })).rejects.toThrow(IngestBatchTooLargeError);
    await flushChain();

    expect(mockLogRepoInsert).not.toHaveBeenCalled();
    expect(mockCacheDelete).not.toHaveBeenCalled();
    expect(mockTrackErrors).not.toHaveBeenCalled();
    expect(mockIngestBatchInc).not.toHaveBeenCalled();
    expect(mockIngestLogsInc).not.toHaveBeenCalled();
  });

  // Laziness, proven by behaviour: the elements past the outcome that broke the cap
  // are never read. `generateLogId` is called once per entry the parser builds, so
  // its count is how many of this line's 40000 elements were mapped. Catches a
  // parser that maps the whole line before the first outcome is counted, and a
  // service that reads every outcome before it looks at the count.
  it("refuses a line far above the cap without mapping its elements past the cap", async () => {
    const line = JSON.stringify(
      Array.from({ length: MAX_INGEST_BATCH * 40 }, (_, i) => ({ message: `line ${i}` })),
    );

    await expect(service.ingest(SOURCE_ID, { logs: [line] })).rejects.toThrow(IngestBatchTooLargeError);

    expect(mockGenerateLogId).toHaveBeenCalledTimes(MAX_INGEST_BATCH + 1);
    expect(mockLogRepoInsert).not.toHaveBeenCalled();
  });

  // The count is what refuses the request, so an outcome recorded by the catch that
  // reports an element's failure counts with the rest: here it is the entry whose
  // value cannot be written that breaks the cap, and the request is refused rather
  // than answered with the 1000 entries that came before it. Catches that catch
  // reporting a failure outside the count, which would store 1000 entries and
  // answer 202 for a request over the cap.
  it("refuses a request that reaches the cap on an entry whose field value cannot be written", async () => {
    const refersToItself: Record<string, unknown> = {};
    refersToItself.self = refersToItself;
    const logs: IngestRequestPayload["logs"] = [
      JSON.stringify(Array.from({ length: MAX_INGEST_BATCH }, (_, i) => ({ message: `line ${i}` }))),
      {
        message: "bad secret payload",
        fields: { bad: refersToItself } as unknown as LogEntry["fields"],
      },
    ];

    await expect(service.ingest(SOURCE_ID, { logs })).rejects.toThrow(IngestBatchTooLargeError);
    await flushChain();

    expect(mockLogRepoInsert).not.toHaveBeenCalled();
    expect(mockTrackErrors).not.toHaveBeenCalled();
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
      expect(mockTrackErrors).not.toHaveBeenCalled();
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

// A raw string that only looks like JSON is a plain line when the request
// states no format: the whole text becomes the message, the level comes from
// the line's own words, and the line counts as accepted (so an error word in it
// can open an issue). A stated `format: "json"` stays strict, and an element
// that parses as JSON but cannot be read as an entry stays rejected either way.
describe("IngestionService.ingest lines that only look like JSON", () => {
  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockFindSourceById.mockResolvedValue(makeSource());
    service = new IngestionService();
  });

  function stored(): LogEntry[] {
    return mockLogRepoInsert.mock.calls[0][0] as LogEntry[];
  }

  // Each row is one shape sent with no format stated, beside the shapes that do
  // parse. Catches: the fallback missing (the row lands in `errors` instead of
  // `accepted`), a plain line stored cut or reshaped instead of whole, the
  // level of such a line not taken from its words, and a JSON array read as one
  // line instead of one entry per element.
  const acceptedBatches: Array<{
    name: string;
    logs: IngestRequestPayload["logs"];
    messages: string[];
    levels: LogLevel[];
  }> = [
    {
      name: "a bracketed line that is no JSON",
      logs: ["[notice] server started"],
      messages: ["[notice] server started"],
      levels: ["info"],
    },
    {
      name: "a line that opens a JSON object and is no JSON",
      logs: ["{ not json"],
      messages: ["{ not json"],
      levels: ["info"],
    },
    {
      name: "a JSON array cut in the middle",
      logs: ['[{"message":"a"},'],
      messages: ['[{"message":"a"},'],
      levels: ["info"],
    },
    {
      name: "a plain-looking line whose words name an error",
      logs: ["[err] disk full"],
      messages: ["[err] disk full"],
      levels: ["error"],
    },
    {
      name: "a JSON array of scalars",
      logs: ["[1, 2, 3]"],
      messages: ["1", "2", "3"],
      levels: ["info", "info", "info"],
    },
    {
      name: "a mixed batch of both kinds",
      logs: [
        "[notice] server started",
        "{ not json",
        "[1, 2,",
        JSON.stringify({ message: "json line", level: "warn" }),
        { message: "structured entry" },
      ],
      messages: ["[notice] server started", "{ not json", "[1, 2,", "json line", "structured entry"],
      levels: ["info", "info", "info", "warn", "info"],
    },
  ];

  it.each(acceptedBatches)("$name is accepted whole", async ({ logs, messages, levels }) => {
    const result = await service.ingest(SOURCE_ID, { logs });

    expect(result).toMatchObject({ accepted: messages.length, rejected: 0, errors: [] });
    expect(stored().map((entry) => entry.message)).toEqual(messages);
    expect(stored().map((entry) => entry.level)).toEqual(levels);
  });

  // An empty JSON array parses, so it is read as JSON and yields no entry at
  // all: nothing is written and nothing is rejected. Catches a fallback that
  // turns it into one plain line holding "[]".
  it("writes and rejects nothing for a batch whose only entry is an empty JSON array", async () => {
    const result = await service.ingest(SOURCE_ID, { logs: ["[]"] });

    expect(result).toMatchObject({ accepted: 0, rejected: 0, errors: [] });
    expect(mockLogRepoInsert).not.toHaveBeenCalled();
  });

  // The fallback covers the parse alone: `[null]` parses as JSON, and reading
  // the entry out of it is what fails, so the entry is rejected as it was
  // before, with no format stated or with one stated. Catches a catch moved
  // around the mapping, which would store the whole line as a plain entry.
  it.each([
    { name: "no stated format", payload: { logs: ["[null]"] } satisfies IngestRequestPayload },
    {
      name: "a stated json format",
      payload: { logs: ["[null]"], format: "json" } satisfies IngestRequestPayload,
    },
  ])("rejects the JSON array element the mapping cannot read, with $name", async ({ payload }) => {
    const result = await service.ingest(SOURCE_ID, payload);

    expect(result).toMatchObject({ accepted: 0, rejected: 1 });
    expect(result.errors).toEqual([{ index: 0, error: expect.any(String) }]);
    expect(mockLogRepoInsert).not.toHaveBeenCalled();
  });

  // A line stating `json` that holds one readable and one unreadable element keeps
  // the readable one: the failure of an element is that element's own outcome, so
  // the line is neither refused whole (the readable entry would be lost) nor read
  // as a plain line (which would store the whole line as one entry).
  it("stores the readable element of a stated json line that holds an unreadable element", async () => {
    const result = await service.ingest(SOURCE_ID, {
      logs: ['[{"message":"kept"},null]'],
      format: "json",
    });

    expect(result).toMatchObject({ accepted: 1, rejected: 1 });
    expect(result.errors).toEqual([{ index: 0, error: expect.any(String) }]);
    expect(stored().map((entry) => entry.message)).toEqual(["kept"]);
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
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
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

  // The `fields` of a JSON string entry can be an array. The repair at the place
  // that accepts a parsed line keeps it whole as its JSON text in
  // `fields.original_fields`, so the entry is stored rather than refused by
  // storage, and the timestamp text the entry had to give up goes beside it into
  // `fields.original_timestamp`, whether the time-window pass replaced a timestamp
  // outside the window or the parser replaced one it could not read at all.
  // Catches: the array handed to storage as it is, the array dropped, the kept
  // text lost with it, the window pass adding its field to a value it cannot hold,
  // and the array text cut or reshaped instead of kept.
  it.each([
    {
      name: "a timestamp outside the window",
      timestamp: "2126-06-15T12:00:00.000Z",
      kept: "2126-06-15T12:00:00.000Z",
    },
    { name: "a timestamp no parser can read", timestamp: "no date", kept: "no date" },
  ])(
    "keeps a fields array of a JSON string entry as JSON text beside $name",
    async ({ timestamp, kept }) => {
      const json = JSON.stringify({ message: "array fields", timestamp, fields: ["first", "second"] });

      const result = await service.ingest(SOURCE_ID, { logs: [json] });

      expect(result).toMatchObject({ accepted: 1, rejected: 0, errors: [] });
      const [entry] = stored();
      expect(entry.timestamp).toBe(NOW_ISO);
      expect(entry.fields).toEqual({ original_fields: '["first","second"]', original_timestamp: kept });
    },
  );

  // A `__proto__` key out of `JSON.parse` is an own property of the object it
  // parsed. The repair rebuilds `fields` key by key, so the key stays a field of
  // the row instead of reaching the object's prototype. Catches: a rebuild that
  // writes the keys through an assignment or an `Object.assign`, which would run
  // the inherited `__proto__` setter and lose the field.
  it("keeps a __proto__ key of a JSON line's fields as a field of the stored entry", async () => {
    const result = await service.ingest(SOURCE_ID, {
      logs: ['{"message":"x","fields":{"__proto__":"injected","env":"prod"}}'],
    });

    expect(result).toMatchObject({ accepted: 1, rejected: 0 });
    const [entry] = stored();
    expect(Object.getPrototypeOf(entry.fields)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(entry.fields, "__proto__")).toBe(true);
    expect((entry.fields as Record<string, unknown>)["__proto__"]).toBe("injected");
    expect(entry.fields.env).toBe("prod");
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

// One receive time is read per batch, before anything is parsed, so the lines
// of one batch are stored at the same instant. The clock here is a Date whose
// argumentless calls advance by an hour, which a faked clock cannot do: it
// stands still between the reads of one synchronous loop, so a service that
// asked the clock again per line would still look right under `setSystemTime`.
// With this clock every extra read moves the stored time.
describe("IngestionService.ingest one receive time per batch", () => {
  const START = new Date("2026-06-15T12:00:00.000Z").getTime();
  const HOUR = 60 * 60 * 1000;

  let service: IngestionService;
  let realDate: DateConstructor;
  let reads: number;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockFindSourceById.mockResolvedValue(makeSource());
    service = new IngestionService();
    realDate = Date;
    reads = 0;
    class AdvancingDate extends Date {
      constructor(...args: unknown[]) {
        if (args.length === 0) {
          super(START + reads * HOUR);
          reads += 1;
        } else {
          super(args[0] as string | number);
        }
      }
    }
    globalThis.Date = AdvancingDate as unknown as DateConstructor;
  });

  afterEach(() => {
    globalThis.Date = realDate;
  });

  function stored(call: number): LogEntry[] {
    return mockLogRepoInsert.mock.calls[call][0] as LogEntry[];
  }

  it("stores both lines of one batch at the same receive time while the clock moves, and the next batch at the moved one", async () => {
    const first = await service.ingest(SOURCE_ID, { logs: ["first line", "second line"] });

    expect(first).toMatchObject({ accepted: 2, rejected: 0 });
    expect(stored(0).map((entry) => entry.timestamp)).toEqual([
      new Date(START).toISOString(),
      new Date(START).toISOString(),
    ]);
    // The clock is really the advancing one, and the batch read it exactly
    // once: a second read would have moved the second line's timestamp above.
    expect(reads).toBe(1);

    const second = await service.ingest(SOURCE_ID, { logs: ["third line"] });

    expect(second).toMatchObject({ accepted: 1 });
    expect(stored(1).map((entry) => entry.timestamp)).toEqual([new Date(START + HOUR).toISOString()]);
    expect(reads).toBe(2);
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
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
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
      logs: [`<165>1 ${new Date().toISOString()} ${"h".repeat(250)} ${"a".repeat(250)} ID47 - long ids`],
      service: "a".repeat(200),
      host: "h".repeat(200),
    },
  ];

  it.each(rows)(
    "stores and emits the $name with cut service and host",
    async ({ logs, service: wantService, host }) => {
      const emitted: LogEntry[] = [];
      service.events.on("log:new", (entry) => emitted.push(entry));

      const result = await service.ingest(SOURCE_ID, { logs });

      expect(result.accepted).toBe(1);
      expect(stored()[0].service).toBe(wantService);
      expect(stored()[0].host).toBe(host);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].service).toBe(wantService);
      expect(emitted[0].host).toBe(host);
    },
  );

  it("tracks the error with the cut service", async () => {
    await service.ingest(SOURCE_ID, {
      logs: [{ level: "error", service: "s".repeat(250), message: "boom" }],
    });
    await flushChain();

    expect(mockTrackErrors).toHaveBeenCalledWith(TEAM_ID, [
      { level: "error", service: "s".repeat(200), message: "boom" },
    ]);
  });
});

// Every string of an accepted entry is well formed, and every field value has a
// shape the field column holds, before the entry is stored, emitted or tracked:
// an unpaired surrogate (a forwarder's cut leaves one) becomes U+FFFD in the
// message, the service, the host, a field key and a field value, nested values
// and keys included, on the JSON and the raw route and for every format, so one
// malformed string costs the batch nothing. `R` is U+FFFD; the receive time is
// fixed, so a syslog line's year and every kept value are absolute. Each row is
// one combination of route, stated format and place of the malformed text; every
// row also carries clean entries around the bad one, which must be stored
// untouched. `JSON.stringify` escapes an unpaired surrogate as a `\udXXX`
// escape, so the escaped form in a stored entry means the repair missed it.
describe("IngestionService.ingest well formed entries", () => {
  const NOW = new Date("2026-06-15T12:00:00.000Z");
  const NOW_ISO = NOW.toISOString();
  const R = "\uFFFD";
  const ESCAPED_SURROGATE = /\\ud[0-9a-fA-F]{4}/;

  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    service = new IngestionService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function stored(): LogEntry[] {
    return mockLogRepoInsert.mock.calls[0][0] as LogEntry[];
  }

  const rows: Array<{
    name: string;
    logs: IngestRequestPayload["logs"];
    format?: IngestRequestPayload["format"];
    accepted: number;
    entry: Partial<LogEntry>;
  }> = [
    {
      name: "structured message",
      logs: [{ message: "a\uD800b" }, { message: "clean entry" }],
      accepted: 2,
      entry: { message: `a${R}b`, service: "web-app", host: "unknown", fields: {} },
    },
    {
      name: "structured service and host",
      logs: [{ level: "warn", service: "s\uD800e", host: "h\uDC00o", message: "x" }],
      accepted: 1,
      entry: { service: `s${R}e`, host: `h${R}o`, message: "x", fields: {} },
    },
    {
      name: "structured field key",
      logs: [{ message: "x", fields: { "k\uD800ey": "v" } }],
      accepted: 1,
      entry: { message: "x", fields: { [`k${R}ey`]: "v" } },
    },
    {
      name: "structured field value",
      logs: [{ message: "x", fields: { k: "v\uD800" } }],
      accepted: 1,
      entry: { fields: { k: `v${R}` } },
    },
    {
      name: "structured own original_timestamp field",
      logs: [{ message: "x", fields: { original_timestamp: "sent\uD800" } }],
      accepted: 1,
      entry: { fields: { original_timestamp: `sent${R}` } },
    },
    {
      name: "structured message next to an emoji",
      logs: [{ message: "ok \u{1F600} and \uD800" }],
      accepted: 1,
      entry: { message: `ok \u{1F600} and ${R}` },
    },
    {
      name: "JSON line message, unstated format",
      logs: [JSON.stringify({ message: "a\uD800b" }), { message: "clean entry" }],
      accepted: 2,
      entry: { message: `a${R}b` },
    },
    {
      name: "JSON line message, json stated",
      logs: [JSON.stringify({ message: "a\uD800b" })],
      format: "json",
      accepted: 1,
      entry: { message: `a${R}b` },
    },
    {
      name: "JSON line nested field value",
      logs: [JSON.stringify({ message: "x", fields: { outer: { inner: "in\uD800ner" } } })],
      accepted: 1,
      entry: { fields: { outer: `{"inner":"in${R}ner"}` } },
    },
    {
      name: "JSON line nested field key",
      logs: [JSON.stringify({ message: "x", fields: { outer: { "\uD800": 1 } } })],
      accepted: 1,
      entry: { fields: { outer: `{"${R}":1}` } },
    },
    {
      name: "JSON line service and host",
      logs: [JSON.stringify({ message: "x", service: "s\uD800", host: "h\uDC00" })],
      accepted: 1,
      entry: { service: `s${R}`, host: `h${R}` },
    },
    {
      name: "JSON array line first element",
      logs: [JSON.stringify([{ message: "a\uD800" }, { message: "b" }])],
      accepted: 2,
      entry: { message: `a${R}` },
    },
    {
      name: "JSON line without a message",
      logs: [JSON.stringify({ msg: "a\uD800b" })],
      accepted: 1,
      entry: { message: `{"msg":"a${R}b"}` },
    },
    {
      name: "JSON array line of scalars",
      logs: ['["a\uD800b","second"]', { message: "clean entry" }],
      accepted: 3,
      entry: { message: `"a${R}b"` },
    },
    {
      name: "two field keys made equal",
      logs: [JSON.stringify({ message: "x", fields: { "\uD800": 1, "\uDC00": 2 } })],
      accepted: 1,
      entry: { message: "x", fields: { [R]: 2 } },
    },
    {
      name: "plain line, unstated format",
      logs: ["plain \uD800 line", { message: "clean entry" }],
      accepted: 2,
      entry: { message: `plain ${R} line`, service: "unknown", host: "unknown", fields: {} },
    },
    {
      name: "plain line, plain stated",
      logs: ["plain \uDC00 line"],
      format: "plain",
      accepted: 1,
      entry: { message: `plain ${R} line` },
    },
    {
      name: "RFC 3164 line host, service and message",
      logs: ["<34>Jun 15 11:00:00 my\uD800machine s\uD800u: msg\uDC00", { message: "clean entry" }],
      accepted: 2,
      entry: { host: `my${R}machine`, service: `s${R}u`, message: `msg${R}`, fields: {} },
    },
    {
      name: "RFC 5424 line host, app name and message",
      logs: [`<165>1 ${NOW_ISO} my\uD800machine ap\uD800p ID47 - msg\uDC00`],
      accepted: 1,
      entry: { host: `my${R}machine`, service: `ap${R}p`, message: `msg${R}`, fields: {} },
    },
    {
      name: "RFC 3164 line, its format stated",
      logs: ["<34>Jun 15 11:00:00 my\uD800machine su: msg\uDC00"],
      format: "syslog_rfc3164",
      accepted: 1,
      entry: { host: `my${R}machine`, service: "su", message: `msg${R}`, fields: {} },
    },
    {
      name: "RFC 5424 line, its format stated",
      logs: [`<165>1 ${NOW_ISO} my\uDC00machine ap\uD800p ID47 - msg\uDC00`],
      format: "syslog_rfc5424",
      accepted: 1,
      entry: { host: `my${R}machine`, service: `ap${R}p`, message: `msg${R}`, fields: {} },
    },
  ];

  // The malformed entry sits between two clean ones: all three are stored, and
  // the one in the middle carries U+FFFD.
  it("stores every entry of a batch whose middle entry has an unpaired surrogate", async () => {
    const result = await service.ingest(SOURCE_ID, {
      logs: ["first line", { message: "bad \uD800" }, "third line"],
    });

    expect(result).toMatchObject({ accepted: 3, rejected: 0, errors: [] });
    expect(stored().map((entry) => entry.message)).toEqual(["first line", `bad ${R}`, "third line"]);
  });

  it.each(rows)("$name: every string of the batch is stored well formed", async ({ logs, format, accepted, entry }) => {
    // A row without a stated format sends `format: undefined`, which is what an
    // unstated request hands the parser.
    const result = await service.ingest(SOURCE_ID, { logs, format });

    expect(result).toMatchObject({ accepted, rejected: 0, errors: [] });
    const entries = stored();
    expect(entries).toHaveLength(accepted);
    expect(entries[0]).toEqual(expect.objectContaining(entry));
    // No unpaired surrogate anywhere in the stored entry, nested values included:
    // none of its strings carries the escape `JSON.stringify` picks for one.
    for (const storedEntry of entries) {
      expect(JSON.stringify(storedEntry)).not.toMatch(ESCAPED_SURROGATE);
    }
  });

  // The store, the live tail and the issue tracking read one repaired entry: the
  // same text is in the row written, in the `log:new` event a live tail
  // serializes, and in the message the issue is grouped by.
  it("hands the same repaired text to the store, the live tail event and the issue tracking", async () => {
    const emitted: LogEntry[] = [];
    service.events.on("log:new", (entry) => emitted.push(entry));

    await service.ingest(SOURCE_ID, {
      logs: [{ level: "error", service: "svc\uD800", message: "boom \uD800" }],
    });
    await flushChain();

    expect(stored()[0]).toEqual(expect.objectContaining({ service: `svc${R}`, message: `boom ${R}` }));
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual(expect.objectContaining({ service: `svc${R}`, message: `boom ${R}` }));
    expect(mockTrackErrors).toHaveBeenCalledWith(TEAM_ID, [
      { level: "error", service: `svc${R}`, message: `boom ${R}` },
    ]);
  });
});

// A field value the field column cannot hold as it is is stored as its JSON text,
// and a `fields` that is an array in a JSON line is kept whole as JSON text in
// `fields.original_fields`. A number and a boolean keep the shape they had, a
// number the store cannot read is stored as its text, and a `null` is stored as
// empty text rather than as the word `null`, which would read as a facet value of
// its own. Catches: an object or array handed to storage as it is, such a value
// dropped instead of written, a value cut or reshaped instead of written out
// whole, a `null` written as text it did not come as, a number the store cannot
// read passed through as it is, and a number or boolean turned into text it did
// not come as.
describe("IngestionService.ingest field values of every shape", () => {
  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
    service = new IngestionService();
  });

  function stored(): LogEntry[] {
    return mockLogRepoInsert.mock.calls[0][0] as LogEntry[];
  }

  const rows: Array<{ name: string; logs: IngestRequestPayload["logs"]; fields: Record<string, string | number | boolean> }> =
    [
      {
        name: "an object is written as its JSON text",
        logs: [JSON.stringify({ message: "x", fields: { v: { a: 1, b: { c: "d" } } } })],
        fields: { v: '{"a":1,"b":{"c":"d"}}' },
      },
      {
        name: "an array is written as its JSON text",
        logs: [JSON.stringify({ message: "x", fields: { v: [1, "two", true, null] } })],
        fields: { v: '[1,"two",true,null]' },
      },
      {
        name: "a null is stored as empty text",
        logs: [JSON.stringify({ message: "x", fields: { v: null } })],
        fields: { v: "" },
      },
      {
        name: "a number keeps its shape",
        logs: [JSON.stringify({ message: "x", fields: { v: 42 } })],
        fields: { v: 42 },
      },
      {
        name: "a boolean keeps its shape",
        logs: [JSON.stringify({ message: "x", fields: { v: false } })],
        fields: { v: false },
      },
      // A JSON number too large for a double is read as Infinity, so a JSON line
      // carries one; a NaN comes only from a caller inside the process.
      {
        name: "Infinity is stored as its text",
        logs: ['{"message":"x","fields":{"v":1e999}}'],
        fields: { v: "Infinity" },
      },
      {
        name: "NaN is stored as its text",
        logs: [{ message: "x", fields: { v: NaN } }],
        fields: { v: "NaN" },
      },
      {
        name: "a nested surrogate in the text",
        logs: [JSON.stringify({ message: "x", fields: { v: { deep: [{ k: "a\uD800b" }] } } })],
        fields: { v: `{"deep":[{"k":"a${"\uFFFD"}b"}]}` },
      },
    ];

  it.each(rows)("stores an entry whose field value $name", async ({ logs, fields }) => {
    const result = await service.ingest(SOURCE_ID, { logs });

    expect(result).toMatchObject({ accepted: 1, rejected: 0, errors: [] });
    expect(stored()[0].fields).toEqual(fields);
  });
});

// A field value that cannot be turned into text at all rejects its entry alone,
// with the index of the request element it came in, and the rest of the batch is
// stored and answered. A structured entry hands such a value over directly (one
// that refers to itself, a big integer, a function), and an HTTP body reaches the
// same answer through a JSON line whose field is nested deeper than the repair can
// walk: the body is read into the process before the repair runs, so the request
// itself does carry it. When one raw line parses into several entries, only the
// unreadable ones are rejected, each with the index of that line, and the good
// siblings of the same line are stored like any other entry of the batch.
describe("IngestionService.ingest field values that are no text", () => {
  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
    service = new IngestionService();
  });

  function stored(): LogEntry[] {
    return mockLogRepoInsert.mock.calls[0][0] as LogEntry[];
  }

  const selfReferencing: Record<string, unknown> = { keep: "kept" };
  selfReferencing.self = selfReferencing;

  // A value `DEPTH` objects deep: `JSON.parse` reads it, the repair runs out of
  // stack walking it. The depth is far above the level where the repair stops
  // (about 1500, and the exact number depends on the stack the server runs with),
  // so the row means the same thing on any Node build and at any warm-up.
  const DEPTH = 50000;
  const deepValue = `${'{"n":'.repeat(DEPTH)}{"v":1}${"}".repeat(DEPTH)}`;
  const deepLine = `{"message":"bad secret payload","fields":{"bad":${deepValue}}}`;

  const rows: Array<{ name: string; logs: IngestRequestPayload["logs"]; accepted: number; messages: string[] }> = [
    {
      name: "refers to itself",
      logs: [
        { level: "error", message: "before" },
        { message: "bad secret payload", fields: { bad: selfReferencing } as unknown as LogEntry["fields"] },
        { message: "after" },
      ],
      accepted: 2,
      messages: ["before", "after"],
    },
    {
      name: "is a big integer",
      logs: [
        { level: "error", message: "before" },
        { message: "bad secret payload", fields: { bad: 10n } as unknown as LogEntry["fields"] },
        { message: "after" },
      ],
      accepted: 2,
      messages: ["before", "after"],
    },
    {
      name: "is a function, which no JSON text describes",
      logs: [
        { level: "error", message: "before" },
        { message: "bad secret payload", fields: { bad: () => 1 } as unknown as LogEntry["fields"] },
        { message: "after" },
      ],
      accepted: 2,
      messages: ["before", "after"],
    },
    {
      name: "nested too deep, a JSON line",
      logs: [{ level: "error", message: "before" }, deepLine, { message: "after" }],
      accepted: 2,
      messages: ["before", "after"],
    },
    {
      name: "nested too deep, an array element",
      logs: [
        { level: "error", message: "before" },
        `[{"message":"sibling one"},${deepLine},{"message":"sibling two"}]`,
        { message: "after" },
      ],
      accepted: 4,
      messages: ["before", "sibling one", "sibling two", "after"],
    },
    // These two fail while the parser builds the entry, not at the accept site.
    {
      name: "nested too deep, an array element without a message",
      logs: [
        { level: "error", message: "before" },
        `[{"message":"sibling one"},{"bad":${deepValue}},{"message":"sibling two"}]`,
        { message: "after" },
      ],
      accepted: 4,
      messages: ["before", "sibling one", "sibling two", "after"],
    },
    {
      name: "nested too deep, a fields array beside an unreadable timestamp",
      logs: [
        { level: "error", message: "before" },
        `[{"message":"sibling one"},{"message":"bad secret payload","timestamp":"no date","fields":[${deepValue}]}]`,
        { message: "after" },
      ],
      accepted: 3,
      messages: ["before", "sibling one", "after"],
    },
  ];

  it.each(rows)(
    "rejects the middle entry whose field value $name, alone and with its index",
    async ({ logs, accepted, messages }) => {
      const result = await service.ingest(SOURCE_ID, { logs });

      expect(result).toMatchObject({ accepted, rejected: 1 });
      // The fixed text of the contract in `docs/api.md` ("Well formed text and
      // field shapes"), never a JavaScript message and never a word of the entry.
      expect(result.errors).toEqual([{ index: 1, error: "A log field value cannot be stored as text" }]);
      expect(stored().map((entry) => entry.message)).toEqual(messages);
    },
  );
});

// One warning per batch for the error events whose issue was not recorded
// because the team reached ISSUES_MAX_PER_TEAM issues (the refusal comes from
// IssueService.trackErrors, which reports the count here). The warning carries
// the team id and the count and no entry message.
describe("IngestionService.ingest unrecorded-issue warning", () => {
  let service: IngestionService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindSourceById.mockResolvedValue(makeSource());
    mockLogRepoInsert.mockResolvedValue(undefined);
    mockCacheDelete.mockResolvedValue(undefined);
    mockTrackErrors.mockResolvedValue({ notRecorded: 0 });
    service = new IngestionService();
  });

  const rows: Array<{ name: string; notRecorded: number }> = [
    { name: "does not warn when every error is recorded", notRecorded: 0 },
    { name: "warns once with the count when one error is refused", notRecorded: 1 },
    { name: "warns once with the count when both errors of the batch are refused", notRecorded: 2 },
  ];

  it.each(rows)("$name", async ({ notRecorded }) => {
    mockTrackErrors.mockResolvedValue({ notRecorded });

    await service.ingest(SOURCE_ID, {
      logs: [
        { level: "error", message: "e1 secret payload" },
        { level: "error", message: "e2 secret payload" },
        { level: "warn", message: "not an error" },
      ],
    });
    await flushChain();

    // One call for the batch, whatever how many of its errors were refused.
    expect(mockTrackErrors).toHaveBeenCalledTimes(1);
    if (notRecorded > 0) {
      expect(mockLogWarn).toHaveBeenCalledTimes(1);
      const [fields, text] = mockLogWarn.mock.calls[0] as [Record<string, unknown>, string];
      expect(fields).toEqual({ teamId: TEAM_ID, notRecorded });
      expect(text).toEqual(expect.not.stringContaining("secret payload"));
      expect(text).toEqual(expect.not.stringContaining("not an error"));
    } else {
      expect(mockLogWarn).not.toHaveBeenCalled();
    }
  });
});
