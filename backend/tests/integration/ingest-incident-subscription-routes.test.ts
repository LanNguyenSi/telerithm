import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";

// Route-level tests for three behaviours that need their own app instance: the
// shared api.test.ts app sits close to the global 200 requests/minute limiter,
// so requests added there would turn unrelated tests into 429s.
//   - POST /ingest/:sourceId/raw body parsing and POST /ingest/:sourceId with a
//     bare JSON array (what Fluentd and Vector send)
//   - incident actions answering 409 for a transition the status does not allow
//   - subscription create and update rejecting the EMAIL channel

const { mockIngest, mockLookup, mockLog } = vi.hoisted(() => ({
  mockIngest: vi.fn(),
  mockLookup: vi.fn(),
  // One shared logger for the router's child logger and the central logger, so
  // the failure-answer tests below can see what each path logs.
  mockLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

// The URL guard resolves host names through this module; the subscription
// tests assert on it to prove that no lookup happens before the membership or
// ownership check.
vi.mock("node:dns/promises", () => ({ lookup: mockLookup }));

// The router translates IngestBatchTooLargeError, SourceNotFoundError and
// IngestContentRejectedError (imported from the mocked module) into 413, 404
// and 400, so the mock must export all three classes; the message templates
// mirror ingestion-service.ts.
vi.mock("../../src/ingestion/ingestion-service.js", () => ({
  IngestBatchTooLargeError: class IngestBatchTooLargeError extends Error {
    constructor(maxEntries: number) {
      super(`Too many log entries: an ingest request is capped at ${maxEntries} parsed entries`);
      this.name = "IngestBatchTooLargeError";
    }
  },
  SourceNotFoundError: class SourceNotFoundError extends Error {
    constructor() {
      super("Source not found");
      this.name = "SourceNotFoundError";
    }
  },
  IngestContentRejectedError: class IngestContentRejectedError extends Error {
    code: string;
    type?: string;
    constructor(code: string, type?: string) {
      super(`Log batch content rejected by storage (row: ${code})`);
      this.name = "IngestContentRejectedError";
      this.code = code;
      this.type = type;
    }
  },
  IngestionService: class {
    events = { on: vi.fn(), off: vi.fn(), emit: vi.fn() };
    ingest = mockIngest;
  },
}));

vi.mock("../../src/config/index.js", () => ({
  config: {
    port: 4000,
    host: "127.0.0.1",
    nodeEnv: "test",
    databaseUrl: "postgresql://test:test@localhost:5432/test",
    clickhouseUrl: "http://localhost:8123",
    logLevel: "silent",
    corsOrigins: "*",
    redisUrl: "redis://localhost:6379",
    multiTenant: false,
    registrationMode: "approval",
    adminEmail: "admin@test.com",
    openaiApiKey: undefined,
    maxLookbackMs: 7 * 24 * 60 * 60 * 1000,
    maxPageSize: 500,
    maxSyncRuntimeMs: 1500,
    asyncJobsMaxInflightPerTeam: 10,
    asyncJobsMaxInflight: 100,
    notificationTestRateLimitWindowMs: 200,
    notificationTestRateLimitMax: 3,
    streamTicketRateLimitWindowMs: 60_000,
    streamTicketRateLimitMax: 1000,
    naturalQueryRateLimitWindowMs: 60_000,
    naturalQueryRateLimitMax: 1000,
    alertRulesMaxPerTeam: 100,
    // Per-user per-team cap on POST /subscriptions
    // (config.subscriptionsMaxPerUserPerTeam); the cap tests below lower it.
    // Default mirrors the config default of 20.
    subscriptionsMaxPerUserPerTeam: 20,
    // Cap checked by IssueService.trackErrors; the key must be present so
    // a mocked config never compares against undefined. Default mirrors the
    // config default.
    issuesMaxPerTeam: 10000,
  },
}));

vi.mock("../../src/logger.js", () => ({
  logger: mockLog,
  createChildLogger: () => mockLog,
}));

vi.mock("../../src/repositories/prisma.js", () => ({
  prisma: {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    session: { findUnique: vi.fn() },
    teamMember: { findUnique: vi.fn() },
    logSource: { findUnique: vi.fn() },
    alertIncident: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    incidentEvent: { create: vi.fn() },
    alertSubscription: {
      create: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
    },
    alertRule: { findFirst: vi.fn() },
  },
  connectDatabase: vi.fn(),
  disconnectDatabase: vi.fn(),
}));

vi.mock("../../src/repositories/clickhouse.js", () => ({
  clickhouse: { ping: vi.fn(), query: vi.fn(), insert: vi.fn(), close: vi.fn() },
  connectClickHouse: vi.fn(),
  disconnectClickHouse: vi.fn(),
}));

vi.mock("../../src/repositories/redis.js", () => ({
  redis: { get: vi.fn(), set: vi.fn(), keys: vi.fn(), del: vi.fn(), ping: vi.fn(), connect: vi.fn(), quit: vi.fn(), on: vi.fn() },
  connectRedis: vi.fn(),
  disconnectRedis: vi.fn(),
}));

import { prisma } from "../../src/repositories/prisma.js";
import { config } from "../../src/config/index.js";
import {
  IngestBatchTooLargeError,
  IngestContentRejectedError,
  SourceNotFoundError,
} from "../../src/ingestion/ingestion-service.js";
import { MAX_INGEST_BATCH, SUBSCRIPTION_CONFIG_MAX_URL_LENGTH } from "../../src/validation/schemas.js";

type Mock = ReturnType<typeof vi.fn>;
const db = prisma as unknown as {
  $transaction: Mock;
  session: { findUnique: Mock };
  teamMember: { findUnique: Mock };
  logSource: { findUnique: Mock };
  alertIncident: { findUnique: Mock; findFirst: Mock; update: Mock };
  incidentEvent: { create: Mock };
  alertSubscription: { create: Mock; count: Mock; update: Mock; updateMany: Mock; findFirst: Mock };
  alertRule: { findFirst: Mock };
};

let server: Server;
let app: supertest.Agent;

beforeAll(async () => {
  const { createApp } = await import("../../src/app.js");
  server = await new Promise<Server>((resolve, reject) => {
    const s = createApp().listen(0);
    s.once("listening", () => resolve(s));
    s.once("error", reject);
  });
  app = supertest(server);
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation(async (ops: Array<Promise<unknown>>) => Promise.all(ops));
  db.session.findUnique.mockResolvedValue({
    id: "session-1",
    userId: "user-1",
    token: "sess_member",
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    user: { status: "ACTIVE" },
  });
  db.teamMember.findUnique.mockResolvedValue({
    id: "m1",
    teamId: "t1",
    userId: "user-1",
    role: "MEMBER",
    joinedAt: new Date("2026-03-23T00:00:00.000Z"),
  });
  db.logSource.findUnique.mockResolvedValue({ id: "src-1", teamId: "t1", name: "src", apiKey: "lf_key" });
  mockIngest.mockResolvedValue({ accepted: 2, rejected: 0, errors: [], batchId: "b1" });
  mockLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

const auth = { Authorization: "Bearer sess_member" };

describe("ingest bodies are parsed after the API-key check", () => {
  // Over the 1 MB of the global parser, under the 10 MB of the ingest routes.
  const batch = JSON.stringify({ logs: ["x".repeat(2_000_000)] });
  const send = (path: string, body: string, key = "lf_key") =>
    app.post(path).set("X-API-Key", key).set("Content-Type", "application/json").send(body);

  const lines = `${"x".repeat(9_999)}\n`.repeat(200);

  // The global parser has to step aside for every spelling Express routes here,
  // and the raw route's own parser takes as much.
  it.each([
    { path: "/api/v1/ingest/src-1", type: "application/json", body: batch },
    { path: "/API/V1/Ingest/src-1", type: "application/json", body: batch },
    { path: "/api/v1/ingest/src-1/", type: "application/json", body: batch },
    { path: "/api/v1/ingest/src-1/raw", type: "text/plain", body: lines },
  ])("takes a 2 MB body on POST $path", async ({ path, type, body }) => {
    db.logSource.findUnique.mockResolvedValue({ id: "src-1" });

    const res = await app.post(path).set("X-API-Key", "lf_key").set("Content-Type", type).send(body);

    expect(res.status).toBe(202);
    expect(mockIngest).toHaveBeenCalledTimes(1);
  });

  // Malformed, so a parser that read it would answer 400.
  it.each(["/api/v1/ingest/src-1/raw", "/api/v1/ingest/src-1/RAW/"])(
    "leaves a JSON body on %s unread and answers 415",
    async (path) => {
      const res = await send(path, "{oops");

      expect(res.status).toBe(415);
      expect(res.body.error).toBe("Content-Type must be text/plain");
    },
  );

  it.each([
    { path: "/api/v1/ingest/src-1", type: "application/json" },
    { path: "/api/v1/ingest/src-1/raw", type: "text/plain; charset=nope" },
  ])("answers a wrong key on $path without reading the body", async ({ path, type }) => {
    db.logSource.findUnique.mockResolvedValue(null);

    const res = await app.post(path).set("X-API-Key", "lf_wrong").set("Content-Type", type).send("{oops");

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "Invalid API key" });
  });

  it.each([
    { name: "a JSON body over 10 MB", path: "/api/v1/ingest/src-1", type: "application/json" },
    { name: "a text body over 10 MB", path: "/api/v1/ingest/src-1/raw", type: "text/plain" },
  ])("answers 413 for $name", async ({ path, type }) => {
    const res = await app
      .post(path)
      .set("X-API-Key", "lf_key")
      .set("Content-Type", type)
      .send(`{"logs":["${"x".repeat(10_500_000)}"]}`);

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "Request body too large" });
    expect(mockIngest).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/ingest/:sourceId/raw", () => {
  const raw = () => app.post("/api/v1/ingest/src-1/raw").set("X-API-Key", "lf_key");

  it("splits a text/plain body into one log line per line and ingests the lines as raw strings", async () => {
    const res = await raw().set("Content-Type", "text/plain").send("first line\nsecond line\n");

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: 2, rejected: 0, errors: [], batchId: "b1" });
    expect(mockIngest).toHaveBeenCalledExactlyOnceWith("src-1", { logs: ["first line", "second line"] });
  });

  it("treats CRLF line ends like LF and drops blank lines", async () => {
    const res = await raw().set("Content-Type", "text/plain").send("a\r\n\r\n  \r\nb\r\n");

    expect(res.status).toBe(202);
    expect(mockIngest).toHaveBeenCalledWith("src-1", { logs: ["a", "b"] });
  });

  it("accepts a charset parameter and keeps multi-byte characters intact", async () => {
    const res = await raw().set("Content-Type", "text/plain; charset=utf-8").send("grüße aus köln");

    expect(res.status).toBe(202);
    expect(mockIngest).toHaveBeenCalledWith("src-1", { logs: ["grüße aus köln"] });
  });

  it("rejects a JSON body with 415 instead of ingesting a stringified object", async () => {
    const res = await raw().set("Content-Type", "application/json").send({ message: "x" });

    expect(res.status).toBe(415);
    expect(res.body.error).toBe("Content-Type must be text/plain");
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it("rejects the content type curl -d sends by default (form-urlencoded) with 415", async () => {
    const res = await raw().set("Content-Type", "application/x-www-form-urlencoded").send("plain=line");

    expect(res.status).toBe(415);
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it("answers 400 for an empty body and for a body of blank lines", async () => {
    const empty = await raw().set("Content-Type", "text/plain");
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe("Empty body");

    const blank = await raw().set("Content-Type", "text/plain").send("\n  \n");
    expect(blank.status).toBe(400);
    expect(blank.body.error).toBe("Empty body");
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it("checks the API key before the body is looked at", async () => {
    const res = await app.post("/api/v1/ingest/src-1/raw").set("Content-Type", "text/plain").send("line");

    expect(res.status).toBe(401);
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it("answers 413 with the limit and ingests nothing for one line more than the cap", async () => {
    const body = Array.from({ length: MAX_INGEST_BATCH + 1 }, (_, i) => `line ${i}`).join("\n");

    const res = await raw().set("Content-Type", "text/plain").send(body);

    expect(res.status).toBe(413);
    expect(res.body.error).toContain(String(MAX_INGEST_BATCH));
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it("ingests a body of exactly the cap's worth of lines", async () => {
    const body = Array.from({ length: MAX_INGEST_BATCH }, (_, i) => `line ${i}`).join("\n");

    const res = await raw().set("Content-Type", "text/plain").send(body);

    expect(res.status).toBe(202);
    expect(mockIngest).toHaveBeenCalledOnce();
    const payload = mockIngest.mock.calls[0][1] as { logs: string[] };
    expect(payload.logs).toHaveLength(MAX_INGEST_BATCH);
    expect(payload.logs[0]).toBe("line 0");
  });
  it("answers 413 when a line expands past the cap in the service", async () => {
    mockIngest.mockRejectedValueOnce(new IngestBatchTooLargeError(MAX_INGEST_BATCH));

    const res = await raw().set("Content-Type", "text/plain").send("[{},{}]");

    expect(res.status).toBe(413);
    expect(res.body.error).toContain(String(MAX_INGEST_BATCH));
  });
});

describe("POST /api/v1/ingest/:sourceId with a bare JSON array", () => {
  const ingest = () => app.post("/api/v1/ingest/src-1").set("X-API-Key", "lf_key");

  it("treats an array body as the logs list of the envelope", async () => {
    const events = [{ message: "from fluentd", level: "error" }, "a raw string"];

    const res = await ingest().send(events);

    expect(res.status).toBe(202);
    expect(mockIngest).toHaveBeenCalledExactlyOnceWith("src-1", { logs: events });
  });

  it("still accepts the { logs: [...] } envelope", async () => {
    const res = await ingest().send({ logs: ["x"], format: "plain", batchId: "b-9" });

    expect(res.status).toBe(202);
    expect(mockIngest).toHaveBeenCalledWith("src-1", { logs: ["x"], format: "plain", batchId: "b-9" });
  });

  it("rejects an empty array and an array with an invalid entry with 400", async () => {
    expect((await ingest().send([])).status).toBe(400);
    expect((await ingest().send([{ level: "loud", message: "x" }])).status).toBe(400);
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it("answers 413 with the limit when the service rejects an oversized parsed batch", async () => {
    // The service-side check is what catches a single string element that
    // parses into more than MAX_INGEST_BATCH entries; the route maps its
    // error to 413 (the schema 400 for >1000 array elements is unchanged).
    mockIngest.mockRejectedValue(new IngestBatchTooLargeError(MAX_INGEST_BATCH));

    const res = await ingest().send({ logs: ["[...parsed into too many entries...]"] });

    expect(res.status).toBe(413);
    expect(res.body.error).toContain(String(MAX_INGEST_BATCH));
  });
});

// The shared error answer of both ingest routes: the cap stays 413, an unknown
// source is 404, a batch whose content ClickHouse rejects is 400 (no
// Retry-After, never retried by a forwarder), and every other failure
// (Postgres or ClickHouse or their drivers, on the key lookup or during the
// ingest) is a logged 503 with a Retry-After and a fixed text, so a shipper
// retries the batch. A 500 would not be retried by the shipped Fluentd
// configuration, which retries only 429 and 503. The 5 s Retry-After value is
// the contract stated in docs/api.md.
describe("ingest failure answers, shared by both routes", () => {
  const routes: Array<[string, () => supertest.Test]> = [
    ["/ingest/:sourceId", () => app.post("/api/v1/ingest/src-1").set("X-API-Key", "lf_key").send({ logs: ["x"] })],
    [
      "/ingest/:sourceId/raw",
      () =>
        app
          .post("/api/v1/ingest/src-1/raw")
          .set("X-API-Key", "lf_key")
          .set("Content-Type", "text/plain")
          .send("line"),
    ],
  ];
  const unavailable = { error: "Ingest is temporarily unavailable, try again later" };
  const contentRejected = {
    error: "The batch content cannot be stored and must not be resent unchanged",
  };

  it.each(routes)("%s: a storage failure during the ingest answers 503 with Retry-After, no driver text in the body, and is logged", async (_label, send) => {
    const failure = new Error("clickhouse connect ECONNREFUSED 10.0.0.5:8123");
    mockIngest.mockRejectedValue(failure);

    const res = await send();

    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
    expect(res.body).toEqual(unavailable);
    expect(mockLog.error).toHaveBeenCalledOnce();
    expect(mockLog.error.mock.calls[0][0]).toEqual({ err: failure });
  });

  it.each(routes)("%s: a database failure while the API key is looked up answers the same 503, before any ingest, and is logged", async (_label, send) => {
    const failure = new Error("postgres connect ECONNREFUSED 10.0.0.6:5432");
    db.logSource.findUnique.mockRejectedValue(failure);

    const res = await send();

    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
    expect(res.body).toEqual(unavailable);
    expect(mockLog.error).toHaveBeenCalledOnce();
    expect(mockLog.error.mock.calls[0][0]).toEqual({ err: failure });
    expect(mockIngest).not.toHaveBeenCalled();
  });

  it.each(routes)("%s: content ClickHouse rejects answers 400 with a fixed text, no Retry-After, and logs only code and type", async (_label, send) => {
    mockIngest.mockRejectedValue(new IngestContentRejectedError("27", "TYPE_MISMATCH"));

    const res = await send();

    expect(res.status).toBe(400);
    expect(res.body).toEqual(contentRejected);
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(mockLog.error).not.toHaveBeenCalled();
    // Only the class, code and type are logged; the server message (which
    // quotes the rejected row) and the original error object never reach it,
    // so the logged record is exactly these three fields.
    expect(mockLog.warn).toHaveBeenCalledOnce();
    expect(mockLog.warn.mock.calls[0][0]).toEqual({
      errorName: "IngestContentRejectedError",
      code: "27",
      type: "TYPE_MISMATCH",
    });
  });

  it.each(routes)("%s: an unknown source still answers 404 with its message, not the 503 text", async (_label, send) => {
    mockIngest.mockRejectedValue(new SourceNotFoundError());

    const res = await send();

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Source not found" });
    expect(res.headers["retry-after"]).toBeUndefined();
  });

  it.each(routes)("%s: a key of another source keeps 403, not the 503", async (_label, send) => {
    db.logSource.findUnique.mockResolvedValue({ id: "src-2", teamId: "t1", name: "other", apiKey: "lf_key" });

    const res = await send();

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "API key does not match source" });
    expect(mockIngest).not.toHaveBeenCalled();
  });
});

describe("incident actions reject transitions the current status does not allow", () => {
  function arrange(status: string) {
    db.alertIncident.findUnique.mockResolvedValue({ rule: { teamId: "t1" } });
    db.alertIncident.findFirst.mockResolvedValue({ id: "inc-1", status });
    db.alertIncident.update.mockResolvedValue({ id: "inc-1", status: "UPDATED" });
    db.incidentEvent.create.mockResolvedValue({ id: "ev-1" });
  }
  const post = (action: string) => app.post(`/api/v1/alerts/incidents/inc-1/${action}`).set(auth).send({});

  it.each([
    ["acknowledge", "RESOLVED"],
    ["acknowledge", "ACKNOWLEDGED"],
    ["resolve", "RESOLVED"],
    ["reopen", "OPEN"],
  ])("%s on a %s incident answers 409 with the reason and writes nothing", async (action, status) => {
    arrange(status);

    const res = await post(action);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain(`Cannot ${action} an incident that is ${status}`);
    expect(db.alertIncident.update).not.toHaveBeenCalled();
    expect(db.incidentEvent.create).not.toHaveBeenCalled();
  });

  it.each([
    ["acknowledge", "OPEN"],
    ["resolve", "OPEN"],
    ["resolve", "ACKNOWLEDGED"],
    ["reopen", "RESOLVED"],
    ["reopen", "ACKNOWLEDGED"],
  ])("%s on a %s incident succeeds", async (action, status) => {
    arrange(status);

    const res = await post(action);

    expect(res.status).toBe(200);
    expect(db.alertIncident.update).toHaveBeenCalledOnce();
    expect(db.incidentEvent.create).toHaveBeenCalledOnce();
  });

  it("answers 409 when the status changed between the check and the write", async () => {
    arrange("OPEN");
    db.$transaction.mockRejectedValue(Object.assign(new Error("Record to update not found."), { code: "P2025" }));

    const res = await post("resolve");

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("changed concurrently");
  });
});

describe("subscriptions: the EMAIL channel is rejected until an email transport exists", () => {
  const emailUnsupported =
    "EMAIL subscriptions are not supported yet because no email transport is configured";

  it.each([
    ["an empty config", {}],
    ["a config key EMAIL does not read", { url: "http://93.184.216.34/hook" }],
  ] as const)(
    "POST /subscriptions with channel EMAIL and %s answers 400 naming the channel, nothing is created",
    async (_label, config) => {
      const res = await app
        .post("/api/v1/subscriptions")
        .set(auth)
        .send({ teamId: "t1", channel: "EMAIL", config });

      // The channel is the field that has to be fixed first, so the answer is
      // the flatten object naming it even when the config breaks a rule too.
      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.channel).toEqual([expect.stringContaining(emailUnsupported)]);
      expect(db.alertSubscription.create).not.toHaveBeenCalled();
    },
  );

  it("PUT /subscriptions/:id switching the channel to EMAIL answers 400, nothing is updated", async () => {
    const res = await app.put("/api/v1/subscriptions/sub-1").set(auth).send({ channel: "EMAIL" });

    expect(res.status).toBe(400);
    expect(res.body.error.fieldErrors.channel).toEqual([expect.stringContaining("EMAIL subscriptions are not supported yet")]);
    expect(db.alertSubscription.findFirst).not.toHaveBeenCalled();
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("PUT /subscriptions/:id without a channel still updates an existing EMAIL subscription", async () => {
    const readAt = new Date("2026-03-23T00:00:00.000Z");
    db.alertSubscription.findFirst
      .mockResolvedValueOnce({ channel: "EMAIL", config: {}, updatedAt: readAt })
      .mockResolvedValueOnce({ id: "sub-1", channel: "EMAIL", enabled: false });
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await app.put("/api/v1/subscriptions/sub-1").set(auth).send({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body.subscription.channel).toBe("EMAIL");
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
  });

  it.each(["WEBHOOK", "SLACK", "MSTEAMS"])("POST /subscriptions with %s is accepted", async (channel) => {
    db.alertSubscription.create.mockResolvedValue({ id: "sub-2", channel });

    const res = await app.post("/api/v1/subscriptions").set(auth).send({ teamId: "t1", channel, config: {} });

    expect(res.status).toBe(201);
    expect(db.alertSubscription.create).toHaveBeenCalledOnce();
  });
});

describe("POST /subscriptions: ruleId must belong to the body's team", () => {
  const body = { teamId: "t1", ruleId: "rule-1", channel: "WEBHOOK", config: {} };

  it("creates a subscription for a rule of the same team, looked up scoped to that team", async () => {
    db.alertRule.findFirst.mockResolvedValue({ id: "rule-1" });
    db.alertSubscription.create.mockResolvedValue({ id: "sub-3", ruleId: "rule-1" });

    const res = await app.post("/api/v1/subscriptions").set(auth).send(body);

    expect(res.status).toBe(201);
    expect(db.alertRule.findFirst).toHaveBeenCalledWith({
      where: { id: "rule-1", teamId: "t1" },
      select: { id: true },
    });
    expect(db.alertSubscription.create).toHaveBeenCalledOnce();
  });

  it("answers 404 for a rule of another team (the scoped lookup finds nothing), nothing is created", async () => {
    db.alertRule.findFirst.mockResolvedValue(null);

    const res = await app.post("/api/v1/subscriptions").set(auth).send(body);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Alert rule not found" });
    expect(db.alertSubscription.create).not.toHaveBeenCalled();
  });

  it("answers the same 404 body for a nonexistent rule as for a foreign one", async () => {
    db.alertRule.findFirst.mockResolvedValue(null);
    const foreign = await app.post("/api/v1/subscriptions").set(auth).send(body);
    const missing = await app
      .post("/api/v1/subscriptions")
      .set(auth)
      .send({ ...body, ruleId: "does-not-exist" });

    expect(missing.status).toBe(foreign.status);
    expect(missing.body).toEqual(foreign.body);
  });

  it("answers 403 to a non-member of the body's team before any rule lookup", async () => {
    db.teamMember.findUnique.mockResolvedValue(null);

    const res = await app.post("/api/v1/subscriptions").set(auth).send({ ...body, teamId: "other-team" });

    expect(res.status).toBe(403);
    expect(db.alertRule.findFirst).not.toHaveBeenCalled();
    expect(db.alertSubscription.create).not.toHaveBeenCalled();
  });

  it("does not look up a rule for a team-wide subscription without ruleId", async () => {
    db.alertSubscription.create.mockResolvedValue({ id: "sub-4" });

    const res = await app.post("/api/v1/subscriptions").set(auth).send({ teamId: "t1", channel: "WEBHOOK", config: {} });

    expect(res.status).toBe(201);
    expect(db.alertRule.findFirst).not.toHaveBeenCalled();
  });
});

describe("POST /subscriptions: the webhook URL check runs after the membership check", () => {
  const body = (config: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    teamId: "t1",
    channel: "WEBHOOK",
    config,
    ...extra,
  });

  it("a non-member with a blocked IP literal gets 403, not the URL verdict", async () => {
    db.teamMember.findUnique.mockResolvedValue(null);

    const res = await app.post("/api/v1/subscriptions").set(auth).send(body({ url: "http://10.0.0.1/hook" }));

    expect(res.status).toBe(403);
    expect(db.teamMember.findUnique).toHaveBeenCalled();
    expect(db.alertSubscription.create).not.toHaveBeenCalled();
  });

  it("a non-member with a host name gets 403 and no DNS lookup happens", async () => {
    db.teamMember.findUnique.mockResolvedValue(null);

    const res = await app.post("/api/v1/subscriptions").set(auth).send(body({ url: "https://probe.example.invalid/hook" }));

    expect(res.status).toBe(403);
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it("a member with a blocked URL still gets 400 with the guard message, nothing is created", async () => {
    const res = await app.post("/api/v1/subscriptions").set(auth).send(body({ url: "http://10.0.0.1/hook" }));

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Webhook host resolves to a blocked address range");
    expect(db.alertSubscription.create).not.toHaveBeenCalled();
  });

  it("a member with a host name is resolved once (the lookup runs after membership)", async () => {
    db.alertSubscription.create.mockResolvedValue({ id: "sub-9", channel: "WEBHOOK" });

    const res = await app.post("/api/v1/subscriptions").set(auth).send(body({ url: "https://hooks.example.com/x" }));

    expect(res.status).toBe(201);
    expect(mockLookup).toHaveBeenCalledOnce();
  });
});

const READ_AT = new Date("2026-03-23T00:00:00.000Z");

describe("PUT /subscriptions/:id: the webhook URL is checked against the channel and config that will be stored", () => {
  const put = (body: Record<string, unknown>) => app.put("/api/v1/subscriptions/sub-1").set(auth).send(body);
  const stored = (channel: string, config: Record<string, unknown>) => ({
    channel,
    config,
    updatedAt: READ_AT,
  });

  it("a caller who does not own the row gets 404 before any URL check or DNS lookup", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(null);

    const res = await put({ config: { url: "https://probe.example.invalid/hook" } });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Subscription not found");
    expect(db.alertSubscription.findFirst).toHaveBeenCalledWith({
      where: { id: "sub-1", userId: "user-1" },
      select: { channel: true, config: true, updatedAt: true },
    });
    expect(mockLookup).not.toHaveBeenCalled();
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("a config-only body with a blocked URL on an own WEBHOOK row is checked under the stored channel: 400", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(
      stored("WEBHOOK", { url: "https://hooks.example.com/x" }),
    );

    const res = await put({ config: { url: "http://10.0.0.1/hook" } });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Webhook host resolves to a blocked address range");
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("a config-only body with a public IP literal on an own WEBHOOK row is accepted", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(
      stored("WEBHOOK", { url: "https://hooks.example.com/x" }),
    );
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await put({ config: { url: "http://93.184.216.34/hook" } });

    expect(res.status).toBe(200);
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
  });

  it("a channel-only switch to SLACK with an empty stored config is accepted (no key to check)", async () => {
    // Was: a stored WEBHOOK url next to the switch, which passed because SLACK
    // never reads that key. Now the config that will be stored is checked
    // against the channel that will be stored, so the leftover url is refused;
    // the empty config below has nothing to check, and the new shape rows cover
    // the refusal.
    db.alertSubscription.findFirst.mockResolvedValue(stored("WEBHOOK", {}));
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await put({ channel: "SLACK" });

    expect(res.status).toBe(200);
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
  });

  it("a channel-only switch to SLACK with a blocked stored webhook_url answers 400", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(
      stored("WEBHOOK", { webhook_url: "http://10.0.0.1/hook" }),
    );

    const res = await put({ channel: "SLACK" });

    expect(res.status).toBe(400);
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("a body with both channel and config uses the body channel over the stored one (webhook_url key, not url)", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(
      stored("WEBHOOK", { url: "https://hooks.example.com/x" }),
    );

    const res = await put({ channel: "SLACK", config: { webhook_url: "http://10.0.0.1/hook" } });

    expect(res.status).toBe(400);
    expect(db.alertSubscription.findFirst).toHaveBeenCalledOnce();
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("a body with both channel and config uses the body config over the stored one", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(
      stored("SLACK", { webhook_url: "http://10.0.0.1/hook" }),
    );
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await put({ channel: "SLACK", config: { webhook_url: "http://93.184.216.34/hook" } });

    expect(res.status).toBe(200);
  });

  it("a body without channel or config reads the row for its version, runs no URL check and writes conditionally", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(stored("WEBHOOK", { url: "http://10.0.0.1/hook" }));
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await put({ enabled: false });

    // The stored URL is blocked, but this body does not touch it: it is not checked.
    expect(res.status).toBe(200);
    expect(mockLookup).not.toHaveBeenCalled();
    expect(db.alertSubscription.findFirst).toHaveBeenCalledWith({
      where: { id: "sub-1", userId: "user-1" },
      select: { channel: true, config: true, updatedAt: true },
    });
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
  });

  it("a body that repeats the stored channel is still URL-checked (only the shape check is change-only)", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(stored("WEBHOOK", { url: "http://10.0.0.1/hook" }));

    const res = await put({ channel: "WEBHOOK", enabled: false });

    // The URL check keeps the rule it had before the shape rules: a body that
    // names a channel is validated with the config that stays, changed channel
    // or not.
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Webhook host resolves to a blocked address range");
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("a config change on a stored EMAIL row without a channel has no URL key and is not checked", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(stored("EMAIL", {}));
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    // `email` is the EMAIL channel's own key, so the config is accepted and no
    // URL is resolved for it.
    const res = await put({ config: { email: "a@example.com" } });

    expect(res.status).toBe(200);
    expect(mockLookup).not.toHaveBeenCalled();
  });
});

describe("PUT /subscriptions/:id: the write is conditional on the version that was read", () => {
  const put = (body: Record<string, unknown>) => app.put("/api/v1/subscriptions/sub-1").set(auth).send(body);
  const stored = (channel: string, config: Record<string, unknown>) => ({
    channel,
    config,
    updatedAt: READ_AT,
  });
  const readBack = { id: "sub-1", channel: "WEBHOOK", enabled: false, updatedAt: "2026-03-23T00:00:01.000Z" };
  const where = { id: "sub-1", userId: "user-1", updatedAt: READ_AT };

  it("{ enabled: false }: reads, writes on the read updatedAt, answers 200 with the read-back row; three queries", async () => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(stored("WEBHOOK", { url: "https://hooks.example.com/x" }))
      .mockResolvedValueOnce(readBack);
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await put({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ subscription: readBack });
    expect(db.alertSubscription.updateMany).toHaveBeenCalledExactlyOnceWith({
      where,
      data: { enabled: false, updatedAt: expect.any(Date) },
    });
    expect(db.alertSubscription.findFirst).toHaveBeenCalledTimes(2);
    expect(db.alertSubscription.findFirst).toHaveBeenLastCalledWith({
      where: { id: "sub-1", userId: "user-1" },
    });
    expect(db.alertSubscription.update).not.toHaveBeenCalled();
  });

  it("a body with config: validated, then written on the read updatedAt with the config", async () => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(stored("WEBHOOK", { url: "https://hooks.example.com/x" }))
      .mockResolvedValueOnce(readBack);
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await put({ config: { url: "http://93.184.216.34/hook" } });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ subscription: readBack });
    expect(db.alertSubscription.updateMany).toHaveBeenCalledExactlyOnceWith({
      where,
      data: { config: { url: "http://93.184.216.34/hook" }, updatedAt: expect.any(Date) },
    });
  });

  it("a body with channel: validated against the stored config, then written on the read updatedAt with the channel", async () => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(stored("WEBHOOK", { webhook_url: "http://93.184.216.34/hook" }))
      .mockResolvedValueOnce(readBack);
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await put({ channel: "SLACK" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ subscription: readBack });
    expect(db.alertSubscription.updateMany).toHaveBeenCalledExactlyOnceWith({
      where,
      data: { channel: "SLACK", updatedAt: expect.any(Date) },
    });
  });

  it.each([
    ["the clock equals the read version", READ_AT.getTime(), READ_AT.getTime() + 1],
    ["the clock is behind the read version", READ_AT.getTime() - 60_000, READ_AT.getTime() + 1],
    ["the clock is ahead of the read version", READ_AT.getTime() + 60_000, READ_AT.getTime() + 60_000],
  ])("the written updatedAt is strictly later than the read one when %s", async (_label, now, expected) => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(stored("WEBHOOK", { url: "https://hooks.example.com/x" }))
      .mockResolvedValueOnce(readBack);
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    let res;
    try {
      res = await put({ enabled: false });
    } finally {
      nowSpy.mockRestore();
    }

    expect(res.status).toBe(200);
    const written = db.alertSubscription.updateMany.mock.calls[0][0].data.updatedAt as Date;
    expect(written.getTime()).toBeGreaterThan(READ_AT.getTime());
    expect(written.getTime()).toBe(expected);
  });

  it("count 0 and the row still exists: 409 naming the reload, and no further write", async () => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(stored("WEBHOOK", { url: "https://hooks.example.com/x" }))
      .mockResolvedValueOnce({
        id: "sub-1",
        channel: "WEBHOOK",
        updatedAt: new Date("2026-03-23T00:00:05.000Z"),
      });
    db.alertSubscription.updateMany.mockResolvedValue({ count: 0 });

    const res = await put({ enabled: false });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "Subscription was changed by another request; reload it and try again",
    });
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
    expect(db.alertSubscription.update).not.toHaveBeenCalled();
    expect(db.alertSubscription.findFirst).toHaveBeenCalledTimes(2);
  });

  it("count 0 and the row is gone: 404 Subscription not found, not 409", async () => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(stored("WEBHOOK", { url: "https://hooks.example.com/x" }))
      .mockResolvedValueOnce(null);
    db.alertSubscription.updateMany.mockResolvedValue({ count: 0 });

    const res = await put({ enabled: false });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Subscription not found" });
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
  });

  it("count 1 and the row is gone at the read-back: 404 Subscription not found", async () => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(stored("WEBHOOK", { url: "https://hooks.example.com/x" }))
      .mockResolvedValueOnce(null);
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const res = await put({ enabled: false });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Subscription not found" });
  });

  it("the row is missing at the first read: 404, no URL check and no write, for a body with and without config", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(null);

    const plain = await put({ enabled: false });
    const withConfig = await put({ config: { url: "https://probe.example.invalid/hook" } });

    expect(plain.status).toBe(404);
    expect(withConfig.status).toBe(404);
    expect(plain.body).toEqual({ error: "Subscription not found" });
    expect(withConfig.body).toEqual(plain.body);
    expect(mockLookup).not.toHaveBeenCalled();
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("a row of another user answers exactly like a missing row and is never written", async () => {
    db.alertSubscription.findFirst.mockImplementation(
      async (args: { where: { id: string; userId: string } }) =>
        args.where.id === "sub-1" && args.where.userId === "user-2"
          ? stored("WEBHOOK", { url: "https://hooks.example.com/x" })
          : null,
    );

    const foreign = await put({ config: { url: "https://hooks.example.com/y" } });
    const missing = await app
      .put("/api/v1/subscriptions/no-such-sub")
      .set(auth)
      .send({ config: { url: "https://hooks.example.com/y" } });

    expect(foreign.status).toBe(404);
    expect(foreign.status).toBe(missing.status);
    expect(foreign.body).toEqual(missing.body);
    expect(db.alertSubscription.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "sub-1", userId: "user-1" } }),
    );
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });
});

describe("PUT /subscriptions/:id: two writers on one row (what the next reader finds stored)", () => {
  const urlA = "https://a.example.com/hook";
  const urlB = "https://b.example.com/hook";

  it("A and B both read the same version: B wins, A gets 409, and the stored row is exactly B's validated combination", async () => {
    const row = {
      id: "sub-1",
      userId: "user-1",
      channel: "WEBHOOK",
      enabled: true,
      config: { url: "https://hooks.example.com/x" } as Record<string, unknown>,
      updatedAt: new Date(READ_AT),
    };
    // Both selects (the version reads) wait for each other, so each request
    // holds the original version before either writes.
    let reads = 0;
    let bothRead!: () => void;
    const bothReadGate = new Promise<void>((resolve) => (bothRead = resolve));
    // A's conditional write is held back until B's write has landed.
    let bWritten!: () => void;
    const bWrittenGate = new Promise<void>((resolve) => (bWritten = resolve));

    db.alertSubscription.findFirst.mockImplementation(
      async (args: { where: { id: string; userId: string }; select?: object }) => {
        if (args.where.id !== row.id || args.where.userId !== row.userId) return null;
        const snapshot = { ...row, config: { ...row.config }, updatedAt: new Date(row.updatedAt) };
        if (args.select) {
          reads += 1;
          if (reads === 2) bothRead();
          await bothReadGate;
        }
        return snapshot;
      },
    );
    db.alertSubscription.updateMany.mockImplementation(
      async (args: {
        where: { id: string; userId: string; updatedAt: Date };
        data: { config?: Record<string, unknown>; updatedAt: Date };
      }) => {
        const isA = args.data.config?.url === urlA;
        if (isA) await bWrittenGate;
        const matches =
          args.where.id === row.id &&
          args.where.userId === row.userId &&
          args.where.updatedAt.getTime() === row.updatedAt.getTime();
        if (!matches) return { count: 0 };
        if (args.data.config) row.config = args.data.config;
        row.updatedAt = args.data.updatedAt;
        if (!isA) bWritten();
        return { count: 1 };
      },
    );

    const put = (url: string) => app.put("/api/v1/subscriptions/sub-1").set(auth).send({ config: { url } });
    const [a, b] = await Promise.all([put(urlA), put(urlB)]);

    expect(b.status).toBe(200);
    expect(b.body.subscription.config).toEqual({ url: urlB });
    expect(a.status).toBe(409);
    expect(a.body).toEqual({ error: "Subscription was changed by another request; reload it and try again" });
    expect(row.config).toEqual({ url: urlB });
    expect(row.updatedAt.getTime()).toBeGreaterThan(READ_AT.getTime());
    expect(db.alertSubscription.updateMany).toHaveBeenCalledTimes(2);

    // After the reload, A's retry reads the new version and goes through.
    const retry = await put(urlA);
    expect(retry.status).toBe(200);
    expect(row.config).toEqual({ url: urlA });
  });
});

// SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM (default 20) bounds how many alert
// subscriptions one user may own in one team. Counted per user AND team with no
// enabled filter, so a disabled row still occupies the quota. At the cap the
// route answers 409 with a string error and creates nothing; a user already
// above it keeps the rows they have (they are still delivered and can still be
// switched, see the rows below) and is only refused new ones.
describe("POST /subscriptions: the per-user per-team cap on the number of subscriptions", () => {
  const create = () =>
    app.post("/api/v1/subscriptions").set(auth).send({ teamId: "t1", channel: "WEBHOOK", config: {} });

  const savedCap = config.subscriptionsMaxPerUserPerTeam;

  beforeEach(() => {
    // SubscriptionService.create reads this key; a config mock without it would
    // compare the count against undefined and never refuse.
    expect(typeof savedCap).toBe("number");
    config.subscriptionsMaxPerUserPerTeam = 2;
    db.alertSubscription.create.mockResolvedValue({ id: "sub-new" });
  });

  afterEach(() => {
    config.subscriptionsMaxPerUserPerTeam = savedCap;
  });

  it.each([
    ["one below the cap", 1, 201],
    ["at the cap", 2, 409],
    ["above the cap (the cap was lowered after they were made)", 5, 409],
  ])("with %s existing subscription of this user in this team the answer is %i", async (_label, existing, status) => {
    db.alertSubscription.count.mockResolvedValue(existing);

    const res = await create();

    expect(res.status).toBe(status);
    if (status === 201) {
      expect(db.alertSubscription.create).toHaveBeenCalledOnce();
      return;
    }
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toContain(String(existing));
    expect(res.body.error).toContain("per-user limit is 2");
    expect(db.alertSubscription.create).not.toHaveBeenCalled();
  });

  it("counts this user's rows of this team only (no enabled filter, no other user, no other team)", async () => {
    db.alertSubscription.count.mockResolvedValue(2);

    await create();

    expect(db.alertSubscription.count).toHaveBeenCalledOnce();
    expect(db.alertSubscription.count).toHaveBeenCalledWith({ where: { userId: "user-1", teamId: "t1" } });
  });
});

// The channel decides which config keys a write may carry and how long their
// values may be: WEBHOOK url (at most 2048 characters) and secret (at most
// 256), SLACK and MSTEAMS webhook_url (at most 2048), EMAIL email. Anything
// else answers 400 with a string error and stores nothing. It is a shape check
// on the write, so it runs before any host name is resolved. The empty object
// stays accepted (covered by the channel rows above).
describe("POST /subscriptions: the config carries only the keys of its channel", () => {
  const post = (channel: string, config: Record<string, unknown>) =>
    app.post("/api/v1/subscriptions").set(auth).send({ teamId: "t1", channel, config });
  const url = (length: number) => `http://93.184.216.34/${"x".repeat(length - 21)}`;

  it("refuses a key the channel does not read, naming the key and the allowed ones", async () => {
    const res = await post("WEBHOOK", { url: url(40), note: "mine" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Unknown subscription config key "note"');
    expect(res.body.error).toContain("allowed keys: url, secret");
    expect(db.alertSubscription.create).not.toHaveBeenCalled();
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it.each([
    ["SLACK", { url: url(40) }],
    ["MSTEAMS", { url: url(40) }],
    ["WEBHOOK", { webhook_url: url(40) }],
    ["SLACK", { secret: "s" }],
  ])("refuses a key another channel reads (%s)", async (channel, config) => {
    const res = await post(channel, config);

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(db.alertSubscription.create).not.toHaveBeenCalled();
  });

  it("refuses a value that is not a string", async () => {
    const res = await post("WEBHOOK", { url: 42 });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('The subscription config key "url" must be a string');
    expect(db.alertSubscription.create).not.toHaveBeenCalled();
  });

  it("refuses a URL of 2049 characters and accepts one of exactly 2048", async () => {
    expect(SUBSCRIPTION_CONFIG_MAX_URL_LENGTH).toBe(2048);
    db.alertSubscription.create.mockResolvedValue({ id: "sub-long" });

    const tooLong = await post("WEBHOOK", { url: url(2049) });
    const atLimit = await post("WEBHOOK", { url: url(2048) });

    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error).toContain('The subscription config key "url" must be at most 2048 characters');
    expect(atLimit.status).toBe(201);
    expect(db.alertSubscription.create).toHaveBeenCalledOnce();
  });

  it("refuses a secret of 257 characters and accepts one of exactly 256", async () => {
    db.alertSubscription.create.mockResolvedValue({ id: "sub-secret" });
    const secret = (length: number) => "s".repeat(length);

    const tooLong = await post("WEBHOOK", { url: url(40), secret: secret(257) });
    const atLimit = await post("WEBHOOK", { url: url(40), secret: secret(256) });

    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error).toBe('The subscription config key "secret" must be at most 256 characters');
    expect(atLimit.status).toBe(201);
    expect(db.alertSubscription.create).toHaveBeenCalledOnce();
  });

  it("answers a config refusal as a string where another field keeps the flatten object", async () => {
    const badKey = await post("WEBHOOK", { urlk: url(40) });
    const badChannel = await post("SMS", { url: url(40) });

    expect(typeof badKey.body.error).toBe("string");
    expect(badChannel.body.error).toHaveProperty("fieldErrors");
  });
});

// A PUT body that carries a config or changes the channel is checked against the
// channel and config that will be stored, next to the URL check that already
// works that way. A body that does neither checks nothing, so a row that carries
// a key its channel does not read, or belongs to a user above the cap, can still
// be enabled and disabled.
describe("PUT /subscriptions/:id: the stored config is checked only when the write touches it", () => {
  const put = (body: Record<string, unknown>) => app.put("/api/v1/subscriptions/sub-1").set(auth).send(body);
  const stored = (channel: string, config: Record<string, unknown>) => ({
    channel,
    config,
    updatedAt: READ_AT,
  });
  const readBack = { id: "sub-1", channel: "WEBHOOK", enabled: false };

  it("a body config with a key the channel does not read answers 400 with a string and writes nothing", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(stored("WEBHOOK", { url: "https://hooks.example.com/x" }));

    const res = await put({ config: { url: "http://93.184.216.34/hook", note: "mine" } });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Unknown subscription config key "note"');
    expect(mockLookup).not.toHaveBeenCalled();
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("a channel-only switch to SLACK that would store a WEBHOOK url answers 400 (url is no SLACK key)", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(stored("WEBHOOK", { url: "http://93.184.216.34/hook" }));

    const res = await put({ channel: "SLACK" });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Unknown subscription config key "url" for channel SLACK');
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("a config-only body with an oversize URL answers 400 before the URL is resolved", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(stored("WEBHOOK", { url: "https://hooks.example.com/x" }));

    const res = await put({ config: { url: `http://93.184.216.34/${"x".repeat(2040)}` } });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('The subscription config key "url" must be at most 2048 characters');
    expect(mockLookup).not.toHaveBeenCalled();
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("an EMAIL row with a config that carries a url key is refused (url is no EMAIL key)", async () => {
    db.alertSubscription.findFirst.mockResolvedValue(stored("EMAIL", { email: "old@example.com" }));

    const res = await put({ config: { url: "http://10.0.0.1/hook" } });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Unknown subscription config key "url" for channel EMAIL');
    expect(mockLookup).not.toHaveBeenCalled();
    expect(db.alertSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("an EMAIL config of 321 characters is refused and one of 320 is written", async () => {
    const email = (length: number) => `${"u".repeat(length - 5)}@e.co`;
    db.alertSubscription.findFirst.mockResolvedValue(stored("EMAIL", { email: "old@example.com" }));
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    const tooLong = await put({ config: { email: email(321) } });
    const atLimit = await put({ config: { email: email(320) } });

    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error).toBe('The subscription config key "email" must be at most 320 characters');
    expect(atLimit.status).toBe(200);
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
  });

  it("a body that repeats the stored channel checks nothing: a legacy row stays switchable", async () => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(
        stored("WEBHOOK", { url: "http://93.184.216.34/x", note: "legacy", secret: "s".repeat(400) }),
      )
      .mockResolvedValueOnce(readBack);
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });

    // A UI that sends the channel it shows along with its switch says nothing
    // new, so the stored config (an extra key, an over-long secret) is not
    // held against a rule it was written before, exactly as with a body that
    // names no channel.
    const res = await put({ channel: "WEBHOOK", enabled: false });

    expect(res.status).toBe(200);
    expect(res.body.subscription).toEqual(readBack);
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
  });

  it("a row above the cap whose config carries an extra key can still be switched off", async () => {
    db.alertSubscription.findFirst
      .mockResolvedValueOnce(stored("WEBHOOK", { url: "https://hooks.example.com/x", note: "legacy" }))
      .mockResolvedValueOnce(readBack);
    db.alertSubscription.updateMany.mockResolvedValue({ count: 1 });
    db.alertSubscription.count.mockResolvedValue(99);

    const res = await put({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body.subscription).toEqual(readBack);
    // Neither the cap nor the config of an untouched row is consulted.
    expect(db.alertSubscription.count).not.toHaveBeenCalled();
    expect(db.alertSubscription.updateMany).toHaveBeenCalledOnce();
  });
});
