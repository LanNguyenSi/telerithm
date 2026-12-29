import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";
import { hashPassword } from "../../src/utils/password.js";
import { describeUnhandledError } from "../../src/utils/error-log.js";
import { ChannelConfigError, ChannelHttpError } from "../../src/services/notification/channels/errors.js";

// Hoisted so the vi.mock factory below (itself hoisted above imports) can
// close over it; reset/re-seeded like every other mock in beforeEach.
const { mockDispatch, mockDispatchToSubscription, childLog } = vi.hoisted(() => ({
  mockDispatch: vi.fn(),
  mockDispatchToSubscription: vi.fn(),
  // One shared child logger, so a test can assert what a route logged.
  childLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Mock external dependencies before importing app
vi.mock("../../src/services/notification/notification-dispatcher.js", () => ({
  // Class form so vi.resetAllMocks() in beforeEach (which strips vi.fn()
  // implementations) cannot drop the instance bindings.
  NotificationDispatcher: class {
    dispatch = mockDispatch;
    dispatchToSubscription = mockDispatchToSubscription;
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
    // Short window + small limit so the rate-limit tests below don't need
    // multi-second waits; this is a module-level singleton (captured once
    // when router.ts is imported in beforeAll), so it applies for the
    // whole file's run, not just the rate-limit describe block. Only the
    // "POST /api/v1/subscriptions/:id/test: rate limiting" tests exercise
    // it deliberately; the two pre-existing subscription-test-route tests
    // make 2 calls total with the "sess_admin" token, under this limit of 3.
    notificationTestRateLimitWindowMs: 200,
    notificationTestRateLimitMax: 3,
    streamTicketRateLimitWindowMs: 60_000,
    streamTicketRateLimitMax: 1000,
    // Loose on purpose: the few natural-query requests this file makes as
    // one user must never trip the natural-query limiter. The limiter's
    // own behaviour is pinned in tests/integration/natural-query-limit.test.ts.
    naturalQueryRateLimitWindowMs: 60_000,
    naturalQueryRateLimitMax: 1000,
    // Per-team cap on POST /alerts/rules (config.alertRulesMaxPerTeam); the
    // cap tests below lower it. Default mirrors the config default of 100.
    alertRulesMaxPerTeam: 100,
    subscriptionsMaxPerUserPerTeam: 20,
    // Cap checked by IssueService.trackErrors; the key must be present so
    // a mocked config never compares against undefined. Default mirrors the
    // config default.
    issuesMaxPerTeam: 10000,
    // GET /metrics and the /health checks detail gate on this; unset means
    // "endpoint disabled / status-only body". Tests set it per case.
    metricsToken: undefined as string | undefined,
  },
}));

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  createChildLogger: () => childLog,
}));

vi.mock("../../src/repositories/prisma.js", () => {
  const mockPrisma = {
    $queryRaw: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
    $connect: vi.fn(),
    $disconnect: vi.fn(),
    user: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    session: {
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    team: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    teamMember: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
    },
    logSource: {
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
    },
    logView: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
    alertRule: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    alertIncident: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    incidentEvent: {
      create: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
    },
    $transaction: vi.fn(),
    maintenanceWindow: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
    },
    issue: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      update: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
      upsert: vi.fn(),
    },
    teamInvite: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    alertSubscription: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
  };
  return {
    prisma: mockPrisma,
    connectDatabase: vi.fn(),
    disconnectDatabase: vi.fn(),
  };
});

vi.mock("../../src/repositories/clickhouse.js", () => ({
  clickhouse: {
    ping: vi.fn().mockResolvedValue({ success: true }),
    query: vi.fn(),
    insert: vi.fn(),
    close: vi.fn(),
  },
  connectClickHouse: vi.fn(),
  disconnectClickHouse: vi.fn(),
}));

vi.mock("../../src/repositories/redis.js", () => ({
  redis: {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn(),
    getdel: vi.fn().mockResolvedValue(null),
    keys: vi.fn().mockResolvedValue([]),
    del: vi.fn(),
    ping: vi.fn().mockResolvedValue("PONG"),
    connect: vi.fn(),
    quit: vi.fn(),
    on: vi.fn(),
  },
  connectRedis: vi.fn(),
  disconnectRedis: vi.fn(),
}));

import { config } from "../../src/config/index.js";
import { clickhouse } from "../../src/repositories/clickhouse.js";
import { prisma } from "../../src/repositories/prisma.js";
import { redis } from "../../src/repositories/redis.js";
import { hashValue } from "../../src/utils/id.js";
import { QueryService } from "../../src/services/query/query-service.js";
// Test seams of the /health dependency-check cache (router.ts): the cache must
// not carry a result across tests, and the TTL test swaps the clock instead of
// waiting the 5 s of real time.
import { getHealthChecks, resetHealthCache, setHealthClock } from "../../src/api/rest/router.js";

let app: supertest.Agent;
let server: Server;

const mockedConfig = config;
// A METRICS_TOKEN for the token-gated tests (GET /metrics, the /health checks
// detail). The real config schema demands at least 32 characters when set.
const METRICS_TEST_TOKEN = "test-metrics-token-0123456789abcdef";
const mockedPrisma = prisma as typeof prisma & {
  $queryRaw: ReturnType<typeof vi.fn>;
  user: {
    findUnique: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
  };
  session: {
    findUnique: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  team: {
    create: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    findUniqueOrThrow: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
  };
  teamMember: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  logSource: {
    findUnique: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
  };
  logView: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  alertRule: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  alertIncident: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  incidentEvent: {
    create: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
  maintenanceWindow: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  issue: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
  };
  teamInvite: {
    create: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  alertSubscription: {
    findMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
};
const mockedClickhouse = clickhouse as typeof clickhouse & {
  query: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
};
const mockedRedis = redis as typeof redis & {
  get: ReturnType<typeof vi.fn>;
  getdel: ReturnType<typeof vi.fn>;
  keys: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
};

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    email: "user@test.com",
    passwordHash: "hashed-password",
    name: "Test User",
    role: "USER",
    status: "ACTIVE",
    createdAt: new Date("2026-03-23T00:00:00.000Z"),
    ...overrides,
  };
}

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "session-1",
    userId: "admin-1",
    tokenHash: hashValue("sess_admin"),
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    user: { status: "ACTIVE" },
    ...overrides,
  };
}

function makeClickhouseResult<T>(rows: T[]) {
  return {
    json: vi.fn().mockResolvedValue(rows),
  };
}

// The suite-wide `app` shares its global limiter's one 200-per-minute bucket
// across the whole file and the suite already runs close to that budget. A
// describe that adds its own burst of requests (the /health cache rounds, the
// paging-limit probes) builds its own app instead: one createApp() call is one
// limiter instance is one bucket. Same pattern as appWithTrust below; the
// caller closes the server in its afterAll.
async function listenOwnApp(): Promise<{ agent: supertest.Agent; server: Server }> {
  const { createApp } = await import("../../src/app.js");
  const server = await new Promise<Server>((resolve, reject) => {
    const s = createApp().listen(0);
    s.once("listening", () => resolve(s));
    s.once("error", reject);
  });
  return { agent: supertest(server), server };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

beforeAll(async () => {
  const { createApp } = await import("../../src/app.js");
  // Bind ONE real listening server for the whole suite instead of handing
  // supertest the bare Express app. supertest(app) with a plain handler
  // function creates a brand-new http.Server + listen(0) + close() for
  // *every single request* (node_modules/supertest/lib/test.js: the Test
  // constructor wraps a function app in http.createServer, serverAddress
  // then calls `this._server = app.listen(0)` because that fresh server's
  // address() is still null, and Test#end closes that server again once
  // the response is read). With ~120+ requests in this file, that's 120+
  // ephemeral listen/close cycles. Under CPU load (slower event loop, more
  // time between the old ephemeral server's close and the new one's listen),
  // this widens the window in which the OS can hand the next listen(0) call
  // a just-freed port while a stray byte from the previous connection is
  // still in flight; the next client socket's HTTP parser then chokes on
  // whatever arrives first ("Parse Error: Expected HTTP/, RTSP/ or ICE/").
  // Binding a single persistent server up front (mirroring how
  // src/server.ts starts the app in production) removes the per-request
  // listen/close churn entirely: supertest sees an already-listening server
  // (`app.address()` is truthy) and skips its own listen/close cycle, so
  // every request in the suite reuses the same one bind() for its whole
  // lifetime instead of racing a fresh one in and out on every call.
  server = await new Promise<Server>((resolve, reject) => {
    const s = createApp().listen(0);
    s.once("listening", () => resolve(s));
    s.once("error", reject);
  });
  app = supertest(server);
});

afterAll(async () => {
  // If beforeAll failed before `server` was assigned, the setup error is the
  // real signal; don't mask it with a secondary TypeError from close().
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  // resetAllMocks (not clearAllMocks) so mockResolvedValueOnce queues are drained
  // between tests, not just call history. clearAllMocks leaves once-queues intact,
  // which would let an unconsumed mockResolvedValueOnce leak into the next test.
  // Because reset also drops implementations, every default the suite relies on is
  // re-seeded below: this block is the authoritative source for mock defaults (the
  // vi.mock factories above only establish the shape for module-load safety).
  vi.resetAllMocks();

  // The /health cache is module state; drop it (and any swapped clock) so a
  // test's dependency-check result never leaks into the next test.
  resetHealthCache();
  mockedConfig.multiTenant = false;
  mockedConfig.registrationMode = "approval";
  mockedConfig.adminEmail = "admin@test.com";
  mockedConfig.maxPageSize = 500;
  mockedConfig.maxLookbackMs = 7 * 24 * 60 * 60 * 1000;
  mockedConfig.maxSyncRuntimeMs = 1500;
  mockedConfig.metricsToken = undefined;
  mockedConfig.alertRulesMaxPerTeam = 100;

  mockedClickhouse.ping.mockResolvedValue({ success: true });

  mockedRedis.get.mockResolvedValue(null);
  mockedRedis.keys.mockResolvedValue([]);
  mockedRedis.ping.mockResolvedValue("PONG");

  mockedPrisma.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
  mockedPrisma.user.findUnique.mockResolvedValue(null);
  mockedPrisma.user.create.mockResolvedValue(makeUser());
  mockedPrisma.user.update.mockResolvedValue(makeUser());
  mockedPrisma.user.findMany.mockResolvedValue([]);
  mockedPrisma.user.count.mockResolvedValue(0);
  mockedPrisma.session.findUnique.mockResolvedValue(null);
  mockedPrisma.session.create.mockResolvedValue({ id: "session-1" });
  mockedPrisma.team.findUnique.mockResolvedValue({
    id: "team-default",
    name: "Default",
    slug: "default",
    createdAt: new Date("2026-03-23T00:00:00.000Z"),
  });
  mockedPrisma.team.create.mockResolvedValue({
    id: "team-default",
    name: "Default",
    slug: "default",
    createdAt: new Date("2026-03-23T00:00:00.000Z"),
  });
  mockedPrisma.team.findMany.mockResolvedValue([]);
  mockedPrisma.team.count.mockResolvedValue(0);
  mockedPrisma.teamMember.findUnique.mockResolvedValue(null);
  mockedPrisma.teamMember.findFirst.mockResolvedValue(null);
  mockedPrisma.teamMember.findMany.mockResolvedValue([]);
  mockedPrisma.teamMember.upsert.mockResolvedValue({
    id: "member-1",
    teamId: "team-default",
    userId: "user-1",
    role: "MEMBER",
    joinedAt: new Date("2026-03-23T00:00:00.000Z"),
  });
  mockedPrisma.teamMember.create.mockResolvedValue({
    id: "member-1",
    teamId: "team-1",
    userId: "user-2",
    role: "MEMBER",
    joinedAt: new Date("2026-03-23T00:00:00.000Z"),
  });
  mockedPrisma.logSource.findMany.mockResolvedValue([]);
  mockedPrisma.logSource.count.mockResolvedValue(0);
  mockedPrisma.logView.findMany.mockResolvedValue([]);
  mockedPrisma.teamInvite.findMany.mockResolvedValue([]);
  mockedPrisma.teamInvite.findUnique.mockResolvedValue(null);
  mockedPrisma.alertIncident.findUnique.mockResolvedValue(null);
  mockedPrisma.alertIncident.findFirst.mockResolvedValue(null);
  mockedPrisma.incidentEvent.findMany.mockResolvedValue([]);
  mockedPrisma.$transaction.mockImplementation(async (ops: Array<Promise<unknown>>) => Promise.all(ops));
  mockedPrisma.logView.updateMany.mockResolvedValue({ count: 0 });
  mockedPrisma.alertRule.findMany.mockResolvedValue([]);
  mockedPrisma.alertRule.findUnique.mockResolvedValue(null);
  mockedPrisma.alertRule.count.mockResolvedValue(0);
  mockedPrisma.maintenanceWindow.findUnique.mockResolvedValue(null);
  mockedPrisma.maintenanceWindow.findFirst.mockResolvedValue(null);
  mockedPrisma.alertIncident.findMany.mockResolvedValue([]);
  mockedPrisma.issue.findMany.mockResolvedValue([]);
  mockedPrisma.issue.count.mockResolvedValue(0);
  mockedPrisma.alertSubscription.findMany.mockResolvedValue([]);
  mockedPrisma.alertSubscription.findFirst.mockResolvedValue(null);
  mockedPrisma.alertSubscription.deleteMany.mockResolvedValue({ count: 0 });
  mockDispatch.mockResolvedValue(undefined);
  mockDispatchToSubscription.mockResolvedValue(undefined);
});

describe("API Routes", () => {
  describe("GET /api/v1/health", () => {
    it("answers 200 with the top-level status only, unauthenticated", async () => {
      const res = await app.get("/api/v1/health");
      expect(res.status).toBe(200);
      // The body must not name the individual dependencies without a token.
      expect(res.body).toEqual({ status: "ok" });
    });

    it("includes the per-dependency checks with a valid METRICS_TOKEN bearer token", async () => {
      mockedConfig.metricsToken = METRICS_TEST_TOKEN;
      const res = await app.get("/api/v1/health").set("Authorization", `Bearer ${METRICS_TEST_TOKEN}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ok");
      expect(res.body.checks).toEqual({ postgres: "ok", clickhouse: "ok", redis: "ok" });
    });

    it("answers 503 with the degraded status only, unauthenticated, when a dependency is down", async () => {
      mockedPrisma.$queryRaw.mockRejectedValueOnce(new Error("postgres unavailable"));
      const res = await app.get("/api/v1/health");
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: "degraded" });
    });

    it("names the failed dependency in checks with a valid METRICS_TOKEN when degraded", async () => {
      mockedConfig.metricsToken = METRICS_TEST_TOKEN;
      mockedPrisma.$queryRaw.mockRejectedValueOnce(new Error("postgres unavailable"));
      const res = await app
        .get("/api/v1/health")
        .set("Authorization", `Bearer ${METRICS_TEST_TOKEN}`);
      expect(res.status).toBe(503);
      expect(res.body.status).toBe("degraded");
      expect(res.body.checks).toEqual({ postgres: "error", clickhouse: "ok", redis: "ok" });
    });

    it("answers 200 with no checks for a wrong bearer token (same status code, no detail)", async () => {
      mockedConfig.metricsToken = METRICS_TEST_TOKEN;
      const res = await app.get("/api/v1/health").set("Authorization", "Bearer wrong-token-value");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: "ok" });
    });

    describe("dependency checks cached for 5 s", () => {
      let own: supertest.Agent;
      let ownServer: Server;

      beforeAll(async () => {
        ({ agent: own, server: ownServer } = await listenOwnApp());
      });

      afterAll(async () => {
        await closeServer(ownServer);
      });

      it("runs the three dependency pings once for two requests inside the TTL", async () => {
        const first = await own.get("/api/v1/health");
        const second = await own.get("/api/v1/health");

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(1);
        expect(mockedClickhouse.ping).toHaveBeenCalledTimes(1);
        expect(mockedRedis.ping).toHaveBeenCalledTimes(1);
      });

      it("runs the pings again after the TTL has passed", async () => {
        await own.get("/api/v1/health");
        const checkedAt = Date.now();
        setHealthClock(() => checkedAt + 5000);
        const res = await own.get("/api/v1/health");

        expect(res.status).toBe(200);
        expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(2);
        expect(mockedClickhouse.ping).toHaveBeenCalledTimes(2);
        expect(mockedRedis.ping).toHaveBeenCalledTimes(2);
      });

      it("shares one check run between concurrent requests", async () => {
        let releasePing!: () => void;
        const gated = new Promise<{ success: boolean }>((resolve) => {
          releasePing = () => resolve({ success: true });
        });
        mockedClickhouse.ping.mockImplementation(() => gated);

        // Call the route's own entry point (getHealthChecks, exported as a
        // test seam) twice back to back, synchronously, while the run is
        // gated on the clickhouse ping: the overlap is provable, no HTTP
        // round trip can let the first run finish and fill the cache in
        // between. A caller that started its own round would ping postgres
        // again right here, synchronously, while the gate is still closed.
        const first = getHealthChecks();
        const second = getHealthChecks();
        expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(1);

        releasePing();
        const [a, b] = await Promise.all([first, second]);

        expect(a).toEqual({ postgres: "ok", clickhouse: "ok", redis: "ok" });
        expect(b).toBe(a);
        expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(1);
        expect(mockedClickhouse.ping).toHaveBeenCalledTimes(1);
        expect(mockedRedis.ping).toHaveBeenCalledTimes(1);
      });

      it("caches a degraded dependency as 503 for at most the TTL, then re-checks", async () => {
        // One rejection: the check run marks postgres down; every later run
        // of the same mocks succeeds, so a fresh run would answer 200.
        mockedPrisma.$queryRaw.mockRejectedValueOnce(new Error("postgres unavailable"));

        const degraded = await own.get("/api/v1/health");
        expect(degraded.status).toBe(503);
        expect(degraded.body).toEqual({ status: "degraded" });

        // Still inside the TTL: the status code follows the cached result.
        const cached = await own.get("/api/v1/health");
        expect(cached.status).toBe(503);
        expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(1);

        // Past the TTL the route runs the pings again and recovers.
        const checkedAt = Date.now();
        setHealthClock(() => checkedAt + 5000);
        const recovered = await own.get("/api/v1/health");
        expect(recovered.status).toBe(200);
        expect(recovered.body).toEqual({ status: "ok" });
        expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(2);
      });

      it("gives the METRICS_TOKEN caller the checks of the same cached run", async () => {
        mockedConfig.metricsToken = METRICS_TEST_TOKEN;
        const res = await own.get("/api/v1/health").set("Authorization", `Bearer ${METRICS_TEST_TOKEN}`);
        expect(res.body.checks).toEqual({ postgres: "ok", clickhouse: "ok", redis: "ok" });

        const second = await own.get("/api/v1/health").set("Authorization", `Bearer ${METRICS_TEST_TOKEN}`);
        expect(second.body.checks).toEqual({ postgres: "ok", clickhouse: "ok", redis: "ok" });
        expect(mockedClickhouse.ping).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("POST /api/v1/auth/register", () => {
    it("rejects invalid email", async () => {
      const res = await app
        .post("/api/v1/auth/register")
        .send({ email: "bad", password: "123456", name: "Test" });
      expect(res.status).toBe(400);
    });

    it("rejects short password", async () => {
      const res = await app
        .post("/api/v1/auth/register")
        .send({ email: "test@test.com", password: "123", name: "Test" });
      expect(res.status).toBe(400);
    });

    it("rejects missing fields", async () => {
      const res = await app.post("/api/v1/auth/register").send({});
      expect(res.status).toBe(400);
      expect(res.body).toHaveProperty("error");
    });

    it("creates an active user and assigns the default team in open mode", async () => {
      mockedConfig.registrationMode = "open";
      mockedConfig.adminEmail = undefined;
      mockedPrisma.user.create.mockResolvedValueOnce(makeUser());

      const res = await app
        .post("/api/v1/auth/register")
        .send({ email: "user@test.com", password: "123456", name: "Test User" });

      expect(res.status).toBe(201);
      expect(res.body).toHaveProperty("token");
      expect(res.body.token).toMatch(/^sess_[0-9a-f]{24}$/);
      const written = mockedPrisma.session.create.mock.calls[0][0].data;
      expect(written.tokenHash).toBe(hashValue(res.body.token));
      expect(Object.values(written)).not.toContain(res.body.token);
      expect(res.body.user.status).toBe("ACTIVE");
      expect(mockedPrisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: "user@test.com",
            role: "USER",
            status: "ACTIVE",
          }),
        }),
      );
      expect(mockedPrisma.teamMember.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ role: "MEMBER" }),
          update: expect.objectContaining({ role: "MEMBER" }),
        }),
      );
    });

    it("returns pending approval without team assignment in approval mode", async () => {
      mockedConfig.registrationMode = "approval";
      mockedConfig.adminEmail = undefined;
      mockedPrisma.user.create.mockResolvedValueOnce(makeUser({ status: "PENDING" }));

      const res = await app
        .post("/api/v1/auth/register")
        .send({ email: "pending@test.com", password: "123456", name: "Pending User" });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe("pending_approval");
      expect(res.body.user.status).toBe("PENDING");
      expect(mockedPrisma.session.create).not.toHaveBeenCalled();
      expect(mockedPrisma.teamMember.upsert).not.toHaveBeenCalled();
    });

    it("rejects registration in invite-only mode", async () => {
      mockedConfig.registrationMode = "invite-only";
      mockedConfig.adminEmail = undefined;

      const res = await app
        .post("/api/v1/auth/register")
        .send({ email: "blocked@test.com", password: "123456", name: "Blocked User" });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Registration is currently invite-only");
      // The mode decides before the address is looked up.
      expect(mockedPrisma.user.findUnique).not.toHaveBeenCalled();
      expect(mockedPrisma.user.create).not.toHaveBeenCalled();
    });

    it("creates the bootstrap admin as active regardless of registration mode", async () => {
      mockedConfig.registrationMode = "invite-only";
      mockedConfig.adminEmail = "admin@test.com";
      mockedPrisma.user.create.mockResolvedValueOnce(
        makeUser({ id: "admin-1", email: "admin@test.com", role: "ADMIN", status: "ACTIVE" }),
      );

      const res = await app
        .post("/api/v1/auth/register")
        .send({ email: "admin@test.com", password: "123456", name: "Admin User" });

      expect(res.status).toBe(201);
      expect(res.body.user.role).toBe("ADMIN");
      expect(res.body.user.status).toBe("ACTIVE");
      expect(mockedPrisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: "admin@test.com",
            role: "ADMIN",
            status: "ACTIVE",
          }),
        }),
      );
      expect(mockedPrisma.teamMember.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ role: "OWNER" }),
          update: expect.objectContaining({ role: "OWNER" }),
        }),
      );
    });
  });

  describe("POST /api/v1/auth/login", () => {
    it("rejects invalid body", async () => {
      const res = await app.post("/api/v1/auth/login").send({});
      expect(res.status).toBe(400);
    });
  });

  // Own app behind one trusted proxy hop, every request from its own client
  // address: the auth limiter is shared by the whole file and allows 20.
  describe("account routes answer with texts the service chose", () => {
    const PASSWORD = "right-password";
    const DB_ERROR =
      "Invalid `prisma.user.findUnique()` invocation in /srv/app/dist/team-service.js: secret-detail";
    const INVITE_ONLY = "Registration is currently invite-only";
    const takenAccount = () =>
      makeUser({ id: "existing-id", name: "Somebody Else", role: "ADMIN", status: "ACTIVE" });
    const prismaError = (code: string) => Object.assign(new Error(DB_ERROR), { code });

    let agent: supertest.Agent;
    let ownServer: Server;
    let client = 0;
    let passwordHash: string;

    beforeAll(async () => {
      (mockedConfig as { trustProxy?: number }).trustProxy = 1;
      ({ agent, server: ownServer } = await listenOwnApp());
      delete (mockedConfig as { trustProxy?: number }).trustProxy;
      passwordHash = await bcrypt.hash(PASSWORD, 4);
    });

    afterAll(async () => {
      if (ownServer) await closeServer(ownServer);
    });

    afterEach(() => vi.restoreAllMocks());

    const post = (path: string) =>
      agent.post(path).set("X-Forwarded-For", `198.51.100.${(client += 1)}`);
    const register = (email: string) =>
      post("/api/v1/auth/register").send({ email, password: PASSWORD, name: "Same Name" });
    const login = (password: string) =>
      post("/api/v1/auth/login").send({ email: "user@test.com", password });

    it("approval mode answers a taken address like a new one, hashes for both and writes nothing", async () => {
      mockedConfig.adminEmail = undefined;
      const hashSpy = vi.spyOn(bcrypt, "hash");
      mockedPrisma.user.create.mockResolvedValueOnce(
        makeUser({ id: "new-id", email: "new@test.com", name: "Same Name", status: "PENDING" }),
      );
      const fresh = await register("new@test.com");
      mockedPrisma.user.create.mockClear();
      mockedPrisma.user.findUnique.mockResolvedValueOnce(takenAccount());

      const sentAt = Date.now();
      const again = await register("Taken@Test.com");
      const answeredAt = Date.now();

      expect(again.status).toBe(fresh.status);
      expect(Object.keys(again.body)).toEqual(Object.keys(fresh.body));
      expect(Object.keys(again.body.user)).toEqual(Object.keys(fresh.body.user));
      expect(again.body).toEqual({
        ...fresh.body,
        user: {
          ...fresh.body.user,
          id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f-]{27}$/) as unknown as string,
          email: "taken@test.com",
          createdAt: expect.any(String) as unknown as string,
        },
      });
      expect(Date.parse(again.body.user.createdAt)).toBeGreaterThanOrEqual(sentAt);
      expect(Date.parse(again.body.user.createdAt)).toBeLessThanOrEqual(answeredAt);
      expect(hashSpy).toHaveBeenCalledTimes(2);
      expect(mockedPrisma.user.create).not.toHaveBeenCalled();
      expect(mockedPrisma.session.create).not.toHaveBeenCalled();
      expect(mockedPrisma.teamMember.upsert).not.toHaveBeenCalled();
    }, 20_000);

    // The registration mode decides the answer for a taken address, whether the
    // lookup found it or a concurrent sign-up took it before the create.
    const pending = { status: 201, body: { status: "pending_approval", user: { status: "PENDING" } } };
    const failed = { status: 400, body: { error: "Registration failed" } };
    const inviteOnly = { status: 400, body: { error: INVITE_ONLY } };
    it.each([
      { mode: "approval", who: "user", taken: "found", answer: pending },
      { mode: "approval", who: "user", taken: "race", answer: pending },
      { mode: "approval", who: "admin", taken: "found", answer: pending },
      { mode: "open", who: "user", taken: "found", answer: failed },
      { mode: "open", who: "user", taken: "race", answer: failed },
      { mode: "invite-only", who: "user", taken: "found", answer: inviteOnly },
      { mode: "invite-only", who: "admin", taken: "found", answer: inviteOnly },
    ])("$mode mode, a taken $who address ($taken): $answer.status", async ({ mode, who, taken, answer }) => {
      mockedConfig.registrationMode = mode as typeof mockedConfig.registrationMode;
      if (taken === "found") mockedPrisma.user.findUnique.mockResolvedValueOnce(takenAccount());
      else mockedPrisma.user.create.mockRejectedValueOnce(prismaError("P2002"));

      const res = await register(who === "admin" ? "admin@test.com" : "user@test.com");

      expect(res.status).toBe(answer.status);
      expect(res.body).toMatchObject(answer.body);
      expect(res.text).not.toContain("secret-detail");
      expect(mockedPrisma.user.create).toHaveBeenCalledTimes(taken === "race" ? 1 : 0);
      expect(mockedPrisma.session.create).not.toHaveBeenCalled();
    });

    const invalid = "Invalid credentials";
    const unapproved = "Invalid credentials, or the account is not approved yet";
    const disabled = "Your account has been disabled";
    const notYet = "Your account is pending admin approval";
    const wrong = "wrong-password";
    it.each([
      { mode: "open", account: null, password: PASSWORD, status: 401, error: invalid },
      { mode: "open", account: "ACTIVE", password: wrong, status: 401, error: invalid },
      { mode: "open", account: "PENDING", password: wrong, status: 401, error: invalid },
      { mode: "open", account: "DISABLED", password: wrong, status: 401, error: invalid },
      { mode: "open", account: "PENDING", password: PASSWORD, status: 401, error: notYet },
      { mode: "invite-only", account: "PENDING", password: PASSWORD, status: 401, error: notYet },
      { mode: "open", account: "DISABLED", password: PASSWORD, status: 401, error: disabled },
      { mode: "open", account: "ACTIVE", password: PASSWORD, status: 200, error: undefined },
      { mode: "approval", account: null, password: PASSWORD, status: 401, error: unapproved },
      { mode: "approval", account: "ACTIVE", password: wrong, status: 401, error: unapproved },
      { mode: "approval", account: "PENDING", password: wrong, status: 401, error: unapproved },
      { mode: "approval", account: "DISABLED", password: wrong, status: 401, error: unapproved },
      { mode: "approval", account: "PENDING", password: PASSWORD, status: 401, error: unapproved },
      { mode: "approval", account: "DISABLED", password: PASSWORD, status: 401, error: disabled },
      { mode: "approval", account: "ACTIVE", password: PASSWORD, status: 200, error: undefined },
    ])("$mode mode, login to a $account account with $password: $status $error", async (row) => {
      mockedConfig.registrationMode = row.mode as typeof mockedConfig.registrationMode;
      if (row.account) {
        mockedPrisma.user.findUnique.mockResolvedValueOnce(makeUser({ status: row.account, passwordHash }));
      }

      const res = await login(row.password);

      expect(res.status).toBe(row.status);
      expect(res.body.error).toBe(row.error);
      expect(mockedPrisma.session.create).toHaveBeenCalledTimes(row.status === 200 ? 1 : 0);
    });

    it("approval mode: signing in after a sign-up answers the same for a free and a taken address", async () => {
      mockedConfig.adminEmail = undefined;
      let stored: Record<string, unknown> = {};
      mockedPrisma.user.create.mockImplementationOnce((args: { data: Record<string, unknown> }) => {
        stored = args.data;
        return Promise.resolve(makeUser({ ...stored, id: "new-id" }));
      });
      expect((await register("user@test.com")).status).toBe(201);
      mockedPrisma.user.findUnique.mockResolvedValueOnce(makeUser(stored));
      const free = await login(PASSWORD);

      const owner = makeUser({ passwordHash: await bcrypt.hash("the-owners-password", 4) });
      mockedPrisma.user.findUnique.mockResolvedValueOnce(owner).mockResolvedValueOnce(owner);
      expect((await register("user@test.com")).status).toBe(201);
      const taken = await login(PASSWORD);

      const error = "Invalid credentials, or the account is not approved yet";
      expect([free.status, free.body]).toEqual([401, { error }]);
      expect([taken.status, taken.body]).toEqual([free.status, free.body]);
    }, 20_000);

    // The mocked database stores anything; the real one refuses these two, and
    // only for a free address, which is the one that reaches the insert.
    it.each([
      { label: "a NUL character", name: "a\u0000b", status: 400 },
      { label: "a lone high surrogate", name: "a\ud800b", status: 400 },
      { label: "a lone low surrogate", name: "a\udc00b", status: 400 },
      { label: "a paired surrogate", name: "a\ud83d\ude00b", status: 201 },
    ])("approval mode, a name with $label: $status for a free and a taken address", async (row) => {
      mockedConfig.adminEmail = undefined;
      mockedPrisma.user.findUnique.mockImplementation((args: { where: { email?: string } }) =>
        Promise.resolve(args.where.email === "taken@test.com" ? takenAccount() : null),
      );
      mockedPrisma.user.create.mockResolvedValue(makeUser({ name: row.name, status: "PENDING" }));
      const signUp = (email: string) =>
        post("/api/v1/auth/register").send({ email, password: PASSWORD, name: row.name });

      const free = await signUp("new@test.com");
      const taken = await signUp("taken@test.com");

      expect([free.status, taken.status]).toEqual([row.status, row.status]);
      expect(taken.body.error).toEqual(free.body.error);
      expect(mockedPrisma.user.findUnique).toHaveBeenCalledTimes(row.status === 400 ? 0 : 2);
    });

    it("an unknown address costs a bcrypt comparison at the cost of a real hash", async () => {
      const compareSpy = vi.spyOn(bcrypt, "compare");

      const res = await login(PASSWORD);

      expect(res.status).toBe(401);
      expect(compareSpy).toHaveBeenCalledTimes(1);
      const [compared, against] = compareSpy.mock.calls[0] as unknown as [string, string];
      expect(compared).toBe(PASSWORD);
      expect(against).toMatch(/^\$2b\$\d\d\$[./A-Za-z0-9]{53}$/);
      expect(bcrypt.getRounds(against)).toBe(bcrypt.getRounds(await hashPassword("x")));
    });

    describe("rejections and failures of the other account writes", () => {
      const failure = { status: 500, body: { error: "Internal server error" } };
      const admin = (path: string) => post(path).set("Authorization", "Bearer sess_admin");
      const newTeam = () => admin("/api/v1/teams").send({ name: "Team", slug: "team" });
      const newInvite = () => admin("/api/v1/teams/t1/invites").send({ role: "MEMBER" });
      const revoke = () =>
        agent
          .delete("/api/v1/invites/inv-1")
          .set("X-Forwarded-For", `198.51.100.${(client += 1)}`)
          .set("Authorization", "Bearer sess_admin");
      const approve = () => admin("/api/v1/admin/users/user-2/approve").send({});
      const addToTeam = () =>
        admin("/api/v1/admin/users/user-2/add-to-team").send({ teamId: "t1", role: "ADMIN" });

      beforeEach(() => {
        mockedConfig.multiTenant = true;
        mockedPrisma.session.findUnique.mockResolvedValue(makeSession());
        mockedPrisma.user.findUnique.mockResolvedValue(makeUser({ id: "admin-1", role: "ADMIN" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValue({ id: "m1", teamId: "t1", role: "OWNER" });
        mockedPrisma.teamInvite.findUnique.mockResolvedValue({ id: "inv-1", teamId: "t1" });
      });

      const rows: Array<{
        name: string;
        arrange: () => void;
        send: () => supertest.Test;
        status: number;
        body: { error: string };
      }> = [
        {
          name: "a team in single-tenant mode",
          arrange: () => (mockedConfig.multiTenant = false),
          send: newTeam,
          status: 400,
          body: { error: "Team creation is disabled in single-tenant mode" },
        },
        {
          name: "a team with a taken slug",
          arrange: () => mockedPrisma.team.create.mockRejectedValueOnce(prismaError("P2002")),
          send: newTeam,
          status: 409,
          body: { error: "A team with this slug already exists" },
        },
        {
          name: "a team after the session ended between the two checks",
          arrange: () => {
            mockedPrisma.session.findUnique.mockReset();
            mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession()).mockResolvedValueOnce(null);
          },
          send: newTeam,
          status: 401,
          body: { error: "Unauthorized" },
        },
        {
          name: "a team insert that misses a referenced row",
          arrange: () => mockedPrisma.team.create.mockRejectedValueOnce(prismaError("P2003")),
          send: newTeam,
          ...failure,
        },
        {
          name: "a team the database fails to create",
          arrange: () => mockedPrisma.team.create.mockRejectedValueOnce(new Error(DB_ERROR)),
          send: newTeam,
          ...failure,
        },
        {
          name: "an invite in single-tenant mode",
          arrange: () => (mockedConfig.multiTenant = false),
          send: newInvite,
          status: 400,
          body: { error: "Invites are disabled in single-tenant mode" },
        },
        {
          name: "an invite the database fails to create",
          arrange: () => mockedPrisma.teamInvite.create.mockRejectedValueOnce(new Error(DB_ERROR)),
          send: newInvite,
          ...failure,
        },
        {
          name: "an invite for a team deleted meanwhile",
          arrange: () => mockedPrisma.teamInvite.create.mockRejectedValueOnce(prismaError("P2003")),
          send: newInvite,
          status: 404,
          body: { error: "Team not found" },
        },
        {
          name: "a revoke whose row is reported missing",
          arrange: () => mockedPrisma.teamInvite.deleteMany.mockRejectedValueOnce(prismaError("P2025")),
          send: revoke,
          status: 404,
          body: { error: "Invite not found" },
        },
        {
          name: "a revoke that finds no row any more",
          arrange: () => mockedPrisma.teamInvite.deleteMany.mockResolvedValueOnce({ count: 0 }),
          send: revoke,
          status: 404,
          body: { error: "Invite not found" },
        },
        {
          name: "a revoke the database fails",
          arrange: () => mockedPrisma.teamInvite.deleteMany.mockRejectedValueOnce(new Error(DB_ERROR)),
          send: revoke,
          ...failure,
        },
        {
          name: "an approval of a missing user",
          arrange: () => mockedPrisma.user.update.mockRejectedValueOnce(prismaError("P2025")),
          send: approve,
          status: 404,
          body: { error: "User not found" },
        },
        {
          name: "an approval the database fails",
          arrange: () => mockedPrisma.user.update.mockRejectedValueOnce(new Error(DB_ERROR)),
          send: approve,
          ...failure,
        },
        {
          name: "an add-to-team for a missing user or team",
          arrange: () => {
            mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
            mockedPrisma.teamMember.create.mockRejectedValueOnce(prismaError("P2003"));
          },
          send: addToTeam,
          status: 404,
          body: { error: "User or team not found" },
        },
        {
          name: "an add-to-team whose membership was removed meanwhile",
          arrange: () => mockedPrisma.teamMember.update.mockRejectedValueOnce(prismaError("P2025")),
          send: addToTeam,
          status: 404,
          body: { error: "User or team not found" },
        },
        {
          name: "an add-to-team that lost a race for the membership",
          arrange: () => {
            mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
            mockedPrisma.teamMember.create.mockRejectedValueOnce(prismaError("P2002"));
          },
          send: addToTeam,
          status: 409,
          body: { error: "User is already a member of this team" },
        },
        {
          name: "an add-to-team the database fails",
          arrange: () => mockedPrisma.teamMember.update.mockRejectedValueOnce(new Error(DB_ERROR)),
          send: addToTeam,
          ...failure,
        },
        {
          name: "a registration the database fails",
          arrange: () => mockedPrisma.user.findUnique.mockRejectedValueOnce(new Error(DB_ERROR)),
          send: () => register("user@test.com"),
          ...failure,
        },
        {
          name: "a sign-up of a free address the database refuses, in approval mode",
          arrange: () => {
            mockedPrisma.user.findUnique.mockResolvedValueOnce(null);
            mockedPrisma.user.create.mockRejectedValueOnce(prismaError("P2000"));
          },
          send: () => register("user@test.com"),
          ...failure,
        },
        {
          name: "a login the database fails",
          arrange: () => mockedPrisma.user.findUnique.mockRejectedValueOnce(new Error(DB_ERROR)),
          send: () => login(PASSWORD),
          ...failure,
        },
      ];

      it.each(rows)("$name: $status", async (row) => {
        row.arrange();

        const res = await row.send();

        expect(res.status).toBe(row.status);
        expect(res.body).toEqual(row.body);
      });
    });
  });

  // The parsers sit behind the general limiter, and what they refuse keeps the
  // usual error shape. Own app: these requests need no bucket of the shared one.
  describe("request bodies the JSON parser refuses", () => {
    let agent: supertest.Agent;
    let ownServer: Server;

    beforeAll(async () => {
      ({ agent, server: ownServer } = await listenOwnApp());
    });

    afterAll(async () => {
      if (ownServer) await closeServer(ownServer);
    });

    const malformed = "Malformed request body";
    const unsupported = "Unsupported request body encoding or charset";
    const json = "application/json";
    it.each([
      { name: "malformed JSON", type: json, encoding: "", body: "{oops", status: 400, error: malformed },
      {
        name: "a body over 1 MB",
        type: json,
        encoding: "",
        body: `{"password":"${"x".repeat(1_100_000)}"}`,
        status: 413,
        error: "Request body too large",
      },
      {
        name: "an unsupported charset",
        type: `${json}; charset=latin1`,
        encoding: "",
        body: "{}",
        status: 415,
        error: unsupported,
      },
      { name: "an unsupported encoding", type: json, encoding: "br", body: "{}", status: 415, error: unsupported },
      { name: "a broken gzip stream", type: json, encoding: "gzip", body: "{}", status: 400, error: malformed },
    ])("answers $status for $name, counted by the limiter first", async (row) => {
      const req = agent.post("/api/v1/auth/login").set("Content-Type", row.type);
      if (row.encoding) req.set("Content-Encoding", row.encoding);

      const res = await req.send(row.body);

      expect(res.status).toBe(row.status);
      expect(res.body).toEqual({ error: row.error });
      // Set by the general limiter: it ran before the parser answered.
      expect(res.headers.ratelimit).toBeDefined();
    });
  });

  describe("TRUST_PROXY: IP-keyed rate limiters", () => {
    // Each case builds its own app (the global limiter, with its in-memory
    // counters, is created per createApp call) and binds it to a real
    // listening server, like the suite-wide server above. The auth and ingest
    // limiters are module-level singletons shared by the whole file, so their
    // cases use client addresses no other test uses and compare the
    // `RateLimit` remaining counts instead of exhausting a bucket.
    type Trust = number | "loopback" | string[] | undefined;
    const servers: Server[] = [];

    async function appWithTrust(trustProxy: Trust): Promise<supertest.Agent> {
      const { createApp } = await import("../../src/app.js");
      (mockedConfig as { trustProxy?: Trust }).trustProxy = trustProxy;
      const s = await new Promise<Server>((resolve, reject) => {
        const listening = createApp().listen(0);
        listening.once("listening", () => resolve(listening));
        listening.once("error", reject);
      });
      servers.push(s);
      return supertest(s);
    }

    function remaining(res: { headers: Record<string, string | string[] | undefined> }): number {
      const header = String(res.headers["ratelimit"]);
      const match = /remaining=(\d+)/.exec(header);
      if (!match) throw new Error(`no remaining count in RateLimit header: ${header}`);
      return Number(match[1]);
    }

    afterEach(async () => {
      delete (mockedConfig as { trustProxy?: Trust }).trustProxy;
      vi.restoreAllMocks();
      await Promise.all(
        servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
      );
    });

    describe("global limiter", () => {
      it("with TRUST_PROXY=1, clients with different X-Forwarded-For get separate buckets", async () => {
        const proxied = await appWithTrust(1);
        const a1 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.1");
        const a2 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.1");
        const b1 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.2");
        expect([remaining(a1), remaining(a2), remaining(b1)]).toEqual([199, 198, 199]);
      });

      it("with TRUST_PROXY=1, one client exhausting its bucket does not 429 another client", async () => {
        const proxied = await appWithTrust(1);
        for (let i = 0; i < 200; i++) {
          const ok = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.10");
          expect(ok.status).toBe(200);
        }
        const blocked = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.10");
        const other = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.11");
        expect(blocked.status).toBe(429);
        expect(other.status).toBe(200);
      });

      it("with TRUST_PROXY unset, a spoofed X-Forwarded-For does not change the bucket key", async () => {
        const direct = await appWithTrust(undefined);
        const first = await direct.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.20");
        const second = await direct.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.21");
        const third = await direct.get("/api/v1/health");
        expect([remaining(first), remaining(second), remaining(third)]).toEqual([199, 198, 197]);
      });

      it("with TRUST_PROXY unset, rotating X-Forwarded-For cannot dodge the limit", async () => {
        const direct = await appWithTrust(undefined);
        for (let i = 0; i < 200; i++) {
          const ok = await direct.get("/api/v1/health").set("X-Forwarded-For", `198.51.100.${i % 250}`);
          expect(ok.status).toBe(200);
        }
        const blocked = await direct.get("/api/v1/health").set("X-Forwarded-For", "198.51.100.251");
        expect(blocked.status).toBe(429);
      });

      // The supertest peer is the loopback address, so these cases drive the
      // `loopback` keyword, an IP/CIDR list, and a hop count other than 1
      // through to Express's own parsing of the setting.
      it("with TRUST_PROXY=loopback, clients with different X-Forwarded-For get separate buckets", async () => {
        const proxied = await appWithTrust("loopback");
        const a1 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.100");
        const a2 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.100");
        const b1 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.101");
        expect([remaining(a1), remaining(a2), remaining(b1)]).toEqual([199, 198, 199]);
      });

      it("with a TRUST_PROXY list covering the peer, X-Forwarded-For is honoured", async () => {
        const proxied = await appWithTrust(["127.0.0.0/8"]);
        const a1 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.110");
        const a2 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.110");
        const b1 = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.111");
        expect([remaining(a1), remaining(a2), remaining(b1)]).toEqual([199, 198, 199]);
      });

      it("with a TRUST_PROXY list that does not cover the peer, a spoofed X-Forwarded-For is ignored", async () => {
        const proxied = await appWithTrust(["203.0.113.250"]);
        const first = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.120");
        const second = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.121");
        expect([remaining(first), remaining(second)]).toEqual([199, 198]);
      });

      it("with TRUST_PROXY=2, the key is the second X-Forwarded-For entry from the right", async () => {
        const proxied = await appWithTrust(2);
        // Forged leftmost entry, then the client as the outer proxy saw it,
        // then the outer proxy as the inner proxy saw it.
        const a1 = await proxied
          .get("/api/v1/health")
          .set("X-Forwarded-For", "6.6.6.1, 203.0.113.130, 10.1.1.1");
        const a2 = await proxied
          .get("/api/v1/health")
          .set("X-Forwarded-For", "6.6.6.2, 203.0.113.130, 10.1.1.1");
        const b1 = await proxied
          .get("/api/v1/health")
          .set("X-Forwarded-For", "6.6.6.3, 203.0.113.131, 10.1.1.1");
        expect([remaining(a1), remaining(a2), remaining(b1)]).toEqual([199, 198, 199]);
      });

      it("does not raise the unexpected-X-Forwarded-For validation error when a proxy hop is trusted", async () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const proxied = await appWithTrust(1);
        await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.30");
        const logged = errors.mock.calls.flat().map((arg) => String((arg as { code?: string })?.code ?? arg));
        expect(logged).not.toContain("ERR_ERL_UNEXPECTED_X_FORWARDED_FOR");
      });

      it("raises the unexpected-X-Forwarded-For validation error when no proxy is trusted (negative control)", async () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const direct = await appWithTrust(undefined);
        await direct.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.31");
        const logged = errors.mock.calls.flat().map((arg) => String((arg as { code?: string })?.code ?? arg));
        expect(logged).toContain("ERR_ERL_UNEXPECTED_X_FORWARDED_FOR");
      });
    });

    describe("GET /api/v1/health (not exempt from the global limiter)", () => {
      // The Docker healthcheck polls the backend directly on localhost, so its
      // requests carry no X-Forwarded-For and key on the loopback address, a
      // bucket no proxied client shares. The route stays under the global
      // limiter on purpose: exempting it would let anyone hammer the three
      // dependency pings (Postgres, ClickHouse, Redis) without limit.
      it("with TRUST_PROXY=1, a client exhausting its bucket cannot starve the healthcheck, and health itself is still limited", async () => {
        const proxied = await appWithTrust(1);
        for (let i = 0; i < 200; i++) {
          await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.40");
        }
        const clientBlocked = await proxied.get("/api/v1/health").set("X-Forwarded-For", "203.0.113.40");
        const healthcheck = await proxied.get("/api/v1/health");
        expect(clientBlocked.status).toBe(429);
        expect(healthcheck.status).toBe(200);
      });
    });

    describe("auth limiter", () => {
      it("with TRUST_PROXY=1, logins from different X-Forwarded-For addresses get separate buckets", async () => {
        const proxied = await appWithTrust(1);
        const a1 = await proxied.post("/api/v1/auth/login").set("X-Forwarded-For", "203.0.113.50").send({});
        const a2 = await proxied.post("/api/v1/auth/login").set("X-Forwarded-For", "203.0.113.50").send({});
        const b1 = await proxied.post("/api/v1/auth/login").set("X-Forwarded-For", "203.0.113.51").send({});
        expect(remaining(a2)).toBe(remaining(a1) - 1);
        expect(remaining(b1)).toBe(remaining(a1));
      });

      it("with TRUST_PROXY unset, a spoofed X-Forwarded-For shares the socket address bucket", async () => {
        const direct = await appWithTrust(undefined);
        const first = await direct.post("/api/v1/auth/login").set("X-Forwarded-For", "203.0.113.60").send({});
        const second = await direct
          .post("/api/v1/auth/login")
          .set("X-Forwarded-For", "203.0.113.61")
          .send({});
        expect(remaining(second)).toBe(remaining(first) - 1);
      });
    });

    describe("ingest limiter", () => {
      it("with TRUST_PROXY=1, ingest from different X-Forwarded-For addresses get separate buckets", async () => {
        const proxied = await appWithTrust(1);
        const a1 = await proxied
          .post("/api/v1/ingest/source-1")
          .set("X-Forwarded-For", "203.0.113.70")
          .send({});
        const a2 = await proxied
          .post("/api/v1/ingest/source-1")
          .set("X-Forwarded-For", "203.0.113.70")
          .send({});
        const b1 = await proxied
          .post("/api/v1/ingest/source-1")
          .set("X-Forwarded-For", "203.0.113.71")
          .send({});
        expect(remaining(a2)).toBe(remaining(a1) - 1);
        expect(remaining(b1)).toBe(remaining(a1));
      });

      it("with TRUST_PROXY unset, a spoofed X-Forwarded-For shares the socket address bucket", async () => {
        const direct = await appWithTrust(undefined);
        const first = await direct
          .post("/api/v1/ingest/source-1")
          .set("X-Forwarded-For", "203.0.113.80")
          .send({});
        const second = await direct
          .post("/api/v1/ingest/source-1")
          .set("X-Forwarded-For", "203.0.113.81")
          .send({});
        expect(remaining(second)).toBe(remaining(first) - 1);
      });
    });
  });

  describe("GET /api/v1/teams", () => {
    it("rejects missing auth header", async () => {
      const res = await app.get("/api/v1/teams");
      expect(res.status).toBe(401);
    });
  });

  describe("mock isolation (regression: mockResolvedValueOnce queue leak)", () => {
    // Guards the beforeEach resetAllMocks choice: a mockResolvedValueOnce queued
    // in one test but never consumed must not survive into the next test. Under the
    // old vi.clearAllMocks() the second test below would observe the "leaked-user"
    // session instead of the default null.
    it("queues an unconsumed session.findUnique once-value", () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "leaked-user" }));
      // intentionally left unconsumed
    });

    it("does not inherit the previous test's unconsumed once-value", async () => {
      const session = await mockedPrisma.session.findUnique({ where: { tokenHash: "anything" } });
      expect(session).toBeNull();
    });
  });

  describe("Prisma error mapping", () => {
    it("maps P2025 on an update to 404 (POST /alerts/rules/:id/mute)", async () => {
      // The rule resolves and the caller is a member (so the authz gate passes),
      // but the row vanishes before the update — the P2025 mapping is what turns
      // that race into a 404.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      const notFound = Object.assign(new Error("Record to update not found."), { code: "P2025" });
      mockedPrisma.alertRule.update.mockRejectedValueOnce(notFound);

      const res = await app
        .post("/api/v1/alerts/rules/missing-rule/mute")
        .set("Authorization", "Bearer sess_admin")
        .send({ durationMinutes: 30 });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Alert rule not found");
    });

    it("maps P2025 on an update to 404 (PUT /issues/:id)", async () => {
      // The issue resolves and the caller is a member (so the authz gate
      // passes), but the row is deleted before the write (for example by the
      // expiry worker) and the P2025 mapping turns that race into the same 404
      // an unknown id gets, not a 500.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.issue.findUnique.mockResolvedValueOnce({ id: "issue-1", teamId: "t1" });
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      const notFound = Object.assign(new Error("Record to update not found."), { code: "P2025" });
      mockedPrisma.issue.update.mockRejectedValueOnce(notFound);

      const res = await app
        .put("/api/v1/issues/issue-1")
        .set("Authorization", "Bearer sess_admin")
        .send({ status: "RESOLVED" });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Issue not found");
    });

    it("maps P2002 on a create to 409 (POST /maintenance-windows)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "ADMIN",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      const conflict = Object.assign(new Error("Unique constraint failed."), { code: "P2002" });
      mockedPrisma.maintenanceWindow.create.mockRejectedValueOnce(conflict);

      const res = await app
        .post("/api/v1/maintenance-windows")
        .set("Authorization", "Bearer sess_admin")
        .send({
          teamId: "t1",
          name: "Deploy freeze",
          startsAt: "2026-07-01T00:00:00.000Z",
          endsAt: "2026-07-01T01:00:00.000Z",
        });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe("Maintenance window already exists");
    });

    it("answers 404 for a PUT on a missing subscription, with no write (PUT /subscriptions/:id)", async () => {
      // Replaces the P2025 mapping test: the route reads the caller's row first,
      // so a missing row ends at the read and no write is attempted.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.alertSubscription.findFirst.mockResolvedValueOnce(null);

      const res = await app
        .put("/api/v1/subscriptions/missing-sub")
        .set("Authorization", "Bearer sess_admin")
        .send({ enabled: false });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Subscription not found");
      expect(mockedPrisma.alertSubscription.updateMany).not.toHaveBeenCalled();
      expect(mockedPrisma.alertSubscription.update).not.toHaveBeenCalled();
    });

    it("answers 404 for a PUT when the row existed at the read and was deleted before the write", async () => {
      // Replaces the P2025 mapping test for a row that vanished between the
      // lookup and the update: the conditional write matches nothing and the
      // second look finds no row.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.alertSubscription.findFirst
        .mockResolvedValueOnce({
          channel: "SLACK",
          config: {},
          updatedAt: new Date("2026-03-23T00:00:00.000Z"),
        })
        .mockResolvedValueOnce(null);
      mockedPrisma.alertSubscription.updateMany.mockResolvedValueOnce({ count: 0 });

      const res = await app
        .put("/api/v1/subscriptions/vanished-sub")
        .set("Authorization", "Bearer sess_admin")
        .send({ channel: "SLACK" });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Subscription not found");
      expect(mockedPrisma.alertSubscription.updateMany).toHaveBeenCalledOnce();
    });

    it("maps P2025 on a delete to 404 (DELETE /subscriptions/:id)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const notFound = Object.assign(new Error("Record to delete does not exist."), { code: "P2025" });
      mockedPrisma.alertSubscription.delete.mockRejectedValueOnce(notFound);

      const res = await app
        .delete("/api/v1/subscriptions/missing-sub")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Subscription not found");
    });
  });

  describe("the unhandled-error log line", () => {
    // Every row fails a real route (GET /subscriptions: the rejection comes
    // from the subscription read) or the body parser, and reads what the
    // central error handler logged. Own app: the shared one sits close to the
    // global limiter's budget.
    const nonce = Math.random().toString(36).slice(2, 10);
    const SECRET_PATH = `pathsecret${nonce}`;
    const SECRET_QUERY = `querysecret${nonce}`;
    const OTHER_VALUE = `othervalue${nonce}`;
    // The secrets are only ever spliced in at run time, so a source line that
    // the Prisma error format prints from this file cannot contain one.
    const WEBHOOK_URL = `https://hooks.example.com/services/${SECRET_PATH}?token=${SECRET_QUERY}`;

    let ownAgent: supertest.Agent;
    let ownServer: Server;

    beforeAll(async () => {
      ({ agent: ownAgent, server: ownServer } = await listenOwnApp());
    });

    afterAll(async () => {
      if (ownServer) await closeServer(ownServer);
    });

    // The error the real Prisma client throws, client side and before any
    // connection, for a subscription create whose config holds one value that
    // cannot be serialised next to the webhook URL.
    async function realPrismaValidationError(errorFormat?: "minimal"): Promise<Error> {
      const client = new PrismaClient({
        datasourceUrl: "postgresql://nobody:nothing@127.0.0.1:1/none",
        ...(errorFormat ? { errorFormat } : {}),
      });
      try {
        await client.alertSubscription.create({
          data: {
            userId: "user-1",
            teamId: "t1",
            channel: "WEBHOOK",
            config: { url: WEBHOOK_URL, note: OTHER_VALUE, unserialisable: () => 1 } as never,
          },
        });
      } catch (err) {
        return err as Error;
      } finally {
        await client.$disconnect();
      }
      throw new Error("the Prisma client accepted the call");
    }

    // V8 formats `stack` on first read, so read it before the message changes.
    const messageChangedAfterConstruction = new Error(`first\nsecond ${SECRET_PATH}\n    attention third`);
    void messageChangedAfterConstruction.stack;
    messageChangedAfterConstruction.message = "changed";
    const unindentedLineAfterMessageChange = new Error(`first\nat leak ${SECRET_PATH}`);
    void unindentedLineAfterMessageChange.stack;
    unindentedLineAfterMessageChange.message = "changed";
    const INVITE_TOKEN = `invitesecret${nonce}`;
    const CREDENTIAL = `credential${nonce}`;
    const throwingGetter = Object.defineProperty({}, "message", {
      get() {
        throw new Error("getter");
      },
    });

    const rawBadJson = `{"url":"${WEBHOOK_URL}","pad":"${"x".repeat(200)}", oops}`;

    interface Row {
      name: string;
      // What the subscription read rejects with, or the request to send instead.
      thrown?: () => unknown | Promise<unknown>;
      send?: () => supertest.Test;
      // The fields that identify the error; err and code are absent unless named.
      // Absent for a refused body, which logs no error line.
      logged?: { errorClass: string; err?: string; code?: string };
      // Strings that must appear nowhere in the logged call.
      absent: string[];
      // True when the thrown value is an Error whose stack the line must reduce to frames.
      frames?: boolean;
      // Strings of the message that must not come back through the stack.
      stackAbsent?: string[];
      // Set for a body the parser refuses: its 4xx answer, and no error line.
      refused?: { status: number; error: string };
      // Frames that must be in the stack.
      stackIncludes?: string[];
    }

    const rows: Row[] = [
      {
        name: "a real Prisma validation error (default format): class and frames, no message",
        thrown: () => realPrismaValidationError(),
        logged: { errorClass: "PrismaClientValidationError" },
        absent: [WEBHOOK_URL, SECRET_PATH, SECRET_QUERY, OTHER_VALUE, "hooks.example.com", "invocation"],
        frames: true,
      },
      {
        name: "a real Prisma validation error (minimal format): class and frames, no message",
        thrown: () => realPrismaValidationError("minimal"),
        logged: { errorClass: "PrismaClientValidationError" },
        absent: [WEBHOOK_URL, SECRET_PATH, SECRET_QUERY, OTHER_VALUE, "hooks.example.com", "invocation"],
        frames: true,
      },
      {
        name: "an ordinary error without a URL: message unchanged",
        thrown: () => new Error("connection reset by peer"),
        logged: { errorClass: "Error", err: "connection reset by peer" },
        absent: [],
        frames: true,
        stackAbsent: ["connection reset"],
      },
      {
        name: "an error with a code: the code is logged",
        thrown: () =>
          Object.assign(new Error("Unique constraint failed on the fields: (`email`)"), { code: "P2002" }),
        logged: {
          errorClass: "Error",
          code: "P2002",
          err: "Unique constraint failed on the fields: (`email`)",
        },
        absent: [],
        frames: true,
      },
      {
        name: "a URL in a message: the text ends at the first ://, no host, port, path or text behind it",
        thrown: () =>
          new Error(
            `upstream https://hooks.example.com:8443/${SECRET_PATH}?t=${SECRET_QUERY}#frag failed (HTTP://Other.Example.org/x).`,
          ),
        logged: { errorClass: "Error", err: "upstream https://[cut]" },
        absent: [
          SECRET_PATH,
          SECRET_QUERY,
          "hooks.example.com",
          ":8443",
          "frag",
          "failed",
          "Other.Example.org",
        ],
        frames: true,
      },
      {
        name: "a postgresql URL with credentials: the scheme stays, nothing else",
        thrown: () =>
          new Error(`Can't reach database server at postgresql://nobody:${OTHER_VALUE}@db.internal:5432/app`),
        logged: { errorClass: "Error", err: "Can't reach database server at postgresql://[cut]" },
        absent: [OTHER_VALUE, "nobody", "db.internal"],
        frames: true,
      },
      {
        name: "credentials before a host with the URL at character 1990 and the @ behind 2000: cut, then capped",
        thrown: () =>
          new Error(
            `${"a".repeat(1990)}https://user${nonce}:${CREDENTIAL}${"b".repeat(300)}@hooks.example.com/p`,
          ),
        logged: { errorClass: "Error", err: `${"a".repeat(1990)}https://[c` },
        absent: [CREDENTIAL, `user${nonce}`, "hooks.example.com", "bbbb"],
        frames: true,
      },
      {
        name: "the same through the Content-Encoding header of a real request",
        send: () =>
          ownAgent
            .post("/api/v1/auth/login")
            .set("Content-Type", "application/json")
            .set(
              "Content-Encoding",
              `${"a".repeat(1960)}https://user${nonce}:${CREDENTIAL}${"b".repeat(300)}@hooks.example.com/p`,
            )
            .send("{}"),
        refused: { status: 415, error: "Unsupported request body encoding or charset" },
        absent: [CREDENTIAL, `user${nonce}`, "hooks.example.com", "bbbb"],
      },
      {
        name: "a message longer than 2000 characters is cut off",
        thrown: () => new Error("a".repeat(2500)),
        logged: { errorClass: "Error", err: "a".repeat(2000) },
        absent: ["a".repeat(2001)],
        frames: true,
      },
      {
        name: "frame-looking lines in a message do not come back through the stack",
        thrown: () => new Error(`line one\n    at leak (${SECRET_PATH}:1:1)`),
        logged: { errorClass: "Error", err: `line one\n    at leak (${SECRET_PATH}:1:1)` },
        absent: [],
        frames: true,
        stackAbsent: ["line one", "leak", SECRET_PATH],
      },
      {
        name: "a message changed after construction: the old message lines stay out of the stack",
        thrown: () => messageChangedAfterConstruction,
        logged: { errorClass: "Error", err: "changed" },
        absent: [SECRET_PATH],
        frames: true,
        stackAbsent: ["first", "second", "attention"],
      },
      {
        name: "an unindented at-line of the old message stays out of the stack after the message changed",
        thrown: () => unindentedLineAfterMessageChange,
        logged: { errorClass: "Error", err: "changed" },
        absent: [SECRET_PATH],
        frames: true,
        stackAbsent: ["leak", "first"],
      },
      {
        name: "a stack without a message header keeps all of its frames",
        thrown: () =>
          Object.assign(new Error("x"), { stack: "    at one (/srv/a.js:1:1)\n    at two (/srv/b.js:2:2)" }),
        logged: { errorClass: "Error", err: "x" },
        absent: [],
        frames: true,
        stackIncludes: ["at one", "at two"],
      },
      {
        name: "a frame with an https URL, or with a scheme that merely ends in file, is dropped whole",
        thrown: () =>
          Object.assign(new Error("x"), {
            stack: [
              "Error: x",
              `    at fn (https://cdn.example.com/${SECRET_PATH}/app.js?k=${SECRET_QUERY}:1:1)`,
              "    at other (xfile://files.example.com/a.js:1:1)",
              "    at plus (git+file://files.example.com/a.js:1:1)",
              "    at digit (1file://files.example.com/a.js:1:1)",
              "    at ok (/srv/b.js:2:2)",
            ].join("\n"),
          }),
        logged: { errorClass: "Error", err: "x" },
        absent: [SECRET_PATH, SECRET_QUERY, "cdn.example.com", "files.example.com"],
        frames: true,
        stackAbsent: ["at fn", "at other", "at plus", "at digit"],
        stackIncludes: ["at ok (/srv/b.js:2:2)"],
      },
      {
        name: "a file:// call frame stays unchanged, with a second file:// location too",
        thrown: () =>
          Object.assign(new Error("x"), {
            stack: [
              "Error: x",
              "    at fn (file:///srv/app/dist/a.js:12:34)",
              "    at eval (eval at two (file:///srv/b.js:1:1), file:///srv/c.js:2:2)",
            ].join("\n"),
          }),
        logged: { errorClass: "Error", err: "x" },
        absent: [],
        frames: true,
        stackIncludes: [
          "at fn (file:///srv/app/dist/a.js:12:34)",
          "at eval (eval at two (file:///srv/b.js:1:1), file:///srv/c.js:2:2)",
        ],
      },
      {
        name: "a frame with file:// followed by an https URL with user info is dropped whole",
        thrown: () =>
          Object.assign(new Error("x"), {
            stack: [
              "Error: x",
              `    at fn (file:///srv/a.js https://user${nonce}:${CREDENTIAL}@hooks.example.com/p:1:1)`,
              "    at ok (/srv/b.js:2:2)",
            ].join("\n"),
          }),
        logged: { errorClass: "Error", err: "x" },
        absent: [CREDENTIAL, `user${nonce}`, "hooks.example.com", "/srv/a.js"],
        frames: true,
        stackAbsent: ["at fn"],
        stackIncludes: ["at ok (/srv/b.js:2:2)"],
      },
      {
        name: "a URL in the class name is cut at its ://",
        thrown: () => Object.assign(new Error("x"), { name: `Upstream ${WEBHOOK_URL}` }),
        logged: { errorClass: "Upstream https://[cut]", err: "x" },
        absent: [SECRET_PATH, SECRET_QUERY, "hooks.example.com"],
        frames: true,
      },
      {
        name: "a thrown string is cut at its ://",
        thrown: () => `failed ${WEBHOOK_URL}`,
        logged: { errorClass: "string", err: "failed https://[cut]" },
        absent: [SECRET_PATH, SECRET_QUERY, "hooks.example.com"],
      },
      {
        name: "a thrown number: only its type",
        thrown: () => 42,
        logged: { errorClass: "number" },
        absent: [],
      },
      {
        name: "a thrown plain object: message and code, never its other properties",
        thrown: () => ({ message: `x ${WEBHOOK_URL}`, code: "E_X", body: OTHER_VALUE }),
        logged: { errorClass: "Object", err: "x https://[cut]", code: "E_X" },
        absent: [SECRET_PATH, SECRET_QUERY, OTHER_VALUE],
      },
      {
        name: "a thrown object without a prototype: class falls back to object, message and code stay",
        thrown: () => Object.assign(Object.create(null) as object, { message: "x", code: "E_X" }),
        logged: { errorClass: "object", err: "x", code: "E_X" },
        absent: [],
      },
      {
        name: "a numeric code is logged as text",
        thrown: () => Object.assign(new Error("x"), { code: 42 }),
        logged: { errorClass: "Error", code: "42", err: "x" },
        absent: [],
        frames: true,
      },
      {
        name: "a :// in the code is cut",
        thrown: () =>
          Object.assign(new Error("x"), { code: `E_UP https://hooks.example.com/${SECRET_PATH}` }),
        logged: { errorClass: "Error", code: "E_UP https://[cut]", err: "x" },
        absent: [SECRET_PATH, "hooks.example.com"],
        frames: true,
      },
      {
        name: "an empty name falls back to the constructor name",
        thrown: () => Object.assign(new Error("x"), { name: "" }),
        logged: { errorClass: "Error", err: "x" },
        absent: [],
        frames: true,
      },
      {
        name: "a message that is not a string is not logged",
        thrown: () => Object.assign(new Error("x"), { message: 42 }),
        logged: { errorClass: "Error" },
        absent: [],
        frames: true,
      },
      {
        name: "a URIError from a malformed invite path logs no message, so not the token",
        send: () => ownAgent.post(`/api/v1/invites/${INVITE_TOKEN}%/accept`),
        logged: { errorClass: "URIError" },
        absent: [INVITE_TOKEN, "Failed to decode param"],
        frames: true,
      },
      {
        name: "a thrown value whose getter throws: the handler still answers",
        thrown: () => throwingGetter,
        logged: { errorClass: "unknown" },
        absent: [],
      },
      {
        name: "a body-parser SyntaxError: its raw body (err.body) is not logged",
        send: () =>
          ownAgent.post("/api/v1/auth/login").set("Content-Type", "application/json").send(rawBadJson),
        refused: { status: 400, error: "Malformed request body" },
        absent: [SECRET_PATH, SECRET_QUERY, "hooks.example.com"],
      },
    ];

    it.each(rows)("$name", async (row) => {
      let req: supertest.Test;
      if (row.send) {
        req = row.send();
      } else {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
          id: "member-1",
          teamId: "t1",
          userId: "user-1",
          role: "MEMBER",
          joinedAt: new Date("2026-03-23T00:00:00.000Z"),
        });
        mockedPrisma.alertSubscription.findMany.mockRejectedValueOnce(await row.thrown!());
        req = ownAgent.get("/api/v1/subscriptions?teamId=t1").set("Authorization", "Bearer sess_admin");
      }

      const res = await req;

      if (row.refused) {
        expect(res.status).toBe(row.refused.status);
        expect(res.body).toEqual({ error: row.refused.error });
        // Nothing at error level, and no log line of any level carries what was sent.
        expect(childLog.error).not.toHaveBeenCalled();
        const lines = JSON.stringify([childLog.info.mock.calls, childLog.warn.mock.calls]);
        for (const text of row.absent) expect(lines).not.toContain(text);
        return;
      }
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Internal server error" });
      const calls = childLog.error.mock.calls.filter((call) => call[1] === "Unhandled error");
      expect(calls).toHaveLength(1);
      const fields = calls[0][0] as Record<string, unknown>;
      expect({ errorClass: fields.errorClass, code: fields.code, err: fields.err }).toEqual({
        code: undefined,
        err: undefined,
        ...row.logged,
      });
      // The request id of X-Request-Id, which the access log line carries too.
      expect(fields.requestId).toBe(res.headers["x-request-id"]);
      expect(fields.requestId).toEqual(expect.any(String));
      const serialised = JSON.stringify(calls[0]);
      for (const text of row.absent) expect(serialised).not.toContain(text);
      if (row.frames) {
        const stack = fields.stack as string;
        expect(stack).not.toBe("");
        for (const line of stack.split("\n")) expect(line).toMatch(/^\s+at /);
        for (const text of row.stackAbsent ?? []) expect(stack).not.toContain(text);
        for (const text of row.stackIncludes ?? []) expect(stack).toContain(text);
      } else {
        expect(fields.stack).toBeUndefined();
      }
    });

    // Express treats next(null) and next(undefined) as "no error", so these
    // two cannot reach the handler through a route; the helper's answer for
    // them is pinned directly.
    it.each([
      { name: "null", thrown: null, expected: { errorClass: "object" } },
      { name: "undefined", thrown: undefined, expected: { errorClass: "undefined" } },
    ])("a thrown $name: only its type", ({ thrown, expected }) => {
      expect(describeUnhandledError(thrown)).toEqual(expected);
    });
  });

  describe("GET /api/v1/sources", () => {
    it("rejects missing teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.get("/api/v1/sources").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("teamId is required");
    });

    it("returns sources for teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      const res = await app.get("/api/v1/sources?teamId=t1").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("sources");
    });

    it("rejects GET /api/v1/sources when the authed user is not a team member (cross-team)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      const res = await app
        .get("/api/v1/sources?teamId=other-team")
        .set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(403);
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "other-team", userId: "user-1" } },
      });
    });
  });

  describe("POST /api/v1/subscriptions", () => {
    it("rejects creating a subscription for a team the user does not belong to (cross-team)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      const res = await app
        .post("/api/v1/subscriptions")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "other-team", channel: "WEBHOOK", config: {} });
      expect(res.status).toBe(403);
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "other-team", userId: "user-1" } },
      });
    });
  });

  describe("POST /api/v1/subscriptions/:id/test", () => {
    // Each test resolves to its own user id: the test limiter (mocked to 3
    // per 200ms window) is keyed per user and shared across the file.
    // Pins the documented behavior (docs/architecture.md, "Alerting"
    // section): this route is an operator-facing channel test and
    // dispatches unconditionally, unlike AlertEvaluationWorker's real
    // rule evaluation which maintenance windows suppress entirely. A
    // caller must be able to verify a notification channel is wired up
    // even while a maintenance window is active for the team.
    it("dispatches the test notification even while a maintenance window is active for the team", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "test-route-user-1" }));
      mockedPrisma.alertSubscription.findFirst.mockResolvedValueOnce({
        id: "sub-1",
        userId: "user-1",
        teamId: "t1",
        ruleId: "rule-1",
        channel: "EMAIL",
        config: {},
        user: { id: "user-1", email: "user@test.com", name: "Test User" },
      });
      // An active maintenance window for the team (AlertEvaluationWorker's
      // real suppression check queries maintenanceWindow.findFirst, see
      // alert-evaluation-worker.ts), to show it has no bearing on this
      // route: it never queries maintenanceWindow at all.
      mockedPrisma.maintenanceWindow.findFirst.mockResolvedValueOnce({
        id: "mw-1",
        teamId: "t1",
        startsAt: new Date("2020-01-01T00:00:00.000Z"),
        endsAt: new Date("2099-01-01T00:00:00.000Z"),
      });

      const res = await app
        .post("/api/v1/subscriptions/sub-1/test")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, message: "Test notification sent" });
      // Observes the send itself, not just the HTTP response, so removing
      // the dispatcher call from the route would fail this test.
      expect(mockDispatchToSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ id: "sub-1" }),
        expect.objectContaining({
          ruleId: "rule-1",
          teamId: "t1",
          message: "This is a test notification from Telerithm",
        }),
      );
      expect(mockedPrisma.maintenanceWindow.findFirst).not.toHaveBeenCalled();
      expect(mockedPrisma.maintenanceWindow.findUnique).not.toHaveBeenCalled();
      expect(mockedPrisma.maintenanceWindow.findMany).not.toHaveBeenCalled();
    });

    it("returns 404 when the subscription does not belong to the caller", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "test-route-user-5" }));
      mockedPrisma.alertSubscription.findFirst.mockResolvedValueOnce(null);

      const res = await app
        .post("/api/v1/subscriptions/missing-sub/test")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Subscription not found");
      // The lookup is scoped to the caller: a foreign id must not match.
      expect(mockedPrisma.alertSubscription.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "missing-sub", userId: "test-route-user-5" } }),
      );
      expect(mockDispatchToSubscription).not.toHaveBeenCalled();
      expect(mockDispatch).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/v1/subscriptions/:id/test: rate limiting", () => {
    // Own bearer tokens, never used by another test in this file: the
    // limiter is keyed per resolved user id (see perUserKey and
    // requireAuthMiddleware in router.ts), and it's a module-level
    // singleton whose state persists for the whole file run, so a shared
    // token (or a token that resolves to a shared user id) would make
    // pass/fail depend on execution order. windowMs=200 / max=3 come from
    // the config mock above.
    //
    // These probes use a subscription id the findFirst mock resolves to
    // null (404 "Subscription not found"): a 404 proves the request cleared
    // the limiter and reached the route handler, which is all this test
    // needs, without involving the dispatcher.
    it("passes requests under the limit, 429s with Retry-After + retryAfter once exceeded, then resets after the window", async () => {
      const auth = "Bearer sess_rate_limit_probe";
      mockedPrisma.session.findUnique.mockResolvedValue(makeSession({ userId: "rl-user" }));
      mockedPrisma.alertSubscription.findFirst.mockResolvedValue(null);

      // notificationTestRateLimitMax (mocked to 3): every request up to
      // the limit must clear the limiter and reach the handler.
      for (let i = 0; i < 3; i++) {
        const res = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", auth);
        expect(res.status).toBe(404);
      }

      // The next request in the same window is rejected by the limiter
      // itself, before the handler (and its prisma lookup) ever runs.
      mockedPrisma.alertSubscription.findFirst.mockClear();
      const blocked = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", auth);
      expect(blocked.status).toBe(429);
      expect(blocked.headers["retry-after"]).toBeDefined();
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(0);
      expect(blocked.body.error).toBe("Too many test notifications, try again later");
      expect(Number.isInteger(blocked.body.retryAfter)).toBe(true);
      expect(blocked.body.retryAfter).toBeGreaterThanOrEqual(1);
      expect(mockedPrisma.alertSubscription.findFirst).not.toHaveBeenCalled();

      // After the (mocked, 200ms) window elapses the same caller can hit
      // the route again: the limit is per-window, not a lifetime cap.
      await new Promise((resolve) => setTimeout(resolve, 250));
      const afterReset = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", auth);
      expect(afterReset.status).toBe(404);
    });

    it("scopes the limit per user: two different users' sessions get separate budgets", async () => {
      // Two distinct tokens that resolve to two distinct users, proving
      // the limiter keys on the resolved user id rather than the raw
      // token (which would also separate these, masking a keying bug).
      mockedPrisma.session.findUnique.mockImplementation(async (args: { where: { tokenHash: string } }) => {
        if (args.where.tokenHash === hashValue("sess_rate_limit_probe_userA")) {
          return makeSession({ userId: "rl-user-a", tokenHash: args.where.tokenHash });
        }
        if (args.where.tokenHash === hashValue("sess_rate_limit_probe_userB")) {
          return makeSession({ userId: "rl-user-b", tokenHash: args.where.tokenHash });
        }
        return null;
      });
      mockedPrisma.alertSubscription.findFirst.mockResolvedValue(null);
      const authA = "Bearer sess_rate_limit_probe_userA";
      const authB = "Bearer sess_rate_limit_probe_userB";

      for (let i = 0; i < 3; i++) {
        const res = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", authA);
        expect(res.status).toBe(404);
      }
      const exhausted = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", authA);
      expect(exhausted.status).toBe(429);

      // A different user is not blocked by userA's exhausted budget.
      const userB = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", authB);
      expect(userB.status).toBe(404);
    });

    it("does not scope by session: two sessions of the same user share one budget", async () => {
      // Two distinct tokens ("two logged-in devices") that both resolve to
      // the same user id: per decision, the limiter keys on the user, not
      // the session, so logging in again must not grant a fresh budget.
      mockedPrisma.session.findUnique.mockImplementation(async (args: { where: { tokenHash: string } }) => {
        if (
          args.where.tokenHash === hashValue("sess_rate_limit_probe_deviceA") ||
          args.where.tokenHash === hashValue("sess_rate_limit_probe_deviceB")
        ) {
          return makeSession({ userId: "rl-user-shared", tokenHash: args.where.tokenHash });
        }
        return null;
      });
      mockedPrisma.alertSubscription.findFirst.mockResolvedValue(null);
      const deviceA = "Bearer sess_rate_limit_probe_deviceA";
      const deviceB = "Bearer sess_rate_limit_probe_deviceB";

      // Exhaust the budget using deviceA's session for 2 of the 3 slots,
      // then deviceB's session for the 3rd: both count against the same
      // user bucket.
      for (let i = 0; i < 2; i++) {
        const res = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", deviceA);
        expect(res.status).toBe(404);
      }
      const thirdViaDeviceB = await app
        .post("/api/v1/subscriptions/sub-rl/test")
        .set("Authorization", deviceB);
      expect(thirdViaDeviceB.status).toBe(404);

      // The user's budget is now exhausted regardless of which session's
      // token is used for the next request.
      const blockedViaDeviceA = await app
        .post("/api/v1/subscriptions/sub-rl/test")
        .set("Authorization", deviceA);
      expect(blockedViaDeviceA.status).toBe(429);
      const blockedViaDeviceB = await app
        .post("/api/v1/subscriptions/sub-rl/test")
        .set("Authorization", deviceB);
      expect(blockedViaDeviceB.status).toBe(429);
    });

    it("rejects an unauthenticated caller with 401 before the limiter runs, so it never consumes a real user's budget", async () => {
      mockedPrisma.session.findUnique.mockResolvedValue(makeSession({ userId: "rl-user-unauth-probe" }));
      mockedPrisma.alertSubscription.findFirst.mockResolvedValue(null);
      const auth = "Bearer sess_rate_limit_probe_unauth_user";

      // 3 unauthenticated calls (no Authorization header at all, and a
      // garbage bearer token that resolves to no session) must each get
      // 401 from requireAuthMiddleware and never reach notificationTestLimiter.
      const noHeader = await app.post("/api/v1/subscriptions/sub-rl/test");
      expect(noHeader.status).toBe(401);

      mockedPrisma.session.findUnique.mockResolvedValueOnce(null);
      const garbageToken = await app
        .post("/api/v1/subscriptions/sub-rl/test")
        .set("Authorization", "Bearer not-a-real-session-token");
      expect(garbageToken.status).toBe(401);

      const noHeaderAgain = await app.post("/api/v1/subscriptions/sub-rl/test");
      expect(noHeaderAgain.status).toBe(401);

      // The real user still has a full budget: all 3 (notificationTestRateLimitMax)
      // requests clear the limiter.
      for (let i = 0; i < 3; i++) {
        const res = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", auth);
        expect(res.status).toBe(404);
      }
      const exhausted = await app.post("/api/v1/subscriptions/sub-rl/test").set("Authorization", auth);
      expect(exhausted.status).toBe(429);
    });
  });

  describe("POST /api/v1/ingest/:sourceId", () => {
    it("rejects missing API key", async () => {
      const res = await app.post("/api/v1/ingest/source-1").send({ logs: ["test log"] });
      expect(res.status).toBe(401);
      expect(res.body.error).toBe("Missing X-API-Key header");
    });

    it("rejects invalid API key", async () => {
      const res = await app
        .post("/api/v1/ingest/source-1")
        .set("X-API-Key", "invalid-key")
        .send({ logs: ["test log"] });
      expect(res.status).toBe(403);
    });

    it("rejects invalid body without API key validation", async () => {
      const res = await app.post("/api/v1/ingest/source-1").send({});
      // Missing X-API-Key header → 401 before body validation
      expect(res.status).toBe(401);
    });

    // A raw string that only looks like JSON (it starts with `[` or `{`) is
    // stored as a plain line when the request states no format, so the whole
    // batch is accepted; a stated `format: "json"` stays strict. Its own app
    // instance, because the suite-wide one shares its 200-per-minute global
    // limiter bucket and this suite already runs close to that budget.
    describe("a raw string that only looks like JSON", () => {
      let ownApp: supertest.Agent;
      let ownServer: Server;

      const SOURCE_ROW = {
        id: "source-1",
        teamId: "t1",
        name: "web",
        type: "HTTP",
        config: {},
        retentionDays: 7,
        apiKeyHash: hashValue("lf_looks_like_json"),
        keyHint: "****",
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
      };

      beforeAll(async () => {
        ({ agent: ownApp, server: ownServer } = await listenOwnApp());
      });

      afterAll(async () => {
        await closeServer(ownServer);
      });

      beforeEach(() => {
        // One source row answers both lookups of the request: the API-key check
        // (by apiKeyHash) and the service's source lookup (by id).
        mockedPrisma.logSource.findUnique.mockImplementation(
          async (args: { where: { id?: string; apiKeyHash?: string } }) =>
            args.where.id !== undefined
              ? args.where.id === SOURCE_ROW.id
                ? SOURCE_ROW
                : null
              : args.where.apiKeyHash === SOURCE_ROW.apiKeyHash
                ? SOURCE_ROW
                : null,
        );
      });

      const insertCalls = () => clickhouse.insert as unknown as ReturnType<typeof vi.fn>;

      it.each([
        {
          name: "stores every line of a mixed batch as sent and accepts the batch whole",
          body: {
            logs: ["[notice] server started", "{ not json", "[1, 2,", JSON.stringify({ message: "json line" })],
          },
          answer: { accepted: 4, rejected: 0, errors: [] },
          messages: ["[notice] server started", "{ not json", "[1, 2,", "json line"],
        },
        {
          name: "still answers 202 with a rejection when the json format is stated",
          body: { logs: ["[notice] server started"], format: "json" },
          answer: { accepted: 0, rejected: 1 },
          messages: [],
        },
      ])("with $name", async ({ body, answer, messages }) => {
        const res = await ownApp
          .post("/api/v1/ingest/source-1")
          .set("X-API-Key", "lf_looks_like_json")
          .send(body);

        expect(res.status).toBe(202);
        expect(res.body).toMatchObject(answer);
        if (messages.length === 0) {
          expect(res.body.errors).toEqual([{ index: 0, error: expect.any(String) }]);
          expect(insertCalls()).not.toHaveBeenCalled();
          return;
        }
        const values = (insertCalls().mock.calls[0][0] as { values: Array<{ message: string }> }).values;
        expect(values.map((value) => value.message)).toEqual(messages);
      });
    });
  });

  describe("POST /api/v1/logs/search", () => {
    it("rejects missing teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.post("/api/v1/logs/search").set("Authorization", "Bearer sess_admin").send({});
      expect(res.status).toBe(400);
    });

    it("supports offset pagination and returns total count", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query
        .mockResolvedValueOnce(makeClickhouseResult([{ total: "12" }]))
        .mockResolvedValueOnce(
          makeClickhouseResult([
            {
              team_id: "t1",
              source_id: "s1",
              timestamp: "2026-03-23 10:00:00.000",
              level: "info",
              service: "svc-1",
              host: "host-1",
              message: "first page",
              fields: {},
            },
          ]),
        );

      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", limit: 5, offset: 0 });

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(12);
      expect(res.body.requestId).toBeTruthy();
      expect(res.body.partial).toBe(false);
      expect(res.body.logs).toHaveLength(1);
      expect(mockedClickhouse.query).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          query_params: expect.objectContaining({ limit: 5, offset: 0 }),
        }),
      );
    });

    it("rejects search limit above configured max page size", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedConfig.maxPageSize = 50;
      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", limit: 100 });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("limit exceeds maximum");
    });

    it("accepts opaque page token and maps it to offset", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query
        .mockResolvedValueOnce(makeClickhouseResult([{ total: "20" }]))
        .mockResolvedValueOnce(makeClickhouseResult([]));

      const pageToken = Buffer.from(JSON.stringify({ offset: 10 }), "utf8").toString("base64url");
      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", limit: 5, pageToken });

      expect(res.status).toBe(200);
      expect(mockedClickhouse.query).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          query_params: expect.objectContaining({ limit: 5, offset: 10 }),
        }),
      );
    });

    describe("result window: offset + limit past 10000 answers 400", () => {
      let own: supertest.Agent;
      let ownServer: Server;

      beforeAll(async () => {
        ({ agent: own, server: ownServer } = await listenOwnApp());
      });

      afterAll(async () => {
        await closeServer(ownServer);
      });

      function allowSearch() {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
          id: "member-1",
          teamId: "t1",
          userId: "user-1",
          role: "MEMBER",
          joinedAt: new Date("2026-03-23T00:00:00.000Z"),
        });
      }
      function mockEmptySearchResult() {
        mockedClickhouse.query
          .mockResolvedValueOnce(makeClickhouseResult([{ total: "0" }]))
          .mockResolvedValueOnce(makeClickhouseResult([]));
      }
      const WINDOW_ERROR = {
        error: "offset exceeds the result window of 10000 rows; narrow the time range or the query",
      };

      it("POST /logs/search rejects offset + limit one row past the window", async () => {
        allowSearch();
        const res = await own
          .post("/api/v1/logs/search")
          .set("Authorization", "Bearer sess_admin")
          .send({ teamId: "t1", limit: 500, offset: 9501 });
        expect(res.status).toBe(400);
        expect(res.body).toEqual(WINDOW_ERROR);
        // Refused before any ClickHouse query ran.
        expect(mockedClickhouse.query).not.toHaveBeenCalled();
      });

      it("POST /logs/search accepts offset + limit exactly at the window", async () => {
        allowSearch();
        mockEmptySearchResult();
        const res = await own
          .post("/api/v1/logs/search")
          .set("Authorization", "Bearer sess_admin")
          .send({ teamId: "t1", limit: 500, offset: 9500 });
        expect(res.status).toBe(200);
        expect(mockedClickhouse.query).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            query_params: expect.objectContaining({ limit: 500, offset: 9500 }),
          }),
        );
      });

      it("POST /logs/search rejects a crafted pageToken that decodes past the window", async () => {
        allowSearch();
        const pageToken = Buffer.from(JSON.stringify({ offset: 9996 }), "utf8").toString("base64url");
        const res = await own
          .post("/api/v1/logs/search")
          .set("Authorization", "Bearer sess_admin")
          .send({ teamId: "t1", limit: 5, pageToken });
        // The pageToken wins over the absent offset, and its decoded offset
        // plus the page size crosses the window: 400, not a query at 9996.
        expect(res.status).toBe(400);
        expect(res.body).toEqual(WINDOW_ERROR);
        expect(mockedClickhouse.query).not.toHaveBeenCalled();
      });

      it("GET /logs rejects offset + limit past the window, and passes the page ending at it", async () => {
        allowSearch();
        const res = await own
          .get("/api/v1/logs")
          .query({ teamId: "t1", limit: "500", offset: "9600" })
          .set("Authorization", "Bearer sess_admin");
        expect(res.status).toBe(400);
        expect(res.body).toEqual(WINDOW_ERROR);

        allowSearch();
        mockEmptySearchResult();
        const ok = await own
          .get("/api/v1/logs")
          .query({ teamId: "t1", limit: "500", offset: "9500" })
          .set("Authorization", "Bearer sess_admin");
        expect(ok.status).toBe(200);
      });

      it("the facets route keeps answering 200 (its capped limit cannot cross the window)", async () => {
        allowSearch();
        mockedClickhouse.query.mockResolvedValue(makeClickhouseResult([{ value: "api", count: "1" }]));
        const res = await own
          .post("/api/v1/logs/facets")
          .set("Authorization", "Bearer sess_admin")
          .send({ teamId: "t1" });
        expect(res.status).toBe(200);
      });
    });

    it("returns the next page when offset advances", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query
        .mockResolvedValueOnce(makeClickhouseResult([{ total: "12" }]))
        .mockResolvedValueOnce(
          makeClickhouseResult([
            {
              team_id: "t1",
              source_id: "s1",
              timestamp: "2026-03-23 10:05:00.000",
              level: "warn",
              service: "svc-2",
              host: "host-2",
              message: "second page",
              fields: {},
            },
          ]),
        );

      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", limit: 5, offset: 5 });

      expect(res.status).toBe(200);
      expect(res.body.logs[0].message).toBe("second page");
      expect(mockedClickhouse.query).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          query_params: expect.objectContaining({ limit: 5, offset: 5 }),
        }),
      );
    });

    it("passes the level filter to log search", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query
        .mockResolvedValueOnce(makeClickhouseResult([{ total: "1" }]))
        .mockResolvedValueOnce(
          makeClickhouseResult([
            {
              team_id: "t1",
              source_id: "s1",
              timestamp: "2026-03-23 10:00:00.000",
              level: "error",
              service: "billing",
              host: "api-1",
              message: "error log",
              fields: {},
            },
          ]),
        );

      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({
          teamId: "t1",
          filters: [{ field: "level", operator: "eq", value: "error" }],
        });

      expect(res.status).toBe(200);
      expect(res.body.logs[0].level).toBe("error");
      expect(mockedClickhouse.query).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          query: expect.stringContaining("level = {f0:String}"),
          query_params: expect.objectContaining({ f0: "error" }),
        }),
      );
    });

    it("passes the service filter to log search", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query
        .mockResolvedValueOnce(makeClickhouseResult([{ total: "1" }]))
        .mockResolvedValueOnce(
          makeClickhouseResult([
            {
              team_id: "t1",
              source_id: "s1",
              timestamp: "2026-03-23 10:00:00.000",
              level: "info",
              service: "payment-api",
              host: "api-1",
              message: "service log",
              fields: {},
            },
          ]),
        );

      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({
          teamId: "t1",
          filters: [{ field: "service", operator: "contains", value: "payment" }],
        });

      expect(res.status).toBe(200);
      expect(res.body.logs[0].service).toBe("payment-api");
      expect(mockedClickhouse.query).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          query: expect.stringContaining("service ILIKE {f0:String}"),
          query_params: expect.objectContaining({ f0: "%payment%" }),
        }),
      );
    });

    it("supports normalized pattern filter", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query
        .mockResolvedValueOnce(makeClickhouseResult([{ total: "1" }]))
        .mockResolvedValueOnce(
          makeClickhouseResult([
            {
              team_id: "t1",
              source_id: "s1",
              timestamp: "2026-03-23 10:00:00.000",
              level: "error",
              service: "payment-api",
              host: "api-1",
              message: "Error user 123 failed",
              fields: {},
            },
          ]),
        );

      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({
          teamId: "t1",
          filters: [{ field: "__pattern", operator: "eq", value: "error <id> failed" }],
        });

      expect(res.status).toBe(200);
      expect(mockedClickhouse.query).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          query: expect.stringContaining("replaceRegexpAll("),
          query_params: expect.objectContaining({ f0: "error <id> failed" }),
        }),
      );
    });

    it("rejects POST /api/v1/logs/search when the authed user is not a team member (cross-team)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "other-team" });
      expect(res.status).toBe(403);
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "other-team", userId: "user-1" } },
      });
    });
  });

  describe("POST /api/v1/logs/facets", () => {
    it("rejects missing teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.post("/api/v1/logs/facets").set("Authorization", "Bearer sess_admin").send({});
      expect(res.status).toBe(400);
    });

    it("returns facet buckets for requested fields", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query
        .mockResolvedValueOnce(
          makeClickhouseResult([
            { value: "payment-api", count: "7" },
            { value: "billing-api", count: "4" },
          ]),
        )
        .mockResolvedValueOnce(
          makeClickhouseResult([
            { value: "error", count: "6" },
            { value: "warn", count: "3" },
          ]),
        );

      const res = await app
        .post("/api/v1/logs/facets")
        .set("Authorization", "Bearer sess_admin")
        .send({
          teamId: "t1",
          fields: ["service", "level"],
          limit: 5,
        });

      expect(res.status).toBe(200);
      expect(res.body.facets).toHaveLength(2);
      expect(res.body.facets[0].field).toBe("service");
      expect(res.body.facets[0].buckets[0]).toEqual({ value: "payment-api", count: 7 });
      expect(mockedClickhouse.query).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.stringContaining("GROUP BY value"),
          query_params: expect.objectContaining({ facetLimit: 5 }),
        }),
      );
    });

    it("supports async mode and returns job envelope", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query.mockResolvedValue(makeClickhouseResult([{ value: "api", count: "1" }]));

      const res = await app
        .post("/api/v1/logs/facets")
        .set("Authorization", "Bearer sess_admin")
        .send({
          teamId: "t1",
          fields: ["service"],
          async: true,
        });

      expect(res.status).toBe(202);
      expect(res.body.requestId).toBeTruthy();
      expect(res.body.status).toBe("pending");
    });
  });

  describe("POST /api/v1/logs/histogram", () => {
    it("rejects missing teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.post("/api/v1/logs/histogram").set("Authorization", "Bearer sess_admin").send({});
      expect(res.status).toBe(400);
    });

    it("returns histogram buckets", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query.mockResolvedValueOnce(
        makeClickhouseResult([
          { bucket_start: "2026-03-23 10:00:00", count: "10" },
          { bucket_start: "2026-03-23 10:05:00", count: "6" },
        ]),
      );

      const res = await app.post("/api/v1/logs/histogram").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        interval: "5m",
      });

      expect(res.status).toBe(200);
      expect(res.body.interval).toBe("5m");
      expect(res.body.buckets).toHaveLength(2);
      expect(res.body.buckets[0].count).toBe(10);
      expect(mockedClickhouse.query).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.stringContaining("toStartOfInterval(timestamp, INTERVAL 5 MINUTE)"),
        }),
      );
    });
  });

  describe("POST /api/v1/logs/patterns", () => {
    it("rejects missing teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.post("/api/v1/logs/patterns").set("Authorization", "Bearer sess_admin").send({});
      expect(res.status).toBe(400);
    });

    it("returns grouped patterns", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedClickhouse.query.mockResolvedValueOnce(
        makeClickhouseResult([
          {
            signature: "error user <id> failed",
            sample_message: "Error user 123 failed",
            count: "15",
            latest_timestamp: "2026-03-23 10:05:00",
            service: "payment-api",
            level: "error",
            sample_host: "api-1",
          },
        ]),
      );

      const res = await app.post("/api/v1/logs/patterns").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        groupBy: "service_level",
        limit: 20,
      });

      expect(res.status).toBe(200);
      expect(res.body.patterns).toHaveLength(1);
      expect(res.body.patterns[0].count).toBe(15);
      expect(res.body.patterns[0].service).toBe("payment-api");
      expect(mockedClickhouse.query).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.stringContaining("GROUP BY signature, service, level"),
          query_params: expect.objectContaining({ patternLimit: 20 }),
        }),
      );
    });
  });

  describe("GET /api/v1/query/jobs/:id", () => {
    const MEMBERSHIP = {
      id: "member-1",
      teamId: "t1",
      userId: "user-1",
      role: "MEMBER",
      joinedAt: new Date("2026-03-23T00:00:00.000Z"),
    };

    it("returns 404 for unknown job", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.get("/api/v1/query/jobs/unknown-job").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(404);
    });

    // The job registry is real (not mocked) in this suite, so we start a genuine
    // async job as a member of t1 and then poll it as an outsider — the exact
    // cross-tenant read the fix closes (task 9d86d755).
    async function startFacetsJobForTeamT1(): Promise<string> {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(MEMBERSHIP);
      mockedClickhouse.query.mockResolvedValueOnce(
        makeClickhouseResult([{ field: "level", value: "error", count: 3 }]),
      );

      const started = await app
        .post("/api/v1/logs/facets")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", async: true, fields: ["level"] });

      expect(started.status).toBe(202);
      expect(started.body.requestId).toBeTruthy();
      return started.body.requestId as string;
    }

    it("answers a non-member polling another team's job like an unknown job (404) and leaks no data", async () => {
      const requestId = await startFacetsJobForTeamT1();

      // Outsider: authenticated, but not a member of t1.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "outsider-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await app.get(`/api/v1/query/jobs/${requestId}`).set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Job not found" });
      expect(res.body.data).toBeUndefined();
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenLastCalledWith({
        where: { teamId_userId: { teamId: "t1", userId: "outsider-1" } },
      });
    });

    it("serves the completed payload to a member of its team and does not expose teamId", async () => {
      const requestId = await startFacetsJobForTeamT1();
      // Let the producer settle, so this pins the payload actually reaching the
      // member — asserting only on status would pass even if data were dropped.
      await new Promise((resolve) => setTimeout(resolve, 10));

      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(MEMBERSHIP);

      const res = await app.get(`/api/v1/query/jobs/${requestId}`).set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(200);
      expect(res.body.requestId).toBe(requestId);
      expect(res.body.status).toBe("completed");
      expect(res.body.data.facets[0].field).toBe("level");
      expect(res.body.data.facets[0].buckets[0]).toEqual({ value: "error", count: 3 });
      // teamId is an internal authz attribute, not part of the public payload.
      expect(res.body.teamId).toBeUndefined();
    });
  });

  describe("Saved log views API", () => {
    it("lists saved views for authenticated team member", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.findMany.mockResolvedValueOnce([
        {
          id: "view-1",
          teamId: "t1",
          ownerUserId: "user-1",
          name: "Errors",
          isShared: false,
          isDefault: true,
          definition: { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 },
          createdAt: new Date("2026-03-23T00:00:00.000Z"),
          updatedAt: new Date("2026-03-23T00:00:00.000Z"),
        },
      ]);

      const res = await app.get("/api/v1/logs/views?teamId=t1").set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(200);
      expect(res.body.views).toHaveLength(1);
      expect(res.body.views[0].name).toBe("Errors");
    });

    it("creates a saved view", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.create.mockResolvedValueOnce({
        id: "view-2",
        teamId: "t1",
        ownerUserId: "user-1",
        name: "Payments",
        isShared: false,
        isDefault: false,
        definition: { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 },
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        updatedAt: new Date("2026-03-23T00:00:00.000Z"),
      });

      const res = await app
        .post("/api/v1/logs/views")
        .set("Authorization", "Bearer sess_admin")
        .send({
          teamId: "t1",
          name: "Payments",
          isShared: false,
          isDefault: false,
          definition: { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 },
        });

      expect(res.status).toBe(201);
      expect(res.body.view.name).toBe("Payments");
      expect(mockedPrisma.logView.create).toHaveBeenCalled();
    });

    it("updates a saved view", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.findUnique.mockResolvedValueOnce({
        id: "view-3",
        teamId: "t1",
        ownerUserId: "user-1",
        name: "Old name",
        isShared: false,
        isDefault: false,
        definition: { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 },
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        updatedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.update.mockResolvedValueOnce({
        id: "view-3",
        teamId: "t1",
        ownerUserId: "user-1",
        name: "New name",
        isShared: false,
        isDefault: false,
        definition: { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 },
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        updatedAt: new Date("2026-03-23T00:00:00.000Z"),
      });

      const res = await app
        .put("/api/v1/logs/views/view-3?teamId=t1")
        .set("Authorization", "Bearer sess_admin")
        .send({ name: "New name" });

      expect(res.status).toBe(200);
      expect(res.body.view.name).toBe("New name");
      expect(mockedPrisma.logView.update).toHaveBeenCalled();
    });

    it("deletes a saved view", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.findUnique.mockResolvedValueOnce({
        id: "view-4",
        teamId: "t1",
        ownerUserId: "user-1",
        name: "Delete me",
        isShared: false,
        isDefault: false,
        definition: { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 },
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        updatedAt: new Date("2026-03-23T00:00:00.000Z"),
      });

      const res = await app
        .delete("/api/v1/logs/views/view-4?teamId=t1")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(204);
      expect(mockedPrisma.logView.delete).toHaveBeenCalledWith({ where: { id: "view-4" } });
    });

    describe("shared log-view state is limited to OWNER and ADMIN", () => {
      // About 30 requests: the shared app's general rate limiter (200 per
      // minute, state held per app instance) is nearly exhausted by the rest
      // of the file, so this block runs against its own app instance.
      let viewApp: supertest.Agent;
      let viewServer: Server;

      beforeAll(async () => {
        const { createApp } = await import("../../src/app.js");
        viewServer = await new Promise<Server>((resolve, reject) => {
          const s = createApp().listen(0);
          s.once("listening", () => resolve(s));
          s.once("error", reject);
        });
        viewApp = supertest(viewServer);
      });

      afterAll(async () => {
        if (!viewServer) return;
        await new Promise<void>((resolve, reject) => {
          viewServer.close((err) => (err ? reject(err) : resolve()));
        });
      });

      const definition = { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 };
      const stamp = new Date("2026-03-23T00:00:00.000Z");
      const viewRow = (over: Record<string, unknown> = {}) => ({
        id: "view-own",
        teamId: "t1",
        ownerUserId: "user-1",
        name: "Mine",
        isShared: false,
        isDefault: false,
        definition,
        createdAt: stamp,
        updatedAt: stamp,
        ...over,
      });
      const asRole = (role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER") => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
          id: "member-1",
          teamId: "t1",
          userId: "user-1",
          role,
          joinedAt: stamp,
        });
      };
      const denied = ["VIEWER", "MEMBER"] as const;
      const allowed = ["OWNER", "ADMIN"] as const;
      const allRoles = [...denied, ...allowed];

      describe.each(denied)("POST /logs/views as %s", (role) => {
        it.each([
          ["isShared: true", { isShared: true, isDefault: false }],
          ["isDefault: true", { isShared: false, isDefault: true }],
          ["isShared and isDefault", { isShared: true, isDefault: true }],
        ])("returns 403 with no mutation for %s", async (_label, flags) => {
          asRole(role);
          // A returned row makes a missing gate show as a 201 with the mock called.
          mockedPrisma.logView.create.mockResolvedValue(viewRow({ ...flags }));
          const res = await viewApp
            .post("/api/v1/logs/views")
            .set("Authorization", "Bearer sess_admin")
            .send({ teamId: "t1", name: "Team view", definition, ...flags });
          expect(res.status).toBe(403);
          expect(mockedPrisma.logView.create).not.toHaveBeenCalled();
          expect(mockedPrisma.logView.updateMany).not.toHaveBeenCalled();
        });
      });

      describe.each(allowed)("POST /logs/views as %s", (role) => {
        it("creates a shared default view (201)", async () => {
          asRole(role);
          mockedPrisma.logView.create.mockResolvedValueOnce(viewRow({ isShared: true, isDefault: true }));
          const res = await viewApp
            .post("/api/v1/logs/views")
            .set("Authorization", "Bearer sess_admin")
            .send({ teamId: "t1", name: "Team view", isShared: true, isDefault: true, definition });
          expect(res.status).toBe(201);
          expect(mockedPrisma.logView.updateMany).toHaveBeenCalledTimes(1);
          expect(mockedPrisma.logView.create).toHaveBeenCalledTimes(1);
        });
      });

      describe.each(allRoles)("POST /logs/views private view as %s", (role) => {
        it("creates a private view (201)", async () => {
          asRole(role);
          mockedPrisma.logView.create.mockResolvedValueOnce(viewRow());
          const res = await viewApp
            .post("/api/v1/logs/views")
            .set("Authorization", "Bearer sess_admin")
            .send({ teamId: "t1", name: "Mine", isShared: false, definition });
          expect(res.status).toBe(201);
          expect(mockedPrisma.logView.create).toHaveBeenCalledTimes(1);
          expect(mockedPrisma.logView.updateMany).not.toHaveBeenCalled();
        });
      });

      describe.each(denied)("PUT /logs/views/:id as %s", (role) => {
        it.each([
          ["isShared: true", { isShared: true }],
          ["isDefault: true", { isDefault: true }],
          ["isShared and isDefault", { isShared: true, isDefault: true }],
        ])("returns 403 with no mutation on an own private view for %s", async (_label, flags) => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(viewRow());
          // A returned row makes a missing gate show as a 200 with the mock called.
          mockedPrisma.logView.update.mockResolvedValue(viewRow({ ...flags }));
          const res = await viewApp
            .put("/api/v1/logs/views/view-own?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send(flags);
          expect(res.status).toBe(403);
          expect(mockedPrisma.logView.update).not.toHaveBeenCalled();
          expect(mockedPrisma.logView.updateMany).not.toHaveBeenCalled();
        });
      });

      describe.each(allowed)("PUT /logs/views/:id as %s", (role) => {
        it("shares an own view and sets the default (200)", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(viewRow());
          mockedPrisma.logView.update.mockResolvedValueOnce(viewRow({ isShared: true, isDefault: true }));
          const res = await viewApp
            .put("/api/v1/logs/views/view-own?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ isShared: true, isDefault: true });
          expect(res.status).toBe(200);
          expect(mockedPrisma.logView.updateMany).toHaveBeenCalledTimes(1);
          expect(mockedPrisma.logView.update).toHaveBeenCalledTimes(1);
        });
      });

      describe.each(allRoles)("PUT /logs/views/:id private edit as %s", (role) => {
        it("renames an own private view without isShared (200)", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(viewRow());
          mockedPrisma.logView.update.mockResolvedValueOnce(viewRow({ name: "Renamed" }));
          const res = await viewApp
            .put("/api/v1/logs/views/view-own?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ name: "Renamed", isShared: false, isDefault: false });
          expect(res.status).toBe(200);
          expect(mockedPrisma.logView.update).toHaveBeenCalledTimes(1);
          expect(mockedPrisma.logView.updateMany).not.toHaveBeenCalled();
        });
      });
    });

    describe("canManageShared reaches the update, duplicate and delete paths", () => {
      // Own app instance, same reason as the block above: the shared app's
      // general rate limiter is nearly exhausted by the rest of the file.
      let pathApp: supertest.Agent;
      let pathServer: Server;

      beforeAll(async () => {
        const { createApp } = await import("../../src/app.js");
        pathServer = await new Promise<Server>((resolve, reject) => {
          const s = createApp().listen(0);
          s.once("listening", () => resolve(s));
          s.once("error", reject);
        });
        pathApp = supertest(pathServer);
      });

      afterAll(async () => {
        if (!pathServer) return;
        await new Promise<void>((resolve, reject) => {
          pathServer.close((err) => (err ? reject(err) : resolve()));
        });
      });

      const definition = { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 };
      const stamp = new Date("2026-03-23T00:00:00.000Z");
      // A shared default view owned by someone else (user-9), not the caller (user-1).
      const foreignShared = (over: Record<string, unknown> = {}) => ({
        id: "view-shared",
        teamId: "t1",
        ownerUserId: "user-9",
        name: "Team view",
        isShared: true,
        isDefault: true,
        definition,
        createdAt: stamp,
        updatedAt: stamp,
        ...over,
      });
      const asRole = (role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER") => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
          id: "member-1",
          teamId: "t1",
          userId: "user-1",
          role,
          joinedAt: stamp,
        });
      };

      describe.each(["MEMBER", "VIEWER"] as const)("another user's shared view as %s", (role) => {
        it("PUT is 403 with no update", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignShared());
          mockedPrisma.logView.update.mockResolvedValue(foreignShared({ name: "Hijacked" }));
          const res = await pathApp
            .put("/api/v1/logs/views/view-shared?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ name: "Hijacked" });
          expect(res.status).toBe(403);
          expect(mockedPrisma.logView.update).not.toHaveBeenCalled();
        });

        it("DELETE is 403 with no delete", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignShared());
          mockedPrisma.logView.delete.mockResolvedValue(foreignShared());
          const res = await pathApp
            .delete("/api/v1/logs/views/view-shared?teamId=t1")
            .set("Authorization", "Bearer sess_admin");
          expect(res.status).toBe(403);
          expect(mockedPrisma.logView.delete).not.toHaveBeenCalled();
        });

        it("duplicate creates a private copy", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignShared());
          mockedPrisma.logView.create.mockResolvedValueOnce(
            foreignShared({ id: "copy", ownerUserId: "user-1", isShared: false, isDefault: false }),
          );
          const res = await pathApp
            .post("/api/v1/logs/views/view-shared/duplicate")
            .set("Authorization", "Bearer sess_admin")
            .send({ teamId: "t1" });
          expect(res.status).toBe(201);
          expect(mockedPrisma.logView.create).toHaveBeenCalledTimes(1);
          const data = mockedPrisma.logView.create.mock.calls[0][0].data;
          expect(data.isShared).toBe(false);
          expect(data.isDefault).toBe(false);
          expect(data.ownerUserId).toBe("user-1");
        });
      });

      describe.each(["OWNER", "ADMIN"] as const)("another user's shared view as %s", (role) => {
        it("PUT renames it (200)", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignShared());
          mockedPrisma.logView.update.mockResolvedValueOnce(foreignShared({ name: "Renamed" }));
          const res = await pathApp
            .put("/api/v1/logs/views/view-shared?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ name: "Renamed" });
          expect(res.status).toBe(200);
          expect(mockedPrisma.logView.update).toHaveBeenCalledTimes(1);
        });

        it("DELETE removes it (204)", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignShared());
          mockedPrisma.logView.delete.mockResolvedValueOnce(foreignShared());
          const res = await pathApp
            .delete("/api/v1/logs/views/view-shared?teamId=t1")
            .set("Authorization", "Bearer sess_admin");
          expect(res.status).toBe(204);
          expect(mockedPrisma.logView.delete).toHaveBeenCalledTimes(1);
        });

        it("duplicate keeps isShared true and never copies the default flag", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignShared());
          mockedPrisma.logView.create.mockResolvedValueOnce(
            foreignShared({ id: "copy", ownerUserId: "user-1", isDefault: false }),
          );
          const res = await pathApp
            .post("/api/v1/logs/views/view-shared/duplicate")
            .set("Authorization", "Bearer sess_admin")
            .send({ teamId: "t1" });
          expect(res.status).toBe(201);
          const data = mockedPrisma.logView.create.mock.calls[0][0].data;
          expect(data.isShared).toBe(true);
          expect(data.isDefault).toBe(false);
        });
      });

      it("VIEWER PUT with only a name on an own private view is 200", async () => {
        asRole("VIEWER");
        mockedPrisma.logView.findUnique.mockResolvedValueOnce(
          foreignShared({ ownerUserId: "user-1", isShared: false, isDefault: false }),
        );
        mockedPrisma.logView.update.mockResolvedValueOnce(
          foreignShared({ ownerUserId: "user-1", isShared: false, isDefault: false, name: "Renamed" }),
        );
        const res = await pathApp
          .put("/api/v1/logs/views/view-shared?teamId=t1")
          .set("Authorization", "Bearer sess_admin")
          .send({ name: "Renamed" });
        expect(res.status).toBe(200);
        expect(mockedPrisma.logView.update).toHaveBeenCalledTimes(1);
      });
    });

    describe("owners of shared or default views", () => {
      // Own app instance for the same rate-limiter reason as the blocks above.
      let ownerApp: supertest.Agent;
      let ownerServer: Server;

      beforeAll(async () => {
        const { createApp } = await import("../../src/app.js");
        ownerServer = await new Promise<Server>((resolve, reject) => {
          const s = createApp().listen(0);
          s.once("listening", () => resolve(s));
          s.once("error", reject);
        });
        ownerApp = supertest(ownerServer);
      });

      afterAll(async () => {
        if (!ownerServer) return;
        await new Promise<void>((resolve, reject) => {
          ownerServer.close((err) => (err ? reject(err) : resolve()));
        });
      });

      const definition = { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 };
      const stamp = new Date("2026-03-23T00:00:00.000Z");
      // A view the caller (user-1) owns unless a test says otherwise.
      const ownedView = (over: Record<string, unknown> = {}) => ({
        id: "view-owned",
        teamId: "t1",
        ownerUserId: "user-1",
        name: "Owned",
        isShared: false,
        isDefault: false,
        definition,
        createdAt: stamp,
        updatedAt: stamp,
        ...over,
      });
      const asRole = (role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER") => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
          id: "member-1",
          teamId: "t1",
          userId: "user-1",
          role,
          joinedAt: stamp,
        });
      };
      const teamWideStates = [
        ["shared", { isShared: true, isDefault: false }],
        ["default", { isShared: false, isDefault: true }],
        ["shared and default", { isShared: true, isDefault: true }],
      ] as const;
      const putBodies = [
        ["a rename", { name: "Renamed" }],
        ["isShared: false", { isShared: false }],
        ["isDefault: false", { isDefault: false }],
        ["isShared: false and isDefault: false", { isShared: false, isDefault: false }],
        [
          "a rename with isShared: false and isDefault: false",
          { name: "Renamed", isShared: false, isDefault: false },
        ],
        // The frontend overwrite action sends the definition and nothing else.
        ["a definition-only overwrite", { definition }],
      ] as const;

      describe.each(["MEMBER", "VIEWER"] as const)("%s owning a team-wide view", (role) => {
        describe.each(teamWideStates)("view is %s", (_state, flags) => {
          it.each(putBodies)("PUT with %s is 403 with no mutation", async (_label, body) => {
            asRole(role);
            mockedPrisma.logView.findUnique.mockResolvedValueOnce(ownedView({ ...flags }));
            // A returned row makes a missing gate show as a 200 with the mock called.
            mockedPrisma.logView.update.mockResolvedValue(ownedView({ ...flags, ...body }));
            const res = await ownerApp
              .put("/api/v1/logs/views/view-owned?teamId=t1")
              .set("Authorization", "Bearer sess_admin")
              .send(body);
            expect(res.status).toBe(403);
            expect(mockedPrisma.logView.update).not.toHaveBeenCalled();
            expect(mockedPrisma.logView.updateMany).not.toHaveBeenCalled();
            expect(mockedPrisma.logView.delete).not.toHaveBeenCalled();
          });

          it("DELETE is 403 with no mutation", async () => {
            asRole(role);
            mockedPrisma.logView.findUnique.mockResolvedValueOnce(ownedView({ ...flags }));
            mockedPrisma.logView.delete.mockResolvedValue(ownedView({ ...flags }));
            const res = await ownerApp
              .delete("/api/v1/logs/views/view-owned?teamId=t1")
              .set("Authorization", "Bearer sess_admin");
            expect(res.status).toBe(403);
            expect(mockedPrisma.logView.delete).not.toHaveBeenCalled();
            expect(mockedPrisma.logView.update).not.toHaveBeenCalled();
          });
        });
      });

      describe.each(["MEMBER", "VIEWER", "OWNER", "ADMIN"] as const)("%s owning a private view", (role) => {
        it("PUT rename is 200", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(ownedView());
          mockedPrisma.logView.update.mockResolvedValueOnce(ownedView({ name: "Renamed" }));
          const res = await ownerApp
            .put("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ name: "Renamed", isShared: false, isDefault: false });
          expect(res.status).toBe(200);
          expect(mockedPrisma.logView.update).toHaveBeenCalledTimes(1);
        });

        it("DELETE is 204", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(ownedView());
          mockedPrisma.logView.delete.mockResolvedValueOnce(ownedView());
          const res = await ownerApp
            .delete("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin");
          expect(res.status).toBe(204);
          expect(mockedPrisma.logView.delete).toHaveBeenCalledWith({ where: { id: "view-owned" } });
        });
      });

      describe.each(["OWNER", "ADMIN"] as const)("%s owning a team-wide view", (role) => {
        describe.each(teamWideStates)("view is %s", (_state, flags) => {
          it.each(putBodies)("PUT with %s is 200", async (_label, body) => {
            asRole(role);
            mockedPrisma.logView.findUnique.mockResolvedValueOnce(ownedView({ ...flags }));
            mockedPrisma.logView.update.mockResolvedValueOnce(ownedView({ ...flags, ...body }));
            const res = await ownerApp
              .put("/api/v1/logs/views/view-owned?teamId=t1")
              .set("Authorization", "Bearer sess_admin")
              .send(body);
            expect(res.status).toBe(200);
            expect(mockedPrisma.logView.update).toHaveBeenCalledTimes(1);
          });

          it("DELETE is 204", async () => {
            asRole(role);
            mockedPrisma.logView.findUnique.mockResolvedValueOnce(ownedView({ ...flags }));
            mockedPrisma.logView.delete.mockResolvedValueOnce(ownedView({ ...flags }));
            const res = await ownerApp
              .delete("/api/v1/logs/views/view-owned?teamId=t1")
              .set("Authorization", "Bearer sess_admin");
            expect(res.status).toBe(204);
            expect(mockedPrisma.logView.delete).toHaveBeenCalledTimes(1);
          });
        });
      });

      // OWNER/ADMIN may only clean up another user's private default view: clear
      // its default flag, or delete it. They cannot read it through list or
      // duplicate, so renaming, sharing, overwriting or re-defaulting it is 403.
      describe.each(["OWNER", "ADMIN"] as const)("%s on another user's private default view", (role) => {
        const foreignDefault = (over: Record<string, unknown> = {}) =>
          ownedView({ ownerUserId: "user-9", isShared: false, isDefault: true, ...over });

        it("PUT { isDefault: false } is 200, touches only the default flag and hides name and definition", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignDefault());
          mockedPrisma.logView.update.mockResolvedValueOnce(foreignDefault({ isDefault: false }));
          const res = await ownerApp
            .put("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ isDefault: false });
          expect(res.status).toBe(200);
          expect(mockedPrisma.logView.update).toHaveBeenCalledTimes(1);
          expect(mockedPrisma.logView.update).toHaveBeenCalledWith({
            where: { id: "view-owned" },
            data: { isDefault: false },
          });
          expect(mockedPrisma.logView.updateMany).not.toHaveBeenCalled();
          expect(res.body.view).toEqual({
            id: "view-owned",
            teamId: "t1",
            ownerUserId: "user-9",
            isShared: false,
            isDefault: false,
            createdAt: stamp.toISOString(),
            updatedAt: stamp.toISOString(),
          });
          expect(res.body.view).not.toHaveProperty("name");
          expect(res.body.view).not.toHaveProperty("definition");
        });

        it("DELETE is 204", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignDefault());
          mockedPrisma.logView.delete.mockResolvedValueOnce(foreignDefault());
          const res = await ownerApp
            .delete("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin");
          expect(res.status).toBe(204);
          expect(mockedPrisma.logView.delete).toHaveBeenCalledWith({ where: { id: "view-owned" } });
        });

        it.each([
          ["isShared: true", { isShared: true }],
          ["isShared: true with isDefault: false", { isDefault: false, isShared: true }],
          ["isShared: false with isDefault: false", { isDefault: false, isShared: false }],
          ["a rename", { name: "Renamed" }],
          ["a rename with isDefault: false", { isDefault: false, name: "Renamed" }],
          ["a definition-only overwrite", { definition }],
          ["a definition with isDefault: false", { isDefault: false, definition }],
          ["isDefault: true", { isDefault: true }],
          ["an empty body", {}],
        ] as const)("PUT with %s is 403 with no mutation", async (_label, body) => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignDefault());
          // A returned row makes a missing gate show as a 200 with the mock called.
          mockedPrisma.logView.update.mockResolvedValue(foreignDefault({ ...body }));
          const res = await ownerApp
            .put("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send(body);
          expect(res.status).toBe(403);
          expect(mockedPrisma.logView.update).not.toHaveBeenCalled();
          expect(mockedPrisma.logView.updateMany).not.toHaveBeenCalled();
          expect(mockedPrisma.logView.delete).not.toHaveBeenCalled();
        });
      });

      // A shared, non-default view of another user stays fully manageable by
      // OWNER/ADMIN; the default-view clean-up limit above does not reach it.
      describe.each(["OWNER", "ADMIN"] as const)("%s on another user's shared non-default view", (role) => {
        const foreignSharedPlain = (over: Record<string, unknown> = {}) =>
          ownedView({ ownerUserId: "user-9", isShared: true, isDefault: false, ...over });

        it("PUT rename is 200", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignSharedPlain());
          mockedPrisma.logView.update.mockResolvedValueOnce(foreignSharedPlain({ name: "Renamed" }));
          const res = await ownerApp
            .put("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ name: "Renamed" });
          expect(res.status).toBe(200);
          expect(mockedPrisma.logView.update).toHaveBeenCalledTimes(1);
          expect(res.body.view.name).toBe("Renamed");
        });

        it("DELETE is 204", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(foreignSharedPlain());
          mockedPrisma.logView.delete.mockResolvedValueOnce(foreignSharedPlain());
          const res = await ownerApp
            .delete("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin");
          expect(res.status).toBe(204);
          expect(mockedPrisma.logView.delete).toHaveBeenCalledWith({ where: { id: "view-owned" } });
        });
      });

      // A teammate's private view answers like an unknown id (404, same body),
      // so the status does not reveal that it exists. The one exception is a
      // private default view for OWNER/ADMIN, who may clean it up.
      const unknownIdAnswer = async (
        role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER",
        method: "put" | "delete",
      ) => {
        asRole(role);
        mockedPrisma.logView.findUnique.mockResolvedValueOnce(null);
        const req = ownerApp[method]("/api/v1/logs/views/view-owned?teamId=t1").set(
          "Authorization",
          "Bearer sess_admin",
        );
        return method === "put" ? req.send({ name: "Renamed" }) : req;
      };
      const expectNothingWritten = () => {
        expect(mockedPrisma.logView.update).not.toHaveBeenCalled();
        expect(mockedPrisma.logView.updateMany).not.toHaveBeenCalled();
        expect(mockedPrisma.logView.delete).not.toHaveBeenCalled();
      };

      describe.each(["MEMBER", "VIEWER", "OWNER", "ADMIN"] as const)(
        "%s on another user's private view",
        (role) => {
          const view = () => ownedView({ ownerUserId: "user-9" });

          it("PUT answers like an unknown id, with no mutation", async () => {
            asRole(role);
            mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
            mockedPrisma.logView.update.mockResolvedValue(view());
            const res = await ownerApp
              .put("/api/v1/logs/views/view-owned?teamId=t1")
              .set("Authorization", "Bearer sess_admin")
              .send({ name: "Renamed" });
            const unknown = await unknownIdAnswer(role, "put");
            expect(res.status).toBe(404);
            expect(res.status).toBe(unknown.status);
            expect(res.text).toBe(unknown.text);
            expectNothingWritten();
          });

          it("DELETE answers like an unknown id, with no mutation", async () => {
            asRole(role);
            mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
            mockedPrisma.logView.delete.mockResolvedValue(view());
            const res = await ownerApp
              .delete("/api/v1/logs/views/view-owned?teamId=t1")
              .set("Authorization", "Bearer sess_admin");
            const unknown = await unknownIdAnswer(role, "delete");
            expect(res.status).toBe(404);
            expect(res.status).toBe(unknown.status);
            expect(res.text).toBe(unknown.text);
            expectNothingWritten();
          });
        },
      );

      describe.each(["MEMBER", "VIEWER"] as const)("%s on another user's private default view", (role) => {
        const view = () => ownedView({ ownerUserId: "user-9", isDefault: true });

        it("PUT answers like an unknown id, with no mutation", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
          mockedPrisma.logView.update.mockResolvedValue(view());
          const res = await ownerApp
            .put("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ isDefault: false });
          const unknown = await unknownIdAnswer(role, "put");
          expect(res.status).toBe(404);
          expect(res.text).toBe(unknown.text);
          expectNothingWritten();
        });

        it("DELETE answers like an unknown id, with no mutation", async () => {
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
          mockedPrisma.logView.delete.mockResolvedValue(view());
          const res = await ownerApp
            .delete("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin");
          const unknown = await unknownIdAnswer(role, "delete");
          expect(res.status).toBe(404);
          expect(res.text).toBe(unknown.text);
          expectNothingWritten();
        });
      });

      describe.each(["MEMBER", "VIEWER"] as const)("%s on another user's shared view", (role) => {
        it.each([
          ["shared", { isShared: true, isDefault: false }],
          ["shared and default", { isShared: true, isDefault: true }],
        ] as const)("view is %s: PUT and DELETE stay 403 with no mutation", async (_label, flags) => {
          const view = () => ownedView({ ownerUserId: "user-9", ...flags });
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
          mockedPrisma.logView.update.mockResolvedValue(view());
          const put = await ownerApp
            .put("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin")
            .send({ name: "Renamed" });
          expect(put.status).toBe(403);
          asRole(role);
          mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
          mockedPrisma.logView.delete.mockResolvedValue(view());
          const del = await ownerApp
            .delete("/api/v1/logs/views/view-owned?teamId=t1")
            .set("Authorization", "Bearer sess_admin");
          expect(del.status).toBe(403);
          expectNothingWritten();
        });
      });

      describe.each(["MEMBER", "VIEWER", "OWNER", "ADMIN"] as const)(
        "%s on a view of another team",
        (role) => {
          it("PUT and DELETE answer 404 like an unknown id, with no mutation", async () => {
            const view = () => ownedView({ teamId: "t2", ownerUserId: "user-9", isShared: true });
            asRole(role);
            mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
            const put = await ownerApp
              .put("/api/v1/logs/views/view-owned?teamId=t1")
              .set("Authorization", "Bearer sess_admin")
              .send({ name: "Renamed" });
            const unknownPut = await unknownIdAnswer(role, "put");
            asRole(role);
            mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
            const del = await ownerApp
              .delete("/api/v1/logs/views/view-owned?teamId=t1")
              .set("Authorization", "Bearer sess_admin");
            const unknownDel = await unknownIdAnswer(role, "delete");
            expect(put.status).toBe(404);
            expect(put.text).toBe(unknownPut.text);
            expect(del.status).toBe(404);
            expect(del.text).toBe(unknownDel.text);
            expectNothingWritten();
          });
        },
      );

      describe.each(["MEMBER", "VIEWER", "OWNER", "ADMIN"] as const)("%s on an unknown view id", (role) => {
        it("PUT and DELETE answer 404 with the not-found body", async () => {
          const put = await unknownIdAnswer(role, "put");
          const del = await unknownIdAnswer(role, "delete");
          expect(put.status).toBe(404);
          expect(put.body).toEqual({ error: "Saved view not found" });
          expect(del.status).toBe(404);
          expect(del.body).toEqual({ error: "Saved view not found" });
          expectNothingWritten();
        });
      });
    });

    it("maps a missing saved view to 404 (PUT /logs/views/:id)", async () => {
      // Regression: log-view-service threw a plain Error("Saved view not
      // found") that the router never caught, so this fell through to a 500.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .put("/api/v1/logs/views/missing-view?teamId=t1")
        .set("Authorization", "Bearer sess_admin")
        .send({ name: "New name" });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Saved view not found");
    });

    it("answers a duplicate of a teammate's private view like an unknown id (POST /logs/views/:id/duplicate)", async () => {
      // Regression: log-view-service threw a plain Error("Forbidden") that
      // the router never caught, so this fell through to a 500. The refusal is
      // now a 404 with the unknown-id body, so the status does not reveal that
      // the private view exists.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-2" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-2",
        teamId: "t1",
        userId: "user-2",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.findUnique.mockResolvedValueOnce({
        id: "view-5",
        teamId: "t1",
        ownerUserId: "user-1",
        name: "Private view",
        isShared: false,
        isDefault: false,
        definition: { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 },
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        updatedAt: new Date("2026-03-23T00:00:00.000Z"),
      });

      const res = await app
        .post("/api/v1/logs/views/view-5/duplicate")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1" });

      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-2" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-2",
        teamId: "t1",
        userId: "user-2",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(null);
      const unknown = await app
        .post("/api/v1/logs/views/missing-view/duplicate")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1" });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Saved view not found" });
      expect(unknown.status).toBe(404);
      expect(res.status).toBe(unknown.status);
      expect(res.text).toBe(unknown.text);
      expect(mockedPrisma.logView.create).not.toHaveBeenCalled();
    });

    it("still duplicates the caller's own private view and a teammate's shared view (POST /logs/views/:id/duplicate)", async () => {
      const view = (overrides: Record<string, unknown>) => ({
        id: "view-6",
        teamId: "t1",
        ownerUserId: "user-1",
        name: "Mine",
        isShared: false,
        isDefault: false,
        definition: { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 },
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        updatedAt: new Date("2026-03-23T00:00:00.000Z"),
        ...overrides,
      });
      for (const existing of [view({}), view({ ownerUserId: "user-9", isShared: true })]) {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
          id: "member-1",
          teamId: "t1",
          userId: "user-1",
          role: "MEMBER",
          joinedAt: new Date("2026-03-23T00:00:00.000Z"),
        });
        mockedPrisma.logView.findUnique.mockResolvedValueOnce(existing);
        mockedPrisma.logView.create.mockResolvedValueOnce(view({ id: "copy", isShared: false }));

        const res = await app
          .post("/api/v1/logs/views/view-6/duplicate")
          .set("Authorization", "Bearer sess_admin")
          .send({ teamId: "t1" });

        expect(res.status).toBe(201);
      }
      expect(mockedPrisma.logView.create).toHaveBeenCalledTimes(2);
    });

    it("maps a missing saved view to 404 (DELETE /logs/views/:id)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .delete("/api/v1/logs/views/missing-view?teamId=t1")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Saved view not found");
    });
  });

  describe("GET /api/v1/alerts/rules", () => {
    it("rejects missing teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.get("/api/v1/alerts/rules").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(400);
    });

    it("returns rules for teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      const res = await app.get("/api/v1/alerts/rules?teamId=t1").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("rules");
    });

    it("rejects GET /api/v1/alerts/rules when the authed user is not a team member (cross-team)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      const res = await app
        .get("/api/v1/alerts/rules?teamId=other-team")
        .set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(403);
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "other-team", userId: "user-1" } },
      });
    });
  });

  describe("GET /api/v1/alerts/incidents", () => {
    it("rejects missing teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.get("/api/v1/alerts/incidents").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(400);
    });
  });

  describe("GET /api/v1/dashboards/overview", () => {
    it("rejects missing teamId", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app.get("/api/v1/dashboards/overview").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(400);
    });
  });

  describe("POST /api/v1/query/natural", () => {
    it("rejects missing query", async () => {
      // The natural-query rate gate resolves the session before counting and
      // the handler reuses its user id: one lookup.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app
        .post("/api/v1/query/natural")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1" });
      expect(res.status).toBe(400);
    });

    it("translates natural query", async () => {
      // One session lookup: the natural-query rate gate resolves the caller and
      // the handler reuses it.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      const res = await app
        .post("/api/v1/query/natural")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", query: "show errors" });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("explanation");
      expect(res.body).toHaveProperty("filtersApplied");
      expect(res.body).not.toHaveProperty("sql");
    });
  });

  describe("Auth gates on log + query endpoints", () => {
    it("rejects POST /api/v1/logs/search without Authorization", async () => {
      const res = await app.post("/api/v1/logs/search").send({ teamId: "t1" });
      expect(res.status).toBe(401);
    });

    it("rejects POST /api/v1/query/natural without Authorization", async () => {
      const res = await app.post("/api/v1/query/natural").send({ teamId: "t1", query: "show errors" });
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/logs without Authorization", async () => {
      const res = await app.get("/api/v1/logs?teamId=t1");
      expect(res.status).toBe(401);
    });

    it("rejects POST /api/v1/logs/context without Authorization", async () => {
      const res = await app.post("/api/v1/logs/context").send({ teamId: "t1" });
      expect(res.status).toBe(401);
    });

    it("rejects POST /api/v1/logs/facets without Authorization", async () => {
      const res = await app.post("/api/v1/logs/facets").send({ teamId: "t1" });
      expect(res.status).toBe(401);
    });

    it("rejects POST /api/v1/logs/histogram without Authorization", async () => {
      const res = await app.post("/api/v1/logs/histogram").send({ teamId: "t1" });
      expect(res.status).toBe(401);
    });

    it("rejects POST /api/v1/logs/patterns without Authorization", async () => {
      const res = await app.post("/api/v1/logs/patterns").send({ teamId: "t1" });
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/query/jobs/:id without Authorization", async () => {
      const res = await app.get("/api/v1/query/jobs/some-id");
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/logs/:id without Authorization", async () => {
      const res = await app.get("/api/v1/logs/abc?teamId=t1");
      expect(res.status).toBe(401);
    });
  });

  describe("Auth gates on remaining endpoints", () => {
    it("rejects GET /api/v1/sources without Authorization", async () => {
      const res = await app.get("/api/v1/sources?teamId=t1");
      expect(res.status).toBe(401);
    });

    it("rejects POST /api/v1/sources without Authorization", async () => {
      const res = await app.post("/api/v1/sources").send({ teamId: "t1", name: "s", type: "API" });
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/alerts/rules without Authorization", async () => {
      const res = await app.get("/api/v1/alerts/rules?teamId=t1");
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/alerts/incidents without Authorization", async () => {
      const res = await app.get("/api/v1/alerts/incidents?teamId=t1");
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/maintenance-windows without Authorization", async () => {
      const res = await app.get("/api/v1/maintenance-windows?teamId=t1");
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/dashboards/overview without Authorization", async () => {
      const res = await app.get("/api/v1/dashboards/overview?teamId=t1");
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/issues without Authorization", async () => {
      const res = await app.get("/api/v1/issues?teamId=t1");
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/issues/:id without Authorization", async () => {
      const res = await app.get("/api/v1/issues/issue-1");
      expect(res.status).toBe(401);
    });

    it("rejects GET /api/v1/stream/logs without Authorization", async () => {
      const res = await app.get("/api/v1/stream/logs?teamId=t1");
      expect(res.status).toBe(401);
    });

    it("does not accept the session token as a ?token= query on GET /api/v1/stream/logs", async () => {
      mockedPrisma.session.findUnique.mockResolvedValue(makeSession({ userId: "user-1" }));
      const res = await app.get("/api/v1/stream/logs?teamId=t1&token=sess_admin");
      expect(res.status).toBe(401);
      expect(mockedPrisma.session.findUnique).not.toHaveBeenCalled();
    });

    it("rejects GET /api/v1/stream/logs with an unknown ?ticket=", async () => {
      mockedRedis.getdel.mockResolvedValue(null);
      const res = await app.get("/api/v1/stream/logs?teamId=t1&ticket=bogus");
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "Unauthorized" });
    });

    it("redacts ticket= and token= from the access log line of GET /api/v1/stream/logs", async () => {
      childLog.info.mockClear();
      await app.get("/api/v1/stream/logs?teamId=t1&ticket=ticket-secret-1&token=token-secret-1");

      await vi.waitFor(() => {
        const lines = childLog.info.mock.calls
          .map((call) => call[1] as string)
          .filter((line) => typeof line === "string" && line.includes("/stream/logs"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("ticket=REDACTED");
        expect(lines[0]).toContain("token=REDACTED");
        expect(lines[0]).not.toContain("secret");
      });
    });

    it("rejects GET /api/v1/stream/logs when the authed user is not a team member (cross-team)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      const res = await app
        .get("/api/v1/stream/logs?teamId=other-team")
        .set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(403);
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "other-team", userId: "user-1" } },
      });
    });

    it("rejects POST /api/v1/alerts/rules/:id/mute without Authorization (401 not 400)", async () => {
      const res = await app.post("/api/v1/alerts/rules/rule-1/mute").send({ durationMinutes: 30 });
      expect(res.status).toBe(401);
    });

    it("rejects POST /api/v1/alerts/rules/:id/unmute without Authorization (401 not 400)", async () => {
      const res = await app.post("/api/v1/alerts/rules/rule-1/unmute");
      expect(res.status).toBe(401);
    });
  });

  // Negative-control: a positive case proves the auth gate is not a
  // hard-block. Uses GET /logs/views because that route threads userId
  // through requireTeamRole and into logViewService.list, so the
  // control exercises the userId plumbing end-to-end (not just the
  // existence of the auth check).
  describe("Auth gate negative control", () => {
    it("allows GET /api/v1/logs/views?teamId=t1 with a valid bearer token", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.logView.findMany.mockResolvedValueOnce([]);

      const res = await app.get("/api/v1/logs/views?teamId=t1").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("views");
    });
  });

  // Provable claim: the README states "Bearer-token auth except /ingest/*
  // (API key) and /auth/*". This walks every registered route and asserts
  // each non-public path rejects an unauthenticated request with 401.
  // Catches accidental regressions when new handlers are added.
  describe("Route auth audit", () => {
    const PUBLIC_PATHS = new Set<string>(["/health", "/auth/register", "/auth/settings", "/auth/login"]);
    const API_KEY_PREFIX = "/ingest/";

    function fillParams(path: string): string {
      return path.replace(/:[A-Za-z0-9_]+/g, "placeholder");
    }

    // The audit sends one request per registered route. On the shared app those
    // requests alone used the whole general rate-limit budget (200 a minute),
    // so adding any route made a later test on the shared app answer 429. It
    // gets its own app instance with a fresh limiter instead.
    it("rejects unauthenticated requests on every non-public /api/v1 route", async () => {
      const { apiRouter } = await import("../../src/api/rest/router.js");
      const { createApp } = await import("../../src/app.js");
      const auditServer = await new Promise<Server>((resolve, reject) => {
        const s = createApp().listen(0);
        s.once("listening", () => resolve(s));
        s.once("error", reject);
      });
      const auditApp = supertest(auditServer);
      type Layer = { route?: { path: string; methods: Record<string, boolean> } };
      const stack = (apiRouter as unknown as { stack: Layer[] }).stack;
      const routes = stack
        .filter((l): l is { route: { path: string; methods: Record<string, boolean> } } =>
          Boolean(l.route?.path),
        )
        .flatMap((l) =>
          Object.keys(l.route.methods)
            .filter((m) => l.route.methods[m])
            .map((method) => ({ method: method.toUpperCase(), path: l.route.path })),
        );

      expect(routes.length).toBeGreaterThan(20);

      try {
        for (const { method, path } of routes) {
          if (PUBLIC_PATHS.has(path)) continue;
          if (path.startsWith(API_KEY_PREFIX)) {
            const res = await auditApp[method.toLowerCase() as "get"](`/api/v1${fillParams(path)}`);
            expect(res.status, `${method} ${path} should require API key`).toBe(401);
            continue;
          }

          const filled = fillParams(path);
          const verb = method.toLowerCase() as "get" | "post" | "put" | "delete" | "patch";
          const res = await auditApp[verb](`/api/v1${filled}`);
          expect(res.status, `${method} ${path} should require bearer auth`).toBe(401);
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          auditServer.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });
  });

  describe("GET /metrics", () => {
    // METRICS_TOKEN gates the endpoint: unset -> 404 (disabled), wrong or
    // missing token -> 401, the Prometheus text only with the token. None of
    // the refused answers may carry metric content.
    it("answers 404 with no metric content when METRICS_TOKEN is unset", async () => {
      // mockedConfig.metricsToken is undefined here (reset in beforeEach).
      const res = await app.get("/metrics").set("Authorization", `Bearer ${METRICS_TEST_TOKEN}`);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain("telerithm_http_requests_total");
    });

    it("answers 401 with no metric content when METRICS_TOKEN is set and no header is sent", async () => {
      mockedConfig.metricsToken = METRICS_TEST_TOKEN;
      const res = await app.get("/metrics");
      expect(res.status).toBe(401);
      expect(res.text).not.toContain("telerithm_http_requests_total");
    });

    it("answers 401 with no metric content for a wrong token", async () => {
      mockedConfig.metricsToken = METRICS_TEST_TOKEN;
      const res = await app
        .get("/metrics")
        .set("Authorization", "Bearer wrong-token-0123456789abcdef-000000");
      expect(res.status).toBe(401);
      expect(res.text).not.toContain("telerithm_http_requests_total");
    });

    it("returns the Prometheus text with the right token", async () => {
      mockedConfig.metricsToken = METRICS_TEST_TOKEN;
      const res = await app.get("/metrics").set("Authorization", `Bearer ${METRICS_TEST_TOKEN}`);
      expect(res.status).toBe(200);
      expect(res.text).toContain("telerithm_http_requests_total");
      expect(res.text).toContain("telerithm_http_request_duration_ms");
    });

    // A credential sent as a query parameter must never reach the access log,
    // under any name: the redaction covers every name ending in "token"
    // (access_token here) and authorization=, not just the bare token=.
    it("redacts access_token=, authorization= and a mixed-case X-Auth-Token= from the access log line of GET /metrics", async () => {
      mockedConfig.metricsToken = METRICS_TEST_TOKEN;
      childLog.info.mockClear();
      await app.get("/metrics?access_token=query-secret-1&authorization=Bearer%20query-secret-2&X-Auth-Token=query-secret-3");

      await vi.waitFor(() => {
        const lines = childLog.info.mock.calls
          .map((call) => call[1] as string)
          .filter((line) => typeof line === "string" && line.includes("/metrics"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("access_token=REDACTED");
        expect(lines[0]).toContain("authorization=REDACTED");
        expect(lines[0]).toContain("X-Auth-Token=REDACTED"); // the match ignores case
        expect(lines[0]).not.toContain("query-secret");
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Bounded route label for unmatched requests and invite-token path redaction
  // (backend/src/app.ts access-log/metrics middleware).
  // ---------------------------------------------------------------------------

  describe("Route labels for unmatched and matched requests", () => {
    async function counterSumForRoute(route: string): Promise<number> {
      const { httpRequestsTotal } = await import("../../src/metrics/index.js");
      const metric = await httpRequestsTotal.get();
      return metric.values
        .filter((v) => v.labels.route === route)
        .reduce((sum, v) => sum + (v.value ?? 0), 0);
    }

    // N distinct random 404 paths (plus one unmatched non-404: the swagger
    // static handler leaves req.route unset) must mint at most ONE new route
    // label value, the constant; no raw path may ever become a label value.
    it("labels every unmatched request _unmatched on both http metrics", async () => {
      const { UNMATCHED_ROUTE } = await import("../../src/app.js");
      const { httpRequestsTotal, httpRequestDuration } = await import("../../src/metrics/index.js");

      const before = await counterSumForRoute(UNMATCHED_ROUTE);
      const marker = `zzunmatched${Math.random().toString(36).slice(2, 10)}`;
      for (let i = 0; i < 8; i++) {
        const res = await app.get(`/${marker}-${i}`);
        expect(res.status).toBe(404);
      }
      const docsRes = await app.get("/docs/").redirects(1);
      expect(docsRes.status).toBe(200);

      // All nine requests share the one constant, so the series grows by nine
      // samples, not by nine distinct route values.
      await vi.waitFor(async () => {
        expect(await counterSumForRoute(UNMATCHED_ROUTE)).toBeGreaterThanOrEqual(before + 9);
      });

      const counterLabels = new Set(
        (await httpRequestsTotal.get()).values.map((v) => String(v.labels.route)),
      );
      const histogramLabels = new Set(
        (await httpRequestDuration.get()).values.map((v) => String(v.labels.route)),
      );
      expect(counterLabels.has(UNMATCHED_ROUTE)).toBe(true);
      expect(histogramLabels.has(UNMATCHED_ROUTE)).toBe(true);
      expect([...counterLabels].filter((label) => label.includes(marker))).toEqual([]);
      expect([...histogramLabels].filter((label) => label.includes(marker))).toEqual([]);
    });

    it("keeps the router-relative pattern as the route label of a matched request", async () => {
      const { UNMATCHED_ROUTE } = await import("../../src/app.js");
      const { httpRequestsTotal } = await import("../../src/metrics/index.js");

      const rawId = `zzmatched${Math.random().toString(36).slice(2, 10)}`;
      const beforePattern = await counterSumForRoute("/issues/:id");
      const beforeUnmatched = await counterSumForRoute(UNMATCHED_ROUTE);

      const res = await app.get(`/api/v1/issues/${rawId}`);
      expect(res.status).toBe(401);

      await vi.waitFor(async () => {
        expect(await counterSumForRoute("/issues/:id")).toBeGreaterThan(beforePattern);
      });
      expect(await counterSumForRoute(UNMATCHED_ROUTE)).toBe(beforeUnmatched);
      const routeLabels = new Set((await httpRequestsTotal.get()).values.map((v) => v.labels.route));
      expect(routeLabels.has(`/api/v1/issues/${rawId}`)).toBe(false);
      expect(routeLabels.has(`/issues/${rawId}`)).toBe(false);
    });
  });

  describe("POST /api/v1/invites/:token/accept - token redacted from the access log", () => {
    const TOKEN = `invtoklogcheck${Math.random().toString(36).slice(2, 12)}`;

    function makeLogInvite(overrides: Record<string, unknown> = {}) {
      return {
        id: "inv-logcheck-1",
        teamId: "t1",
        email: null,
        tokenHash: hashValue(TOKEN),
        role: "MEMBER",
        createdBy: "admin-1",
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        usedAt: null,
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        ...overrides,
      };
    }

    // Every access-log entry whose message carries the accept path, as
    // { fields, line } pairs. The token must appear in neither.
    function loggedAcceptEntries(): { fields: Record<string, unknown>; line: string }[] {
      return childLog.info.mock.calls
        .filter(
          (call) => typeof call[1] === "string" && (call[1] as string).toLowerCase().includes("/accept"),
        )
        .map((call) => ({ fields: call[0] as Record<string, unknown>, line: call[1] as string }));
    }

    // The token is URL-safe (random base36), so any occurrence of "invtok" in
    // a logged info call is this test's token reaching the log.
    function expectNoTokenLogged() {
      for (const call of childLog.info.mock.calls) {
        expect(JSON.stringify(call)).not.toContain("invtok");
      }
    }

    function expectRedactedAccessLine(expectedLine: string) {
      const entries = loggedAcceptEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0].line).toBe(expectedLine);
      expect(entries[0].fields.url).toBe(expectedLine.split(" ")[1]);
    }

    it("redacts the path token on the 401 answer (no auth), message and url field", async () => {
      childLog.info.mockClear();
      const res = await app.post(`/api/v1/invites/${TOKEN}/accept`);
      expect(res.status).toBe(401);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/REDACTED/accept 401");
      expectNoTokenLogged();
    });

    it("redacts the path token together with query redaction on a query-string variant", async () => {
      childLog.info.mockClear();
      const res = await app.post(`/api/v1/invites/${TOKEN}/accept?ticket=ticketsecretlogcheck`);
      expect(res.status).toBe(401);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/REDACTED/accept?ticket=REDACTED 401");
      expectNoTokenLogged();
      expect(JSON.stringify(childLog.info.mock.calls)).not.toContain("ticketsecretlogcheck");
    });

    it("redacts the path token with a trailing slash", async () => {
      childLog.info.mockClear();
      const res = await app.post(`/api/v1/invites/${TOKEN}/accept/`);
      expect(res.status).toBe(401);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/REDACTED/accept/ 401");
      expectNoTokenLogged();
    });

    it("redacts the path token in an upper-case path (express routes match case-insensitively)", async () => {
      childLog.info.mockClear();
      const res = await app.post(`/api/v1/INVITES/${TOKEN}/ACCEPT`);
      expect(res.status).toBe(401);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/INVITES/REDACTED/ACCEPT 401");
      expectNoTokenLogged();
    });

    it("does not redact a path that only starts with /accept (acceptx)", async () => {
      childLog.info.mockClear();
      const res = await app.post("/api/v1/invites/abc/acceptx");
      expect(res.status).toBe(404);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/abc/acceptx 404");
    });

    it("does not redact across a slash: /invites/a/b/accept is logged verbatim", async () => {
      childLog.info.mockClear();
      const res = await app.post("/api/v1/invites/a/b/accept");
      expect(res.status).toBe(404);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/a/b/accept 404");
    });

    it("logs a query that only mentions /accept verbatim", async () => {
      childLog.info.mockClear();
      const res = await app.post("/api/v1/invites/abc?next=/accept");
      expect(res.status).toBe(404);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/abc?next=/accept 404");
    });

    it("redacts every occurrence, also a second accept path in the query", async () => {
      childLog.info.mockClear();
      const res = await app.post(`/api/v1/invites/${TOKEN}/accept?r=/invites/${TOKEN}/accept`);
      expect(res.status).toBe(401);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/REDACTED/accept?r=/invites/REDACTED/accept 401");
      expectNoTokenLogged();
    });

    it("redacts the path token when it is URL-encoded", async () => {
      childLog.info.mockClear();
      // The raw request target keeps the percent-encodings (express does not
      // re-encode req.originalUrl), so the segment reaching the logger is
      // "inv%20tok%2Fcheck" and the redaction must still catch it.
      const res = await app.post("/api/v1/invites/inv%20tok%2Fcheck/accept");
      expect(res.status).toBe(401);
      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/REDACTED/accept 401");
      expect(JSON.stringify(childLog.info.mock.calls)).not.toContain("inv%20tok%2Fcheck");
    });

    it("redacts the path token on the 400 answer (invite for a different email)", async () => {
      childLog.info.mockClear();
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-9" }));
      mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeLogInvite({ email: "target@team-a.com" }));
      mockedPrisma.user.findUnique.mockResolvedValueOnce(
        makeUser({ id: "user-9", email: "someone-else@x.com" }),
      );

      const res = await app.post(`/api/v1/invites/${TOKEN}/accept`).set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Invite is for a different email" });

      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/REDACTED/accept 400");
      expectNoTokenLogged();
    });

    it("redacts the path token on the 400 answer (already a member)", async () => {
      childLog.info.mockClear();
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-9" }));
      mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeLogInvite());
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-logcheck",
        teamId: "t1",
        userId: "user-9",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });

      const res = await app.post(`/api/v1/invites/${TOKEN}/accept`).set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Already a member of this team" });

      await vi.waitFor(() => {
        expect(loggedAcceptEntries()).toHaveLength(1);
      });
      expectRedactedAccessLine("POST /api/v1/invites/REDACTED/accept 400");
      expectNoTokenLogged();
    });

    it("leaves DELETE /invites/:id untouched: an id is not a token", async () => {
      childLog.info.mockClear();
      const res = await app.delete("/api/v1/invites/inv-logcheck-42");
      expect(res.status).toBe(401);
      await vi.waitFor(() => {
        const entries = childLog.info.mock.calls.filter(
          (call) => typeof call[1] === "string" && (call[1] as string).includes("/invites/"),
        );
        expect(entries).toHaveLength(1);
      });
      const entries = childLog.info.mock.calls.filter(
        (call) => typeof call[1] === "string" && (call[1] as string).includes("/invites/"),
      );
      expect(entries[0][1]).toBe("DELETE /api/v1/invites/inv-logcheck-42 401");
      expect((entries[0][0] as Record<string, unknown>).url).toBe("/api/v1/invites/inv-logcheck-42");
    });
  });

  describe("GET /docs", () => {
    it("serves Swagger UI", async () => {
      const res = await app.get("/docs/").redirects(1);
      expect(res.status).toBe(200);
    });
  });

  describe("GET /openapi.json", () => {
    it("returns OpenAPI spec", async () => {
      const res = await app.get("/openapi.json");
      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe("3.0.3");
      expect(res.body.info.title).toBe("Telerithm API");
    });
  });

  describe("Security headers", () => {
    it("returns X-Request-Id header", async () => {
      const res = await app.get("/api/v1/health");
      expect(res.headers["x-request-id"]).toBeTruthy();
    });

    it("returns security headers from helmet", async () => {
      const res = await app.get("/api/v1/health");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    });
  });

  describe("Admin routes", () => {
    it("adds a user to a team with the requested role", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession());
      mockedPrisma.user.findUnique.mockResolvedValueOnce(makeUser({ id: "admin-1", role: "ADMIN" }));
      mockedPrisma.teamMember.create.mockResolvedValueOnce({
        id: "member-2",
        teamId: "team-2",
        userId: "user-2",
        role: "VIEWER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });

      const res = await app
        .post("/api/v1/admin/users/user-2/add-to-team")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "team-2", role: "VIEWER" });

      expect(res.status).toBe(201);
      expect(res.body.membership.role).toBe("VIEWER");
      expect(mockedPrisma.teamMember.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ userId: "user-2", teamId: "team-2", role: "VIEWER" }),
        }),
      );
    });

    it("approves a pending user through the admin route", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession());
      mockedPrisma.user.findUnique.mockResolvedValueOnce(makeUser({ id: "admin-1", role: "ADMIN" }));
      mockedPrisma.user.update.mockResolvedValueOnce(makeUser({ id: "user-3", status: "ACTIVE" }));

      const res = await app
        .post("/api/v1/admin/users/user-3/approve")
        .set("Authorization", "Bearer sess_admin")
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.user.status).toBe("ACTIVE");
      expect(mockedPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "user-3" },
          data: { status: "ACTIVE" },
        }),
      );
    });
  });

  describe("GET /api/v1/issues", () => {
    it("passes query, status, sorting, limit and offset to the issue service", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.issue.findMany.mockResolvedValueOnce([
        {
          id: "issue-1",
          teamId: "t1",
          fingerprint: "fp-1",
          title: "Payment timeout",
          level: "error",
          service: "payment-api",
          status: "NEW",
          firstSeen: new Date("2026-03-23T00:00:00.000Z"),
          lastSeen: new Date("2026-03-23T01:00:00.000Z"),
          eventCount: 42,
          assignee: null,
        },
      ]);
      mockedPrisma.issue.count.mockResolvedValueOnce(7);

      const res = await app
        .get(
          "/api/v1/issues?teamId=t1&query=payment&status=NEW&service=api&sortBy=eventCount&sortDirection=desc&limit=2&offset=1",
        )
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(7);
      expect(mockedPrisma.issue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            teamId: "t1",
            title: { contains: "payment", mode: "insensitive" },
            status: "NEW",
            service: { contains: "api", mode: "insensitive" },
          }),
          orderBy: { eventCount: "desc" },
          take: 2,
          skip: 1,
        }),
      );
    });

    it("rejects GET /api/v1/issues when the authed user is not a team member (cross-team)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      const res = await app.get("/api/v1/issues?teamId=other-team").set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(403);
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "other-team", userId: "user-1" } },
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Member e-mail addresses by team role. One table: every role on each read
  // that answers with another person. Its own app instance, for a fresh general
  // rate limiter.
  // ---------------------------------------------------------------------------

  describe("member addresses in team reads, by role", () => {
    let readApp: supertest.Agent;
    let readServer: Server;

    beforeAll(async () => {
      ({ agent: readApp, server: readServer } = await listenOwnApp());
    });

    afterAll(async () => {
      await closeServer(readServer);
    });

    type Person = { id: string; name: string; email?: string } | null;
    const person = { id: "user-2", name: "Other Member", email: "other@test.com" };
    const issue = { id: "issue-1", teamId: "t1", assigneeId: "user-2", title: "Timeout" };
    const unassigned = { id: "issue-2", teamId: "t1", assigneeId: null, title: "Refused", assignee: null };
    const event = {
      id: "ev-1",
      incidentId: "inc-1",
      userId: "user-2",
      action: "ACKNOWLEDGED",
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const reads = [
      {
        route: "GET /issues",
        path: "/api/v1/issues?teamId=t1",
        arrange: () => {
          mockedPrisma.issue.findMany.mockResolvedValueOnce([{ ...issue, assignee: person }, unassigned]);
          mockedPrisma.issue.count.mockResolvedValueOnce(2);
        },
        body: (seen: Person) => ({ issues: [{ ...issue, assignee: seen }, unassigned], total: 2 }),
      },
      {
        route: "GET /issues/:id",
        path: "/api/v1/issues/issue-1",
        arrange: () => {
          mockedPrisma.issue.findUnique.mockResolvedValueOnce({ ...issue, assignee: person });
        },
        body: (seen: Person) => ({ issue: { ...issue, assignee: seen } }),
      },
      {
        route: "GET /alerts/incidents/:id/timeline",
        path: "/api/v1/alerts/incidents/inc-1/timeline",
        arrange: () => {
          mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce({ rule: { teamId: "t1" } });
          mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce([{ ...event, user: person }]);
        },
        body: (seen: Person) => ({ events: [{ ...event, user: seen }], nextCursor: null }),
      },
    ];

    const roles = [
      { role: "OWNER", seesAddress: true },
      { role: "ADMIN", seesAddress: true },
      { role: "MEMBER", seesAddress: true },
      { role: "VIEWER", seesAddress: false },
      // A role nobody has opted in.
      { role: "AUDITOR", seesAddress: false },
    ];

    it.each(reads.flatMap((read) => roles.map((r) => ({ ...read, ...r }))))(
      "$route as $role (address shown: $seesAddress)",
      async ({ path, arrange, body, role, seesAddress }) => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
          id: "member-1",
          teamId: "t1",
          userId: "user-1",
          role,
          joinedAt: new Date("2026-03-23T00:00:00.000Z"),
        });
        arrange();

        const res = await readApp.get(path).set("Authorization", "Bearer sess_admin");

        expect(res.status).toBe(200);
        // Strict: for the other roles the `email` key is absent, not empty.
        expect(res.body).toStrictEqual(body(seesAddress ? person : { id: person.id, name: person.name }));
        // The role is the caller's role in the team that owns the data.
        expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
          where: { teamId_userId: { teamId: "t1", userId: "user-1" } },
        });
      },
    );
  });

  // ---------------------------------------------------------------------------
  // Team invites — IDOR scoping (task 8d46bc7b)
  // ---------------------------------------------------------------------------

  describe("team invites — authz scoping", () => {
    function makeTeamInvite(overrides: Record<string, unknown> = {}) {
      return {
        id: "inv-1",
        teamId: "t1",
        email: null,
        tokenHash: hashValue("inv_abcdef0123456789abcdef01"),
        role: "MEMBER",
        createdBy: "admin-1",
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        usedAt: null,
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        ...overrides,
      };
    }

    function authAs(userId: string, membership: { teamId: string; role: string } | null) {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(
        membership === null
          ? null
          : {
              id: "member-1",
              teamId: membership.teamId,
              userId,
              role: membership.role,
              joinedAt: new Date("2026-03-23T00:00:00.000Z"),
            },
      );
    }

    describe("GET /api/v1/teams/:id/invites", () => {
      it("rejects a non-member with 403 and never queries the invites (cross-tenant list IDOR)", async () => {
        authAs("outsider-1", null);

        const res = await app.get("/api/v1/teams/t1/invites").set("Authorization", "Bearer sess_admin");

        expect(res.status).toBe(403);
        expect(mockedPrisma.teamInvite.findMany).not.toHaveBeenCalled();
      });

      it("rejects a plain MEMBER with 403 (invite payload carries the join token)", async () => {
        authAs("member-1", { teamId: "t1", role: "MEMBER" });

        const res = await app.get("/api/v1/teams/t1/invites").set("Authorization", "Bearer sess_admin");

        expect(res.status).toBe(403);
        expect(mockedPrisma.teamInvite.findMany).not.toHaveBeenCalled();
      });

      it("returns the team's invites for an ADMIN", async () => {
        authAs("admin-1", { teamId: "t1", role: "ADMIN" });
        mockedPrisma.teamInvite.findMany.mockResolvedValueOnce([makeTeamInvite()]);

        const res = await app.get("/api/v1/teams/t1/invites").set("Authorization", "Bearer sess_admin");

        expect(res.status).toBe(200);
        expect(res.body.invites).toHaveLength(1);
        // Neither the join token nor its stored hash is in the list.
        expect(res.body.invites[0]).not.toHaveProperty("token");
        expect(res.body.invites[0]).not.toHaveProperty("tokenHash");
        expect(res.text).not.toContain(hashValue("inv_abcdef0123456789abcdef01"));
        expect(mockedPrisma.teamInvite.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ teamId: "t1" }) }),
        );
      });
    });

    describe("POST /api/v1/teams/:id/invites", () => {
      it("rejects a non-member with 403 and never creates an invite (cross-tenant takeover vector)", async () => {
        mockedConfig.multiTenant = true;
        authAs("outsider-1", null);

        const res = await app
          .post("/api/v1/teams/t1/invites")
          .set("Authorization", "Bearer sess_admin")
          .send({ role: "ADMIN" });

        expect(res.status).toBe(403);
        expect(mockedPrisma.teamInvite.create).not.toHaveBeenCalled();
      });

      it("rejects a plain MEMBER with 403", async () => {
        mockedConfig.multiTenant = true;
        authAs("member-1", { teamId: "t1", role: "MEMBER" });

        const res = await app
          .post("/api/v1/teams/t1/invites")
          .set("Authorization", "Bearer sess_admin")
          .send({ role: "MEMBER" });

        expect(res.status).toBe(403);
        expect(mockedPrisma.teamInvite.create).not.toHaveBeenCalled();
      });

      it("creates an invite for an OWNER", async () => {
        mockedConfig.multiTenant = true;
        authAs("owner-1", { teamId: "t1", role: "OWNER" });
        mockedPrisma.teamInvite.create.mockResolvedValueOnce(makeTeamInvite({ createdBy: "owner-1" }));

        const res = await app
          .post("/api/v1/teams/t1/invites")
          .set("Authorization", "Bearer sess_admin")
          .send({ role: "MEMBER" });

        expect(res.status).toBe(201);
        expect(res.body.invite.teamId).toBe("t1");
      });

      it("returns the clear token once with Cache-Control: no-store, and stores only its SHA-256", async () => {
        mockedConfig.multiTenant = true;
        authAs("owner-1", { teamId: "t1", role: "OWNER" });
        // The row the database hands back is the one that was written, so a log
        // field built from it carries the real stored hash.
        mockedPrisma.teamInvite.create.mockImplementationOnce(
          async ({ data }: { data: Record<string, unknown> }) => makeTeamInvite(data),
        );
        for (const level of [childLog.info, childLog.warn, childLog.error, childLog.debug]) level.mockClear();

        const res = await app
          .post("/api/v1/teams/t1/invites")
          .set("Authorization", "Bearer sess_admin")
          .send({ role: "MEMBER" });

        expect(res.status).toBe(201);
        expect(res.headers["cache-control"]).toBe("no-store");
        const token = res.body.invite.token as string;
        expect(token).toMatch(/^inv_[0-9a-f]{24}$/);
        const stored = mockedPrisma.teamInvite.create.mock.calls[0][0].data;
        expect(stored.tokenHash).toBe(hashValue(token));
        expect(Object.values(stored)).not.toContain(token);
        // The stored hash is not echoed back either.
        expect(res.body.invite).not.toHaveProperty("tokenHash");
        expect(res.text).not.toContain(stored.tokenHash);
        // No log line, at any level, carries the clear token or its hash.
        const logged = JSON.stringify(
          [childLog.info, childLog.warn, childLog.error, childLog.debug].map((level) => level.mock.calls),
        );
        expect(logged).toContain("Invite created");
        expect(logged).not.toContain(token);
        expect(logged).not.toContain(stored.tokenHash);
      });
    });

    describe("DELETE /api/v1/invites/:id", () => {
      it("returns 404 when the invite does not exist", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(null);

        const res = await app.delete("/api/v1/invites/missing").set("Authorization", "Bearer sess_admin");

        expect(res.status).toBe(404);
        expect(mockedPrisma.teamInvite.deleteMany).not.toHaveBeenCalled();
      });

      it("answers a caller who is not a member of the invite's team like an unknown invite (404) and never deletes (cross-tenant revoke IDOR)", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "outsider-1" }));
        mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeTeamInvite({ teamId: "t1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

        const res = await app.delete("/api/v1/invites/inv-1").set("Authorization", "Bearer sess_admin");

        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "Invite not found" });
        expect(mockedPrisma.teamInvite.deleteMany).not.toHaveBeenCalled();
      });

      // The status of a revoke must not tell a caller whether an invite id
      // exists, inside the team any more than across teams: every member
      // without the manage role gets the unknown-id answer for every id.
      describe.each(["MEMBER", "VIEWER"] as const)("a %s of the invite's team (no manage role)", (role) => {
        it("gets the unknown-invite 404, body for body, for an existing invite and never deletes", async () => {
          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "member-1" }));
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeTeamInvite({ teamId: "t1" }));
          mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
            id: "member-1",
            teamId: "t1",
            userId: "member-1",
            role,
            joinedAt: new Date("2026-03-23T00:00:00.000Z"),
          });
          const existing = await app
            .delete("/api/v1/invites/inv-1")
            .set("Authorization", "Bearer sess_admin");

          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "member-1" }));
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(null);
          const unknown = await app
            .delete("/api/v1/invites/missing")
            .set("Authorization", "Bearer sess_admin");

          expect(unknown.status).toBe(404);
          expect(existing.status).toBe(unknown.status);
          expect(existing.body).toEqual({ error: "Invite not found" });
          expect(existing.text).toBe(unknown.text);
          expect(mockedPrisma.teamInvite.deleteMany).not.toHaveBeenCalled();
        });

        it("gets the same 404 for an invite id that does not exist", async () => {
          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "member-1" }));
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(null);

          const res = await app.delete("/api/v1/invites/missing").set("Authorization", "Bearer sess_admin");

          expect(res.status).toBe(404);
          expect(res.body).toEqual({ error: "Invite not found" });
          expect(mockedPrisma.teamInvite.deleteMany).not.toHaveBeenCalled();
        });
      });

      describe.each(["OWNER", "ADMIN"] as const)("an %s of the invite's team (manage role)", (role) => {
        it("keeps 204 for an existing invite and the same 404 body as before for an unknown id", async () => {
          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "mgr-1" }));
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeTeamInvite({ teamId: "t1" }));
          mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
            id: "member-1",
            teamId: "t1",
            userId: "mgr-1",
            role,
            joinedAt: new Date("2026-03-23T00:00:00.000Z"),
          });
          mockedPrisma.teamInvite.deleteMany.mockResolvedValueOnce({ count: 1 });
          const existing = await app
            .delete("/api/v1/invites/inv-1")
            .set("Authorization", "Bearer sess_admin");

          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "mgr-1" }));
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(null);
          const unknown = await app
            .delete("/api/v1/invites/missing")
            .set("Authorization", "Bearer sess_admin");

          expect(existing.status).toBe(204);
          expect(unknown.status).toBe(404);
          expect(unknown.body).toEqual({ error: "Invite not found" });
          expect(mockedPrisma.teamInvite.deleteMany).toHaveBeenCalledExactlyOnceWith({
            where: { id: "inv-1", teamId: "t1" },
          });
        });
      });

      it("revokes the invite for an ADMIN of the invite's team, scoped to that team", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "admin-1" }));
        mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeTeamInvite({ teamId: "t1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
          id: "member-1",
          teamId: "t1",
          userId: "admin-1",
          role: "ADMIN",
          joinedAt: new Date("2026-03-23T00:00:00.000Z"),
        });
        mockedPrisma.teamInvite.deleteMany.mockResolvedValueOnce({ count: 1 });

        const res = await app.delete("/api/v1/invites/inv-1").set("Authorization", "Bearer sess_admin");

        expect(res.status).toBe(204);
        expect(mockedPrisma.teamInvite.deleteMany).toHaveBeenCalledWith({
          where: { id: "inv-1", teamId: "t1" },
        });
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Invite accept - error answers (the route must never echo raw Prisma text)
  // ---------------------------------------------------------------------------

  describe("POST /api/v1/invites/:token/accept - error answers", () => {
    const TOKEN = "inv_accept_test_token_0001";

    function makeAcceptInvite(overrides: Record<string, unknown> = {}) {
      return {
        id: "inv-accept-1",
        teamId: "t1",
        email: null,
        tokenHash: hashValue(TOKEN),
        role: "MEMBER",
        createdBy: "admin-1",
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        usedAt: null,
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
        ...overrides,
      };
    }

    function authAsAccepter() {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-9" }));
    }

    // The interactive $transaction callback gets the same mock object as its
    // tx client, and the guarded consume passes, so the test controls what
    // the membership create answers.
    function openTransaction() {
      mockedPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn(mockedPrisma),
      );
      mockedPrisma.teamInvite.updateMany.mockResolvedValue({ count: 1 });
      // The creator check inside the transaction reads this invite's creator
      // ("admin-1") as an ACTIVE OWNER of t1. Both reads answer by the teamId
      // and user id they were asked for, so the accepting user's own lookups
      // (a queued null or member row) keep their own answers, and a role the
      // creator holds only in another team is not read as t1's.
      mockedPrisma.teamMember.findUnique.mockImplementation(
        async (args: { where: { teamId_userId?: { teamId: string; userId: string } } }) =>
          args.where.teamId_userId?.userId === "admin-1" && args.where.teamId_userId.teamId === "t1"
            ? {
                id: "member-creator",
                teamId: "t1",
                userId: "admin-1",
                role: "OWNER",
                joinedAt: new Date("2026-03-23T00:00:00.000Z"),
              }
            : null,
      );
      mockedPrisma.user.findUnique.mockImplementation(
        async (args: { where: { id: string } }) =>
          args.where.id === "admin-1" ? makeUser({ id: "admin-1", role: "ADMIN", status: "ACTIVE" }) : null,
      );
    }

    function postAccept() {
      return app.post(`/api/v1/invites/${TOKEN}/accept`).set("Authorization", "Bearer sess_admin");
    }

    // A real P2002 message is multi-line and quotes the server's source path
    // with a code excerpt; this fake carries the same shape so the test fails
    // if any part of it reaches the client.
    function prismaP2002() {
      const error = new Error(
        [
          "Unique constraint failed on the fields: (`teamId`,`userId`)",
          "Invalid `prisma.teamMember.create()` invocation in",
          "/srv/telerithm/backend/src/services/team/team-service.ts:392:34",
          "",
          "  389   await tx.teamMember.create(",
          "\u2192 390     { data: { teamId, userId, role } },",
        ].join("\n"),
      ) as Error & { code: string };
      error.name = "PrismaClientKnownRequestError";
      error.code = "P2002";
      return error;
    }

    it("finds the invite by the hash of the presented token, and answers 400 for the stored hash itself", async () => {
      mockedPrisma.session.findUnique.mockResolvedValue(makeSession({ userId: "user-9" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValue(null);
      openTransaction();
      mockedPrisma.team.findUniqueOrThrow.mockResolvedValue({
        id: "t1",
        name: "Team",
        slug: "team",
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
      });
      mockedPrisma.teamInvite.findUnique.mockImplementation(async (args: { where: { tokenHash: string } }) =>
        args.where.tokenHash === hashValue(TOKEN) ? makeAcceptInvite() : null,
      );

      const bad = await app
        .post(`/api/v1/invites/${hashValue(TOKEN)}/accept`)
        .set("Authorization", "Bearer sess_admin");
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: "Invalid invite token" });

      const good = await postAccept();
      expect(good.status).toBe(200);
      expect(mockedPrisma.teamInvite.findUnique).toHaveBeenLastCalledWith({
        where: { tokenHash: hashValue(TOKEN) },
      });
    });

    it("answers a P2002 from the membership create with 400 Already a member, without any Prisma text", async () => {
      authAsAccepter();
      mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeAcceptInvite());
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      openTransaction();
      mockedPrisma.teamMember.create.mockRejectedValueOnce(prismaP2002());

      const res = await postAccept();

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Already a member of this team" });
      expect(res.text).not.toContain("P2002");
      expect(res.text).not.toContain("/srv/telerithm");
      expect(res.text).not.toContain("teamMember");
      expect(res.text).not.toContain(TOKEN);
      // The conflict is an expected outcome, not an unexpected failure: no
      // server-side error log either way about it.
      expect(childLog.error).not.toHaveBeenCalled();
    });

    it("answers 400 with Invite already used when a concurrent accept won the consume race, creating no membership", async () => {
      authAsAccepter();
      mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeAcceptInvite());
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      openTransaction();
      // The guarded consume matches zero rows: another request flipped usedAt
      // first. The invite is unexpired, so the race branch reports the loss
      // as already-used, and the typed error keeps it a 400.
      mockedPrisma.teamInvite.updateMany.mockResolvedValueOnce({ count: 0 });

      const res = await postAccept();

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Invite already used" });
      expect(mockedPrisma.teamMember.create).not.toHaveBeenCalled();
      expect(childLog.error).not.toHaveBeenCalled();
    });

    it("answers 400 with Invite expired when the invite crosses its expiry between the pre-check and the consume", async () => {
      // Only Date is faked: the HTTP request itself still runs on real timers.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const base = new Date("2026-01-01T00:00:00.000Z").getTime();
        vi.setSystemTime(base);
        authAsAccepter();
        mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(
          makeAcceptInvite({ expiresAt: new Date(base + 50) }),
        );
        // The clock crosses expiresAt while the membership lookup is in
        // flight, so the consume's now is already past it; the guarded
        // updateMany matches nothing (count 0) and the race branch reports
        // expiry as a 400.
        mockedPrisma.teamMember.findUnique.mockImplementationOnce(async () => {
          vi.advanceTimersByTime(100);
          return null;
        });
        openTransaction();
        mockedPrisma.teamInvite.updateMany.mockResolvedValueOnce({ count: 0 });

        const res = await postAccept();

        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "Invite expired" });
        expect(mockedPrisma.teamMember.create).not.toHaveBeenCalled();
        expect(childLog.error).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("answers an unexpected failure with a generic 500, without its text, and logs the error", async () => {
      const unexpected = new Error(
        [
          "boom from deep inside",
          "    at acceptInvite (/srv/telerithm/backend/src/services/team/team-service.ts:392:34)",
          "    at Layer.handle (/srv/telerithm/backend/node_modules/express/lib/router/layer.js:95:5)",
        ].join("\n"),
      );
      authAsAccepter();
      mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeAcceptInvite());
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      openTransaction();
      mockedPrisma.teamMember.create.mockRejectedValueOnce(unexpected);

      const res = await postAccept();

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Could not accept the invite" });
      expect(res.text).not.toContain("boom from deep inside");
      expect(res.text).not.toContain("/srv/telerithm");
      expect(res.text).not.toContain(TOKEN);
      // The details go to the server log: the router logger was called with
      // the error, and the invite token is not part of what was logged.
      expect(childLog.error).toHaveBeenCalledWith(expect.objectContaining({ err: unexpected }), expect.any(String));
      for (const call of childLog.error.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(TOKEN);
      }
    });

    it("answers 500 (not 400) when a plain Error happens to carry an expected rejection message: the type decides, not the text", async () => {
      // team.findUniqueOrThrow runs after the transaction, never as an invite
      // rejection. A plain Error carrying a rejection's wording here is a
      // coincidental collision (or a leaked internal), so it must stay a
      // generic 500 with the message suppressed, exactly like any other
      // unexpected failure. Only an InviteRejectedError gets its message out.
      authAsAccepter();
      mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeAcceptInvite());
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      openTransaction();
      mockedPrisma.teamMember.create.mockResolvedValueOnce({ id: "member-1" });
      mockedPrisma.team.findUniqueOrThrow.mockRejectedValueOnce(new Error("Invite already used"));

      const res = await postAccept();

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Could not accept the invite" });
      expect(res.text).not.toContain("Invite already used");
      expect(res.text).not.toContain(TOKEN);
      expect(childLog.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.objectContaining({ message: "Invite already used" }) }),
        expect.any(String),
      );
    });

    // Every deliberate rejection acceptInvite throws keeps its existing
    // 400 + message answer: the no-leak mapping must not touch them.
    describe.each([
      {
        name: "unknown token",
        seed: () => mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(null),
        message: "Invalid invite token",
      },
      {
        name: "already-used token",
        seed: () =>
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(
            makeAcceptInvite({ usedAt: new Date("2026-06-01T00:00:00.000Z") }),
          ),
        message: "Invite already used",
      },
      {
        name: "expired token",
        seed: () =>
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(
            makeAcceptInvite({ expiresAt: new Date(Date.now() - 1000) }),
          ),
        message: "Invite expired",
      },
      {
        name: "email-restricted invite for another user",
        seed: () => {
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeAcceptInvite({ email: "target@team-a.com" }));
          mockedPrisma.user.findUnique.mockResolvedValueOnce(makeUser({ id: "user-9", email: "someone-else@x.com" }));
        },
        message: "Invite is for a different email",
      },
      {
        name: "user who is already a member",
        seed: () => {
          mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeAcceptInvite());
          mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
            id: "member-1",
            teamId: "t1",
            userId: "user-9",
            role: "MEMBER",
            joinedAt: new Date("2026-03-23T00:00:00.000Z"),
          });
        },
        message: "Already a member of this team",
      },
    ])("keeps the existing answer for the $name", ({ seed, message }) => {
      it("answers 400 with the same message as before and logs nothing", async () => {
        authAsAccepter();
        seed();

        const res = await postAccept();

        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: message });
        expect(childLog.error).not.toHaveBeenCalled();
      });
    });

    it("still answers 200 with the team when the accept succeeds", async () => {
      authAsAccepter();
      mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(makeAcceptInvite());
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      openTransaction();
      mockedPrisma.teamMember.create.mockResolvedValueOnce({ id: "member-1" });
      mockedPrisma.team.findUniqueOrThrow.mockResolvedValueOnce({
        id: "t1",
        name: "Team One",
        slug: "team-one",
        createdAt: new Date("2026-03-23T00:00:00.000Z"),
      });

      const res = await postAccept();

      expect(res.status).toBe(200);
      expect(res.body.team).toEqual({
        id: "t1",
        name: "Team One",
        slug: "team-one",
        createdAt: "2026-03-23T00:00:00.000Z",
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Alert incidents — authz scoping (task a31d9526)
  // ---------------------------------------------------------------------------

  describe("alert incidents — authz scoping", () => {
    const MEMBERSHIP = {
      id: "member-1",
      teamId: "t1",
      userId: "user-1",
      role: "MEMBER",
      joinedAt: new Date("2026-03-23T00:00:00.000Z"),
    };

    function seedIncident(teamId = "t1") {
      mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce({ rule: { teamId } });
    }

    it("acknowledge: 404 when the incident does not exist", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));

      const res = await app
        .post("/api/v1/alerts/incidents/missing/acknowledge")
        .set("Authorization", "Bearer sess_admin")
        .send({});

      expect(res.status).toBe(404);
      expect(mockedPrisma.alertIncident.update).not.toHaveBeenCalled();
    });

    it("acknowledge: 404 for a non-member of the incident's team, no mutation (cross-tenant IDOR)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedIncident("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .post("/api/v1/alerts/incidents/inc-1/acknowledge")
        .set("Authorization", "Bearer sess_admin")
        .send({});

      // Same answer as an unknown id: the status does not reveal that the incident exists.
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Incident not found" });
      expect(mockedPrisma.alertIncident.update).not.toHaveBeenCalled();
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "t1", userId: "user-1" } },
      });
    });

    it("acknowledge: 200 for a team member, mutation runs", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedIncident("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(MEMBERSHIP);
      mockedPrisma.alertIncident.findFirst.mockResolvedValueOnce({ id: "inc-1", status: "OPEN" });
      mockedPrisma.alertIncident.update.mockResolvedValueOnce({ id: "inc-1", status: "ACKNOWLEDGED" });
      mockedPrisma.incidentEvent.create.mockResolvedValueOnce({ id: "ev-1" });

      const res = await app
        .post("/api/v1/alerts/incidents/inc-1/acknowledge")
        .set("Authorization", "Bearer sess_admin")
        .send({ comment: "on it" });

      expect(res.status).toBe(200);
      expect(res.body.incident.status).toBe("ACKNOWLEDGED");
      expect(mockedPrisma.alertIncident.findFirst).toHaveBeenCalledWith({
        where: { id: "inc-1", rule: { teamId: "t1" } },
        select: { id: true, status: true },
      });
    });

    it("resolve: 404 for a non-member, no mutation", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedIncident("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .post("/api/v1/alerts/incidents/inc-1/resolve")
        .set("Authorization", "Bearer sess_admin")
        .send({});

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Incident not found" });
      expect(mockedPrisma.alertIncident.update).not.toHaveBeenCalled();
    });

    it("reopen: 404 for a non-member, no mutation", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedIncident("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .post("/api/v1/alerts/incidents/inc-1/reopen")
        .set("Authorization", "Bearer sess_admin")
        .send({});

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Incident not found" });
      expect(mockedPrisma.alertIncident.update).not.toHaveBeenCalled();
    });

    it("timeline: a non-member gets the unknown-incident 404, events never queried (cross-tenant disclosure)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedIncident("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .get("/api/v1/alerts/incidents/inc-1/timeline")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Incident not found" });
      expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
    });

    it("timeline: 200 for a team member with the team-scoped where clause", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedIncident("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(MEMBERSHIP);
      mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce([]);

      const res = await app
        .get("/api/v1/alerts/incidents/inc-1/timeline")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(200);
      expect(mockedPrisma.incidentEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { incidentId: "inc-1", incident: { rule: { teamId: "t1" } } },
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Incident timeline - pagination (limit, cursor, nextCursor, VIEWER read)
  //
  // This block needs a dozen more shared-app requests than the file made
  // before, and the general per-IP limiter (200 a minute) was already nearly
  // spent by the tests ahead of it: a later test on the shared app then
  // answers 429. So it gets its own app instance with a fresh limiter, the
  // same pattern as the per-route auth audit below.
  // ---------------------------------------------------------------------------

  describe("incident timeline: pagination", () => {
    let timelineServer: Server;
    let timelineApp: supertest.Agent;

    beforeAll(async () => {
      const { createApp } = await import("../../src/app.js");
      timelineServer = await new Promise<Server>((resolve, reject) => {
        const s = createApp().listen(0);
        s.once("listening", () => resolve(s));
        s.once("error", reject);
      });
      timelineApp = supertest(timelineServer);
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => timelineServer.close(() => resolve()));
    });

    const MEMBERSHIP = {
      id: "member-1",
      teamId: "t1",
      userId: "user-1",
      role: "MEMBER",
      joinedAt: new Date("2026-03-23T00:00:00.000Z"),
    };

    // Auth for one timeline request: live session, incident of team t1, and
    // membership of the session's user in t1.
    function openTimeline(role = "MEMBER") {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce({ rule: { teamId: "t1" } });
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({ ...MEMBERSHIP, role });
    }

    const get = (qs: string) =>
      timelineApp.get(`/api/v1/alerts/incidents/inc-1/timeline${qs}`).set("Authorization", "Bearer sess_admin");

    function timelineEvent(id: string, createdAt: string) {
      return {
        id,
        incidentId: "inc-1",
        action: "ACKNOWLEDGED",
        createdAt: new Date(createdAt),
        user: { id: "user-1", name: "Test User", email: "user@test.com" },
      };
    }

    // The route's cursor shape: base64url of "<incidentId>:<createdAt ISO>:<id>".
    function encodeCursor(incidentId: string, createdAt: Date, id: string): string {
      return Buffer.from(`${incidentId}:${createdAt.toISOString()}:${id}`, "utf8").toString("base64url");
    }

    // A cursor from raw parts, for the shapes the route must refuse.
    function rawCursor(incidentId: string, timestamp: string, id: string): string {
      return Buffer.from(`${incidentId}:${timestamp}:${id}`, "utf8").toString("base64url");
    }

    function timelineCursorWhere(createdAt: Date, id: string) {
      return expect.objectContaining({
        where: {
          incidentId: "inc-1",
          incident: { rule: { teamId: "t1" } },
          createdAt: { gte: createdAt },
          OR: [
            { createdAt: { gt: createdAt } },
            { AND: [{ createdAt }, { id: { gt: id } }] },
          ],
        },
      });
    }

    it("no limit asks for the default page size plus the probe row", async () => {
      openTimeline();
      mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce([]);

      const res = await get("");

      expect(res.status).toBe(200);
      expect(mockedPrisma.incidentEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 101, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
      );
      expect(res.body).toEqual({ events: [], nextCursor: null });
    });

    it("a full page returns limit events and a nextCursor over the last returned row", async () => {
      openTimeline();
      const rows = [
        timelineEvent("ev-1", "2026-01-01T00:00:00.000Z"),
        timelineEvent("ev-2", "2026-01-02T00:00:00.000Z"),
        timelineEvent("ev-3", "2026-01-03T00:00:00.000Z"),
      ];
      mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce(rows);

      const res = await get("?limit=2");

      expect(res.status).toBe(200);
      // The service is asked for limit + 1 rows so it can tell a last page.
      expect(mockedPrisma.incidentEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 3 }));
      expect(res.body.events.map((e: { id: string }) => e.id)).toEqual(["ev-1", "ev-2"]);
      expect(res.body.nextCursor).toBe(encodeCursor("inc-1", rows[1].createdAt, "ev-2"));
    });

    it("an exactly-full request (limit rows returned) ends with nextCursor null", async () => {
      openTimeline();
      // Exactly limit rows back (the +1 probe row absent): the last page.
      const rows = [
        timelineEvent("ev-1", "2026-01-01T00:00:00.000Z"),
        timelineEvent("ev-2", "2026-01-02T00:00:00.000Z"),
      ];
      mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce(rows);

      const res = await get("?limit=2");

      expect(res.status).toBe(200);
      expect(res.body.events).toHaveLength(2);
      expect(res.body.nextCursor).toBeNull();
    });

    it("a limit equal to MAX_PAGE_SIZE answers 200 and asks for one more row", async () => {
      openTimeline();
      mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce([]);

      const res = await get(`?limit=${mockedConfig.maxPageSize}`);

      expect(res.status).toBe(200);
      expect(mockedPrisma.incidentEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: mockedConfig.maxPageSize + 1 }),
      );
    });

    it("a cursor resumes after its row and the short page ends with nextCursor null", async () => {
      openTimeline();
      mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce([timelineEvent("ev-3", "2026-01-03T00:00:00.000Z")]);
      const cursor = encodeCursor("inc-1", new Date("2026-01-02T00:00:00.000Z"), "ev-2");

      const res = await get(`?limit=2&cursor=${cursor}`);

      expect(res.status).toBe(200);
      expect(mockedPrisma.incidentEvent.findMany).toHaveBeenCalledWith(
        timelineCursorWhere(new Date("2026-01-02T00:00:00.000Z"), "ev-2"),
      );
      expect(res.body.events.map((e: { id: string }) => e.id)).toEqual(["ev-3"]);
      expect(res.body.nextCursor).toBeNull();
    });

    it("a well-formed cursor from another incident answers 400 before any query", async () => {
      openTimeline();
      const foreign = encodeCursor("inc-2", new Date("2026-05-05T00:00:00.000Z"), "ev-of-other-incident");

      const res = await get(`?cursor=${foreign}`);

      expect(res.status).toBe(400);
      // The incident id is part of the cursor, so a foreign one is refused
      // with the same body as an undecodable cursor, before any query.
      expect(res.body).toEqual({ error: "Invalid cursor" });
      expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
    });

    it("a cursor whose timestamp does not parse answers 400 before any query", async () => {
      openTimeline();

      const res = await get(`?cursor=${rawCursor("inc-1", "x", "ev-1")}`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Invalid cursor" });
      expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
    });

    it("a cursor with an empty event id answers 400 before any query", async () => {
      openTimeline();

      const res = await get(`?cursor=${rawCursor("inc-1", "2026-01-01T00:00:00.000Z", "")}`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Invalid cursor" });
      expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
    });

    it("a cursor whose timestamp is not the exact round-tripping ISO form answers 400", async () => {
      openTimeline();

      // Parses fine but does not round-trip: the route writes .000Z
      // milliseconds, and a non-canonical timestamp is not accepted back.
      const res = await get(`?cursor=${rawCursor("inc-1", "2026-01-01T00:00:00Z", "ev-1")}`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Invalid cursor" });
      expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ["-271821-04-20T00:00:00.000Z"],
      ["+275760-09-13T00:00:00.000Z"],
      ["+010000-01-01T00:00:00.000Z"],
      ["1969-12-31T23:59:59.999Z"],
    ])(
      "a cursor with the out-of-range timestamp %s answers 400 before any query",
      async (timestamp) => {
        openTimeline();

        // These parse and round-trip, but the year range (1970 to 9999)
        // refuses them before the query: extended years make the database
        // driver throw, and the two edge rows pin both bounds exactly.
        const res = await get(`?cursor=${rawCursor("inc-1", timestamp, "x")}`);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "Invalid cursor" });
        expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
      },
    );

    it("an undecodable cursor answers 400 before any query", async () => {
      openTimeline();

      const res = await get("?cursor=not-a-cursor");

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Invalid cursor" });
      expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
    });

    it("a limit above MAX_PAGE_SIZE answers 400 with the search limit message", async () => {
      openTimeline();

      const res = await get("?limit=501");

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "limit exceeds maximum of 500" });
      expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
    });

    it.each([["0"], ["-1"], ["1.5"], ["abc"], [""]])(
      "limit=%s answers 400 before any query",
      async (raw) => {
        openTimeline();

        const res = await get(`?limit=${raw}`);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "limit must be a positive integer" });
        expect(mockedPrisma.incidentEvent.findMany).not.toHaveBeenCalled();
      },
    );

    it("a VIEWER member of the incident's team still reads it", async () => {
      openTimeline("VIEWER");
      mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce([timelineEvent("ev-1", "2026-01-01T00:00:00.000Z")]);

      const res = await get("");

      expect(res.status).toBe(200);
      expect(res.body.events).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Alert rules — mute/unmute authz scoping (task d290bcbc)
  // ---------------------------------------------------------------------------

  describe("alert-rule mute/unmute — authz scoping", () => {
    const MEMBERSHIP = {
      id: "member-1",
      teamId: "t1",
      userId: "user-1",
      role: "MEMBER",
      joinedAt: new Date("2026-03-23T00:00:00.000Z"),
    };

    function seedRule(teamId = "t1") {
      mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId });
    }

    it("mute: 404 when the rule does not exist, no update", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));

      const res = await app
        .post("/api/v1/alerts/rules/missing/mute")
        .set("Authorization", "Bearer sess_admin")
        .send({ durationMinutes: 30 });

      expect(res.status).toBe(404);
      expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
    });

    it("mute: 404 for a non-member of the rule's team, no update (cross-tenant alert suppression)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedRule("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .post("/api/v1/alerts/rules/rule-1/mute")
        .set("Authorization", "Bearer sess_admin")
        .send({ durationMinutes: 30 });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Alert rule not found" });
      expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "t1", userId: "user-1" } },
      });
    });

    it("mute: 200 for a team member, update team-scoped", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedRule("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(MEMBERSHIP);
      mockedPrisma.alertRule.update.mockResolvedValueOnce({
        id: "rule-1",
        muteUntil: new Date("2026-07-12T01:00:00.000Z"),
      });

      const res = await app
        .post("/api/v1/alerts/rules/rule-1/mute")
        .set("Authorization", "Bearer sess_admin")
        .send({ durationMinutes: 30 });

      expect(res.status).toBe(200);
      expect(res.body.rule.id).toBe("rule-1");
      expect(mockedPrisma.alertRule.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "rule-1", teamId: "t1" } }),
      );
    });

    it("unmute: 404 for a non-member of the rule's team, no update", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedRule("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .post("/api/v1/alerts/rules/rule-1/unmute")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Alert rule not found" });
      expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
      // The gate must authorize against the RULE's team, not anything the
      // caller supplies.
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "t1", userId: "user-1" } },
      });
    });

    it("unmute: 404 when the rule does not exist, no update", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));

      const res = await app
        .post("/api/v1/alerts/rules/missing/unmute")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
    });

    it("unmute: 200 for a team member, update team-scoped, muteUntil cleared", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      seedRule("t1");
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(MEMBERSHIP);
      mockedPrisma.alertRule.update.mockResolvedValueOnce({ id: "rule-1", muteUntil: null });

      const res = await app
        .post("/api/v1/alerts/rules/rule-1/unmute")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(200);
      expect(res.body.rule.muteUntil).toBeNull();
      expect(mockedPrisma.alertRule.update).toHaveBeenCalledWith({
        where: { id: "rule-1", teamId: "t1" },
        data: { muteUntil: null },
      });
    });

    it("mute: a malformed body is still rejected with 400 before any authz work", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));

      const res = await app
        .post("/api/v1/alerts/rules/rule-1/mute")
        .set("Authorization", "Bearer sess_admin")
        .send({ durationMinutes: "forever" });

      expect(res.status).toBe(400);
      expect(mockedPrisma.alertRule.findUnique).not.toHaveBeenCalled();
      expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Maintenance windows — delete authz scoping (task b8ffcdfa)
  // ---------------------------------------------------------------------------

  describe("maintenance-window delete — authz scoping", () => {
    const MEMBERSHIP = {
      id: "member-1",
      teamId: "t1",
      userId: "user-1",
      role: "MEMBER",
      joinedAt: new Date("2026-03-23T00:00:00.000Z"),
    };

    it("404 when the window does not exist, no delete", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));

      const res = await app
        .delete("/api/v1/maintenance-windows/missing")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(mockedPrisma.maintenanceWindow.delete).not.toHaveBeenCalled();
    });

    it("404 for a non-member of the window's team, no delete (cross-tenant deletion)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.maintenanceWindow.findUnique.mockResolvedValueOnce({ teamId: "t1" });
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await app
        .delete("/api/v1/maintenance-windows/mw-1")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Maintenance window not found" });
      expect(mockedPrisma.maintenanceWindow.delete).not.toHaveBeenCalled();
      // The gate must authorize against the WINDOW's team, not anything the
      // caller supplies.
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "t1", userId: "user-1" } },
      });
    });

    it("204 for a member of the window's team, delete team-scoped", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.maintenanceWindow.findUnique.mockResolvedValueOnce({ teamId: "t1" });
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(MEMBERSHIP);
      mockedPrisma.maintenanceWindow.delete.mockResolvedValueOnce({ id: "mw-1" });

      const res = await app
        .delete("/api/v1/maintenance-windows/mw-1")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(204);
      expect(mockedPrisma.maintenanceWindow.delete).toHaveBeenCalledWith({
        where: { id: "mw-1", teamId: "t1" },
      });
    });

    it("maps P2025 to 404 when the window vanishes between the check and the delete", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.maintenanceWindow.findUnique.mockResolvedValueOnce({ teamId: "t1" });
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(MEMBERSHIP);
      const notFound = Object.assign(new Error("Record to delete does not exist."), {
        code: "P2025",
      });
      mockedPrisma.maintenanceWindow.delete.mockRejectedValueOnce(notFound);

      const res = await app
        .delete("/api/v1/maintenance-windows/mw-1")
        .set("Authorization", "Bearer sess_admin");

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Maintenance window not found");
    });
  });
  // ---------------------------------------------------------------------------
  // VIEWER is read-only on team-scoped writes (task 2a52b2b1)
  // ---------------------------------------------------------------------------

  describe("team write role: VIEWER is read-only", () => {
    // This block makes ~40 requests; the app's general rate limiter (200 per
    // minute per client, with its state held per app instance) is already
    // close to exhausted by the rest of the file, so it runs against its own
    // app instance with a fresh limiter instead of the shared one.
    let writeApp: supertest.Agent;
    let writeServer: Server;

    beforeAll(async () => {
      const { createApp } = await import("../../src/app.js");
      writeServer = await new Promise<Server>((resolve, reject) => {
        const s = createApp().listen(0);
        s.once("listening", () => resolve(s));
        s.once("error", reject);
      });
      writeApp = supertest(writeServer);
    });

    afterAll(async () => {
      if (!writeServer) return;
      await new Promise<void>((resolve, reject) => {
        writeServer.close((err) => (err ? reject(err) : resolve()));
      });
    });

    type Role = "OWNER" | "ADMIN" | "MEMBER" | "VIEWER";

    function membership(role: Role) {
      return {
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role,
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      };
    }

    // One case per team-scoped write route. `arrange` seeds the resource
    // lookups the handler needs after the gate (the membership row, whose role
    // is the thing under test, is seeded by the test itself); `mutations` are
    // the Prisma mocks that must stay untouched when the gate refuses.
    interface WriteCase {
      name: string;
      group: string;
      send: () => supertest.Test;
      arrange: () => void;
      mutations: () => Array<ReturnType<typeof vi.fn>>;
      successStatus: number;
    }

    const authed = (req: supertest.Test) => req.set("Authorization", "Bearer sess_admin");

    const validRuleBody = {
      name: "Timeouts",
      query: "timeout",
      condition: "GREATER_THAN",
      threshold: 5,
      windowMinutes: 10,
    };

    const makeRuleRow = (overrides: Record<string, unknown> = {}) => ({
      id: "rule-1",
      teamId: "t1",
      name: "Timeouts",
      description: null,
      query: "timeout",
      queryType: "SQL",
      condition: "GREATER_THAN",
      threshold: 5,
      windowMinutes: 10,
      enabled: true,
      muteUntil: null,
      createdAt: new Date("2026-03-23T00:00:00.000Z"),
      updatedAt: new Date("2026-03-23T00:00:00.000Z"),
      ...overrides,
    });

    // The digest the backend stores for an ingest key (lowercase hex SHA-256).
    const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

    // What the create and rotate writes put into the row, echoed back like the
    // database returns it. The clear key is not part of the row.
    const rowFromWrite = (data: Record<string, unknown>) => makeSourceRow({ ...data });

    // True when no captured log call of any level carries one of the values.
    const logsCarryNone = (...values: string[]) =>
      (["info", "warn", "error", "debug"] as const).every((level) =>
        childLog[level].mock.calls.every((call) => values.every((v) => !JSON.stringify(call).includes(v))),
      );

    const makeSourceRow = (overrides: Record<string, unknown> = {}) => ({
      id: "src-1",
      teamId: "t1",
      name: "web",
      type: "HTTP",
      config: {},
      retentionDays: 7,
      apiKeyHash: sha256Hex("lf_key"),
      keyHint: "****",
      createdAt: new Date("2026-03-23T00:00:00.000Z"),
      ...overrides,
    });

    const writeCases: WriteCase[] = [
      {
        name: "POST /sources",
        group: "sources",
        send: () =>
          authed(writeApp.post("/api/v1/sources")).send({ teamId: "t1", name: "web", type: "HTTP" }),
        arrange: () => {
          mockedPrisma.logSource.create.mockResolvedValueOnce({
            id: "src-1",
            teamId: "t1",
            name: "web",
            type: "HTTP",
            config: {},
            retentionDays: 7,
            apiKeyHash: sha256Hex("lf_key"),
            keyHint: "****",
            createdAt: new Date("2026-03-23T00:00:00.000Z"),
          });
        },
        mutations: () => [mockedPrisma.logSource.create],
        successStatus: 201,
      },
      {
        name: "PUT /sources/:id",
        group: "sources",
        send: () => authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "renamed" }),
        arrange: () => {
          mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.logSource.update.mockResolvedValueOnce(makeSourceRow({ name: "renamed" }));
        },
        mutations: () => [mockedPrisma.logSource.update],
        successStatus: 200,
      },
      {
        name: "POST /alerts/rules/:id/mute",
        group: "rule mute/unmute",
        send: () => authed(writeApp.post("/api/v1/alerts/rules/rule-1/mute")).send({ durationMinutes: 30 }),
        arrange: () => {
          mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.alertRule.update.mockResolvedValueOnce({ id: "rule-1", muteUntil: new Date() });
        },
        mutations: () => [mockedPrisma.alertRule.update],
        successStatus: 200,
      },
      {
        name: "POST /alerts/rules/:id/unmute",
        group: "rule mute/unmute",
        send: () => authed(writeApp.post("/api/v1/alerts/rules/rule-1/unmute")),
        arrange: () => {
          mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.alertRule.update.mockResolvedValueOnce({ id: "rule-1", muteUntil: null });
        },
        mutations: () => [mockedPrisma.alertRule.update],
        successStatus: 200,
      },
      {
        name: "POST /alerts/rules",
        group: "rule create/update/delete",
        send: () => authed(writeApp.post("/api/v1/alerts/rules")).send({ teamId: "t1", ...validRuleBody }),
        arrange: () => {
          mockedPrisma.alertRule.create.mockResolvedValueOnce(makeRuleRow());
        },
        mutations: () => [mockedPrisma.alertRule.create],
        successStatus: 201,
      },
      {
        name: "PUT /alerts/rules/:id",
        group: "rule create/update/delete",
        send: () => authed(writeApp.put("/api/v1/alerts/rules/rule-1")).send({ enabled: false }),
        arrange: () => {
          mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.alertRule.update.mockResolvedValueOnce(makeRuleRow({ enabled: false }));
        },
        mutations: () => [mockedPrisma.alertRule.update],
        successStatus: 200,
      },
      {
        name: "DELETE /alerts/rules/:id",
        group: "rule create/update/delete",
        send: () => authed(writeApp.delete("/api/v1/alerts/rules/rule-1")),
        arrange: () => {
          mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.alertRule.delete.mockResolvedValueOnce(makeRuleRow());
        },
        mutations: () => [mockedPrisma.alertRule.delete, mockedPrisma.alertSubscription.deleteMany],
        successStatus: 204,
      },
      {
        name: "POST /maintenance-windows",
        group: "maintenance-windows",
        send: () =>
          authed(writeApp.post("/api/v1/maintenance-windows")).send({
            teamId: "t1",
            name: "Deploy freeze",
            startsAt: "2026-07-01T00:00:00.000Z",
            endsAt: "2026-07-01T01:00:00.000Z",
          }),
        arrange: () => {
          mockedPrisma.maintenanceWindow.create.mockResolvedValueOnce({ id: "mw-1", teamId: "t1" });
        },
        mutations: () => [mockedPrisma.maintenanceWindow.create],
        successStatus: 201,
      },
      {
        name: "DELETE /maintenance-windows/:id",
        group: "maintenance-windows",
        send: () => authed(writeApp.delete("/api/v1/maintenance-windows/mw-1")),
        arrange: () => {
          mockedPrisma.maintenanceWindow.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.maintenanceWindow.delete.mockResolvedValueOnce({ id: "mw-1" });
        },
        mutations: () => [mockedPrisma.maintenanceWindow.delete],
        successStatus: 204,
      },
      ...(["acknowledge", "resolve", "reopen"] as const).map(
        (action): WriteCase => ({
          name: `POST /alerts/incidents/:id/${action}`,
          group: "incidents",
          send: () => authed(writeApp.post(`/api/v1/alerts/incidents/inc-1/${action}`)).send({}),
          arrange: () => {
            mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce({ rule: { teamId: "t1" } });
            // the status each action may start from
            mockedPrisma.alertIncident.findFirst.mockResolvedValueOnce({
              id: "inc-1",
              status: action === "reopen" ? "RESOLVED" : "OPEN",
            });
            mockedPrisma.alertIncident.update.mockResolvedValueOnce({ id: "inc-1", status: "OK" });
            mockedPrisma.incidentEvent.create.mockResolvedValueOnce({ id: "ev-1" });
          },
          mutations: () => [mockedPrisma.alertIncident.update, mockedPrisma.incidentEvent.create],
          successStatus: 200,
        }),
      ),
      {
        name: "PUT /issues/:id (status)",
        group: "issues",
        send: () => authed(writeApp.put("/api/v1/issues/issue-1")).send({ status: "RESOLVED" }),
        arrange: () => {
          mockedPrisma.issue.findUnique.mockResolvedValueOnce({ id: "issue-1", teamId: "t1" });
          mockedPrisma.issue.update.mockResolvedValueOnce({ id: "issue-1", status: "RESOLVED" });
        },
        mutations: () => [mockedPrisma.issue.update],
        successStatus: 200,
      },
      {
        name: "PUT /issues/:id (assignee)",
        group: "issues",
        send: () => authed(writeApp.put("/api/v1/issues/issue-1")).send({ assigneeId: null }),
        arrange: () => {
          mockedPrisma.issue.findUnique.mockResolvedValueOnce({ id: "issue-1", teamId: "t1" });
          mockedPrisma.issue.update.mockResolvedValueOnce({ id: "issue-1", assigneeId: null });
        },
        mutations: () => [mockedPrisma.issue.update],
        successStatus: 200,
      },
    ];

    it("covers every route group the rule applies to", () => {
      expect([...new Set(writeCases.map((c) => c.group))].sort()).toEqual([
        "incidents",
        "issues",
        "maintenance-windows",
        "rule create/update/delete",
        "rule mute/unmute",
        "sources",
      ]);
    });

    for (const c of writeCases) {
      it(`${c.name}: 403 for a VIEWER and nothing is mutated`, async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        c.arrange();
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership("VIEWER"));

        const res = await c.send();

        expect(res.status).toBe(403);
        expect(res.body.error).toBe("Forbidden");
        // The membership lookup ran (so the 403 is the role gate, not a missing
        // row) against the resource's own team.
        expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
          where: { teamId_userId: { teamId: "t1", userId: "user-1" } },
        });
        for (const mutation of c.mutations()) {
          expect(mutation).not.toHaveBeenCalled();
        }
        expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
      });

      it(`${c.name}: succeeds for a MEMBER and the mutation runs`, async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        c.arrange();
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership("MEMBER"));

        const res = await c.send();

        expect(res.status).toBe(c.successStatus);
        expect(c.mutations().some((m) => m.mock.calls.length > 0)).toBe(true);
      });
    }

    describe("alert rule create, update and delete", () => {
      const asMember = (role: Role = "MEMBER") => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership(role));
      };

      it("POST creates the rule in the body's team and returns it with 201", async () => {
        asMember("ADMIN");
        mockedPrisma.alertRule.create.mockResolvedValueOnce(makeRuleRow());

        const res = await authed(writeApp.post("/api/v1/alerts/rules")).send({
          teamId: "t1",
          ...validRuleBody,
        });

        expect(res.status).toBe(201);
        expect(res.body.rule).toMatchObject({
          id: "rule-1",
          teamId: "t1",
          condition: "GREATER_THAN",
          windowMinutes: 10,
          enabled: true,
        });
        expect(mockedPrisma.alertRule.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ teamId: "t1", query: "timeout", enabled: true }),
        });
      });

      it("POST answers 409 at the per-team cap, naming the cap, and writes nothing", async () => {
        asMember("ADMIN");
        mockedConfig.alertRulesMaxPerTeam = 3;
        mockedPrisma.alertRule.count.mockResolvedValueOnce(3);

        const res = await authed(writeApp.post("/api/v1/alerts/rules")).send({
          teamId: "t1",
          ...validRuleBody,
        });

        expect(res.status).toBe(409);
        expect(res.body).toEqual({
          error: "Team already has 3 alert rules and the per-team limit is 3; delete a rule first",
        });
        expect(mockedPrisma.alertRule.create).not.toHaveBeenCalled();
      });

      it("POST answers 201 one rule below the cap", async () => {
        asMember("ADMIN");
        mockedConfig.alertRulesMaxPerTeam = 3;
        mockedPrisma.alertRule.count.mockResolvedValueOnce(2);
        mockedPrisma.alertRule.create.mockResolvedValueOnce(makeRuleRow());

        const res = await authed(writeApp.post("/api/v1/alerts/rules")).send({
          teamId: "t1",
          ...validRuleBody,
        });

        expect(res.status).toBe(201);
        expect(mockedPrisma.alertRule.create).toHaveBeenCalled();
      });

      it.each([
        ["ANOMALY_DETECTED", { condition: "ANOMALY_DETECTED" }],
        ["a natural-language queryType", { queryType: "natural" }],
        ["a blank query", { query: "" }],
        ["a window of 0", { windowMinutes: 0 }],
      ])("POST rejects %s with 400 and writes nothing", async (_label, patch) => {
        asMember();

        const res = await authed(writeApp.post("/api/v1/alerts/rules")).send({
          teamId: "t1",
          ...validRuleBody,
          ...patch,
        });

        expect(res.status).toBe(400);
        expect(mockedPrisma.alertRule.create).not.toHaveBeenCalled();
      });

      it("PUT rejects ANOMALY_DETECTED with 400 and writes nothing", async () => {
        asMember();
        mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });

        const res = await authed(writeApp.put("/api/v1/alerts/rules/rule-1")).send({
          condition: "ANOMALY_DETECTED",
        });

        expect(res.status).toBe(400);
        expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
      });

      it("PUT scopes the update by id and the rule's team", async () => {
        asMember();
        mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
        mockedPrisma.alertRule.update.mockResolvedValueOnce(makeRuleRow({ threshold: 9 }));

        const res = await authed(writeApp.put("/api/v1/alerts/rules/rule-1")).send({ threshold: 9 });

        expect(res.status).toBe(200);
        expect(res.body.rule.threshold).toBe(9);
        expect(mockedPrisma.alertRule.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: "rule-1", teamId: "t1" } }),
        );
      });

      it("DELETE scopes the rule delete by id and team and deletes every subscription to the rule", async () => {
        asMember();
        mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
        mockedPrisma.alertRule.delete.mockResolvedValueOnce(makeRuleRow());

        const res = await authed(writeApp.delete("/api/v1/alerts/rules/rule-1"));

        expect(res.status).toBe(204);
        expect(mockedPrisma.alertRule.delete).toHaveBeenCalledWith({ where: { id: "rule-1", teamId: "t1" } });
        expect(mockedPrisma.alertSubscription.deleteMany).toHaveBeenCalledWith({
          where: { ruleId: "rule-1" },
        });
      });

      it.each([
        ["PUT", () => authed(writeApp.put("/api/v1/alerts/rules/nope")).send({ enabled: true })],
        ["DELETE", () => authed(writeApp.delete("/api/v1/alerts/rules/nope"))],
      ])("%s on an unknown id is 404 and no member lookup or write happens", async (_method, send) => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.alertRule.findUnique.mockResolvedValueOnce(null);

        const res = await send();

        expect(res.status).toBe(404);
        expect(res.body.error).toBe("Alert rule not found");
        expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
        expect(mockedPrisma.alertRule.delete).not.toHaveBeenCalled();
      });

      it.each([
        ["PUT", () => authed(writeApp.put("/api/v1/alerts/rules/rule-1")).send({ enabled: true })],
        ["DELETE", () => authed(writeApp.delete("/api/v1/alerts/rules/rule-1"))],
      ])("%s by a user who is not a member of the rule's team is 404", async (_method, send) => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "other-team" });
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

        const res = await send();

        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "Alert rule not found" });
        expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
          where: { teamId_userId: { teamId: "other-team", userId: "user-1" } },
        });
        expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
        expect(mockedPrisma.alertRule.delete).not.toHaveBeenCalled();
      });

      it("POST by a non-member is 403 and creates nothing", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

        const res = await authed(writeApp.post("/api/v1/alerts/rules")).send({
          teamId: "t1",
          ...validRuleBody,
        });

        expect(res.status).toBe(403);
        expect(mockedPrisma.alertRule.create).not.toHaveBeenCalled();
      });

      it.each([
        ["PUT", () => authed(writeApp.put("/api/v1/alerts/rules/rule-1")).send({ enabled: true }), "update"],
        ["DELETE", () => authed(writeApp.delete("/api/v1/alerts/rules/rule-1")), "delete"],
      ] as const)(
        "%s answers 404 when the row no longer matches id and team (service-level scope)",
        async (_method, send, op) => {
          asMember();
          mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.alertRule[op].mockRejectedValueOnce(
            Object.assign(new Error("gone"), { code: "P2025" }),
          );

          const res = await send();

          expect(res.status).toBe(404);
          expect(res.body.error).toBe("Alert rule not found");
        },
      );

      it("GET /alerts/rules returns condition and windowMinutes", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership("VIEWER"));
        mockedPrisma.alertRule.findMany.mockResolvedValueOnce([makeRuleRow()]);

        const res = await authed(writeApp.get("/api/v1/alerts/rules?teamId=t1"));

        expect(res.status).toBe(200);
        expect(res.body.rules[0]).toMatchObject({ condition: "GREATER_THAN", windowMinutes: 10 });
      });
    });

    describe("log sources: rename and ingest key visibility", () => {
      const asRole = (role: Role) => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership(role));
      };

      // These list cases run on the dedicated app instance: the shared one is
      // close to its rate limit by the time this file reaches them.
      it.each([
        ["OWNER", true],
        ["ADMIN", true],
        ["MEMBER", false],
        ["VIEWER", false],
      ] as const)(
        "GET /sources: %s gets the key hint only if OWNER or ADMIN, never the key",
        async (role, sees) => {
          asRole(role);
          mockedPrisma.logSource.findMany.mockResolvedValueOnce([
            makeSourceRow({ apiKeyHash: sha256Hex("lf_0123456789abcdef01234567"), keyHint: "lf_****4567" }),
          ]);

          const res = await authed(writeApp.get("/api/v1/sources?teamId=t1"));

          expect(res.status).toBe(200);
          expect(res.body.sources).toHaveLength(1);
          expect(res.body.sources[0]).toMatchObject({ id: "src-1", name: "web", type: "HTTP" });
          // Neither the key nor its stored hash is in any role's list response.
          expect(res.body.sources[0]).not.toHaveProperty("apiKey");
          expect(res.body.sources[0]).not.toHaveProperty("apiKeyHash");
          expect(res.text).not.toContain(sha256Hex("lf_0123456789abcdef01234567"));
          if (sees) {
            expect(res.body.sources[0].keyHint).toBe("lf_****4567");
          } else {
            // Absent from the JSON, not masked or empty.
            expect(res.body.sources[0]).not.toHaveProperty("keyHint");
            expect(res.text).not.toContain("****");
          }
        },
      );

      it("GET /sources: a non-member still gets 403", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

        const res = await authed(writeApp.get("/api/v1/sources?teamId=t1"));

        expect(res.status).toBe(403);
        expect(mockedPrisma.logSource.findMany).not.toHaveBeenCalled();
      });

      it.each([
        ["OWNER", true],
        ["ADMIN", true],
        ["MEMBER", false],
      ] as const)(
        "PUT /sources/:id: %s renames, scoped by id and team, key hint only for OWNER and ADMIN",
        async (role, sees) => {
          asRole(role);
          mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.logSource.update.mockResolvedValueOnce(
            makeSourceRow({
              name: "renamed",
              apiKeyHash: sha256Hex("lf_0123456789abcdef01234567"),
              keyHint: "lf_****4567",
            }),
          );

          const res = await authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "renamed" });

          expect(res.status).toBe(200);
          expect(res.body.source).toMatchObject({ id: "src-1", name: "renamed" });
          expect(mockedPrisma.logSource.update).toHaveBeenCalledWith({
            where: { id: "src-1", teamId: "t1" },
            data: { name: "renamed" },
          });
          expect(res.body.source).not.toHaveProperty("apiKey");
          expect(res.body.source).not.toHaveProperty("apiKeyHash");
          expect(res.text).not.toContain(sha256Hex("lf_0123456789abcdef01234567"));
          if (sees) {
            expect(res.body.source.keyHint).toBe("lf_****4567");
          } else {
            expect(res.body.source).not.toHaveProperty("keyHint");
            expect(res.text).not.toContain("****");
          }
        },
      );

      it("PUT /sources/:id: a VIEWER gets 403 and the name is not written", async () => {
        asRole("VIEWER");
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });

        const res = await authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "renamed" });

        expect(res.status).toBe(403);
        expect(mockedPrisma.logSource.update).not.toHaveBeenCalled();
      });

      it("PUT /sources/:id: a member of another team and an unknown id get the same 404 body", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "other-team" });
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
        const foreign = await authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "renamed" });

        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce(null);
        const unknown = await authed(writeApp.put("/api/v1/sources/nope")).send({ name: "renamed" });

        expect(foreign.status).toBe(404);
        expect(unknown.status).toBe(404);
        expect(foreign.text).toBe(unknown.text);
        expect(foreign.body.error).toBe("Source not found");
        expect(mockedPrisma.logSource.update).not.toHaveBeenCalled();
      });

      it("PUT /sources/:id: a 1-character name is 400 and nothing is written", async () => {
        asRole("OWNER");
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });

        const res = await authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "a" });

        expect(res.status).toBe(400);
        expect(mockedPrisma.logSource.update).not.toHaveBeenCalled();
      });

      it("PUT /sources/:id: a whitespace-only name is 400 and nothing is written", async () => {
        asRole("OWNER");

        const res = await authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "   " });

        expect(res.status).toBe(400);
        expect(mockedPrisma.logSource.update).not.toHaveBeenCalled();
      });

      it("POST /sources: a name of 101 characters is 400 and nothing is written", async () => {
        asRole("OWNER");

        const res = await authed(writeApp.post("/api/v1/sources")).send({
          teamId: "t1",
          name: "n".repeat(101),
          type: "HTTP",
        });

        expect(res.status).toBe(400);
        expect(mockedPrisma.logSource.create).not.toHaveBeenCalled();
      });

      it("POST /sources: stores the trimmed name", async () => {
        asRole("OWNER");
        mockedPrisma.logSource.create.mockResolvedValueOnce(makeSourceRow({ name: "prod" }));

        const res = await authed(writeApp.post("/api/v1/sources")).send({
          teamId: "t1",
          name: "  prod  ",
          type: "HTTP",
        });

        expect(res.status).toBe(201);
        expect(mockedPrisma.logSource.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ teamId: "t1", name: "prod" }),
        });
      });

      it("POST /sources: the response carries the clear key once, never cached, and the row gets only its hash and hint", async () => {
        asRole("OWNER");
        mockedPrisma.logSource.create.mockImplementationOnce(
          async (args: { data: Record<string, unknown> }) => rowFromWrite(args.data),
        );

        const res = await authed(writeApp.post("/api/v1/sources")).send({
          teamId: "t1",
          name: "prod",
          type: "HTTP",
        });

        expect(res.status).toBe(201);
        expect(res.headers["cache-control"]).toBe("no-store");
        const key = res.body.source.apiKey as string;
        expect(key).toMatch(/^lf_[0-9a-f]{24}$/);
        const data = mockedPrisma.logSource.create.mock.calls[0][0].data;
        expect(data).toEqual({
          teamId: "t1",
          name: "prod",
          type: "HTTP",
          config: {},
          retentionDays: 7,
          apiKeyHash: sha256Hex(key),
          keyHint: `lf_****${key.slice(-4)}`,
        });
        // Nothing but the hash and hint is written, and the answer holds no hash.
        expect(JSON.stringify(data)).not.toContain(key);
        expect(res.text).not.toContain(data.apiKeyHash as string);
        expect(logsCarryNone(key, data.apiKeyHash as string)).toBe(true);
      });

      it("PUT /sources/:id: stores the trimmed name", async () => {
        asRole("OWNER");
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });
        mockedPrisma.logSource.update.mockResolvedValueOnce(makeSourceRow({ name: "prod" }));

        const res = await authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "  prod  " });

        expect(res.status).toBe(200);
        expect(mockedPrisma.logSource.update).toHaveBeenCalledWith({
          where: { id: "src-1", teamId: "t1" },
          data: { name: "prod" },
        });
      });

      it("PUT /sources/:id: maps P2025 to 404 when the source vanishes between the lookup and the update", async () => {
        asRole("ADMIN");
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });
        mockedPrisma.logSource.update.mockRejectedValueOnce(
          Object.assign(new Error("Record to update not found."), { code: "P2025" }),
        );

        const res = await authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "renamed" });

        expect(res.status).toBe(404);
        expect(res.body.error).toBe("Source not found");
      });

      it("a MEMBER gets the key in the POST response, and no later GET returns it", async () => {
        asRole("MEMBER");
        mockedPrisma.logSource.create.mockImplementationOnce(
          async (args: { data: Record<string, unknown> }) => rowFromWrite(args.data),
        );
        const created = await authed(writeApp.post("/api/v1/sources")).send({
          teamId: "t1",
          name: "web",
          type: "HTTP",
        });
        expect(created.status).toBe(201);
        const key = created.body.source.apiKey as string;
        expect(key).toMatch(/^lf_[0-9a-f]{24}$/);

        asRole("MEMBER");
        mockedPrisma.logSource.findMany.mockResolvedValueOnce([
          rowFromWrite(mockedPrisma.logSource.create.mock.calls[0][0].data),
        ]);
        const listed = await authed(writeApp.get("/api/v1/sources?teamId=t1"));
        expect(listed.status).toBe(200);
        expect(listed.body.sources[0]).not.toHaveProperty("apiKey");
        expect(listed.body.sources[0]).not.toHaveProperty("keyHint");
        expect(listed.text).not.toContain(key);
        expect(listed.text).not.toContain(sha256Hex(key));
      });
    });

    describe("subscription test route: single-subscription send", () => {
      // Runs on the dedicated app instance (fresh general limiter), and each
      // test resolves to its own user id because the test limiter (mocked to
      // 3 per 200ms window) is keyed per user.
      it("notifies only the caller's subscription, never the rule/team fan-out", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "single-send-user-1" }));
        const own = {
          id: "sub-1",
          userId: "user-1",
          teamId: "t1",
          ruleId: "rule-1",
          channel: "EMAIL",
          config: {},
          user: { id: "user-1", email: "user@test.com", name: "Test User" },
        };
        mockedPrisma.alertSubscription.findFirst.mockResolvedValueOnce(own);

        const res = await authed(writeApp.post("/api/v1/subscriptions/sub-1/test"));

        expect(res.status).toBe(200);
        // A teammate's matching subscription receives nothing: the fan-out
        // entry point (which looks up every subscriber) is never used.
        expect(mockedPrisma.alertSubscription.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: "sub-1", userId: "single-send-user-1" } }),
        );
        expect(mockDispatch).not.toHaveBeenCalled();
        expect(mockDispatchToSubscription).toHaveBeenCalledTimes(1);
        expect(mockDispatchToSubscription.mock.calls[0][0]).toBe(own);
      });

      it("sends to the caller's subscription even when it is disabled and its severities exclude LOW", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "single-send-user-2" }));
        mockedPrisma.alertSubscription.findFirst.mockResolvedValueOnce({
          id: "sub-1",
          userId: "user-1",
          teamId: "t1",
          ruleId: "rule-1",
          channel: "WEBHOOK",
          config: { url: "https://hooks.example.com/x" },
          enabled: false,
          severities: ["CRITICAL"],
          user: { id: "user-1", email: "user@test.com", name: "Test User" },
        });

        const res = await authed(writeApp.post("/api/v1/subscriptions/sub-1/test"));

        expect(res.status).toBe(200);
        expect(mockDispatchToSubscription).toHaveBeenCalledWith(
          expect.objectContaining({ id: "sub-1", enabled: false }),
          expect.objectContaining({ severity: "LOW" }),
        );
      });

      const webhookSubscription = {
        id: "sub-1",
        userId: "user-1",
        teamId: "t1",
        ruleId: "rule-1",
        channel: "WEBHOOK",
        config: { url: "https://hooks.example.com/x" },
        user: { id: "user-1", email: "user@test.com", name: "Test User" },
      };

      it("returns 500 with a generic message, without the target's status, when the channel answers non-2xx after retries", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "single-send-user-3" }));
        mockedPrisma.alertSubscription.findFirst.mockResolvedValueOnce(webhookSubscription);
        mockDispatchToSubscription.mockRejectedValueOnce(
          new ChannelHttpError("Webhook failed: 502 Bad Gateway", 502, "Bad Gateway"),
        );

        const res = await authed(writeApp.post("/api/v1/subscriptions/sub-1/test"));

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "The channel rejected the test notification" });
        expect(res.text).not.toContain("502");
        expect(res.text).not.toContain("Bad Gateway");
        expect(res.text).not.toContain("hooks.example.com");
        expect(childLog.warn).toHaveBeenCalledWith(
          { subscriptionId: "sub-1", channel: "WEBHOOK", status: 502, statusText: "Bad Gateway" },
          "Test notification rejected by the channel",
        );
      });

      it("returns 500 with the error message for a guard refusal or missing URL (the user's own config)", async () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "single-send-user-4" }));
        mockedPrisma.alertSubscription.findFirst.mockResolvedValueOnce(webhookSubscription);
        mockDispatchToSubscription.mockRejectedValueOnce(
          new ChannelConfigError("Webhook host resolves to a blocked address range"),
        );

        const res = await authed(writeApp.post("/api/v1/subscriptions/sub-1/test"));

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "Webhook host resolves to a blocked address range" });
      });

      it.each([
        [
          "a refused connection",
          Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }),
        ],
        ["a timeout", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
        ["any other error", new Error("Webhook host resolves to a blocked address range")],
      ])("returns 500 with a generic message for %s, without the network error text", async (_case, err) => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(
          makeSession({ userId: `single-send-user-5-${_case}` }),
        );
        mockedPrisma.alertSubscription.findFirst.mockResolvedValueOnce(webhookSubscription);
        mockDispatchToSubscription.mockRejectedValueOnce(err);

        const res = await authed(writeApp.post("/api/v1/subscriptions/sub-1/test"));

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "The channel could not be reached" });
        expect(childLog.warn).toHaveBeenCalledWith(
          {
            subscriptionId: "sub-1",
            channel: "WEBHOOK",
            error: `${(err as Error).name}: ${(err as Error).message}`,
          },
          "Test notification could not reach the channel",
        );
      });
    });

    describe("log sources: delete and ingest key rotation", () => {
      const asRole = (role: Role) => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership(role));
      };
      const KEY_FORMAT = /^lf_[0-9a-f]{24}$/;
      const clickhouseCalls = () => [
        ...mockedClickhouse.query.mock.calls,
        ...(clickhouse.insert as unknown as ReturnType<typeof vi.fn>).mock.calls,
      ];

      it.each(["OWNER", "ADMIN"] as const)(
        "DELETE /sources/:id: %s deletes the row scoped by id and team, and no ClickHouse call is made",
        async (role) => {
          asRole(role);
          mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.logSource.delete.mockResolvedValueOnce(makeSourceRow());

          const res = await authed(writeApp.delete("/api/v1/sources/src-1"));

          expect(res.status).toBe(204);
          expect(mockedPrisma.logSource.delete).toHaveBeenCalledExactlyOnceWith({
            where: { id: "src-1", teamId: "t1" },
          });
          // Stored logs are not purged: the delete touches Postgres only.
          expect(clickhouseCalls()).toEqual([]);
        },
      );

      it.each(["MEMBER", "VIEWER"] as const)(
        "DELETE /sources/:id: %s gets 403 and nothing is deleted",
        async (role) => {
          asRole(role);
          mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });

          const res = await authed(writeApp.delete("/api/v1/sources/src-1"));

          expect(res.status).toBe(403);
          expect(res.body).toEqual({ error: "Forbidden" });
          expect(mockedPrisma.logSource.delete).not.toHaveBeenCalled();
          expect(clickhouseCalls()).toEqual([]);
        },
      );

      it("DELETE /sources/:id: maps P2025 to 404 when the source vanishes between the lookup and the delete", async () => {
        asRole("OWNER");
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });
        mockedPrisma.logSource.delete.mockRejectedValueOnce(
          Object.assign(new Error("Record to delete does not exist."), { code: "P2025" }),
        );

        const res = await authed(writeApp.delete("/api/v1/sources/src-1"));

        expect(res.status).toBe(404);
        expect(res.body.error).toBe("Source not found");
      });

      it.each(["OWNER", "ADMIN"] as const)(
        "POST /sources/:id/rotate-key: %s gets a fresh key written in place, scoped by id and team",
        async (role) => {
          asRole(role);
          mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });
          mockedPrisma.logSource.update.mockImplementationOnce(
            async (args: { data: Record<string, unknown> }) => rowFromWrite(args.data),
          );

          const res = await authed(writeApp.post("/api/v1/sources/src-1/rotate-key"));

          expect(res.status).toBe(200);
          const key = res.body.source.apiKey as string;
          expect(key).toMatch(KEY_FORMAT);
          // Hash and hint are replaced together, in one write scoped by id and team.
          expect(mockedPrisma.logSource.update).toHaveBeenCalledExactlyOnceWith({
            where: { id: "src-1", teamId: "t1" },
            data: { apiKeyHash: sha256Hex(key), keyHint: `lf_****${key.slice(-4)}` },
          });
          expect(key).not.toBe("lf_key");
          expect(res.body.source).toMatchObject({ id: "src-1", teamId: "t1", name: "web" });
          expect(res.headers["cache-control"]).toBe("no-store");
          expect(res.text).not.toContain(sha256Hex(key));
          expect(logsCarryNone(key, sha256Hex(key))).toBe(true);
          expect(clickhouseCalls()).toEqual([]);
        },
      );

      it.each(["MEMBER", "VIEWER"] as const)(
        "POST /sources/:id/rotate-key: %s gets 403 and the key is not changed",
        async (role) => {
          asRole(role);
          mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });

          const res = await authed(writeApp.post("/api/v1/sources/src-1/rotate-key"));

          expect(res.status).toBe(403);
          expect(res.body).toEqual({ error: "Forbidden" });
          expect(res.text).not.toContain("lf_");
          expect(mockedPrisma.logSource.update).not.toHaveBeenCalled();
        },
      );

      it("POST /sources/:id/rotate-key: the handler's 403 for a MEMBER is marked no-store too", async () => {
        asRole("MEMBER");
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });

        const res = await authed(writeApp.post("/api/v1/sources/src-1/rotate-key"));

        expect(res.status).toBe(403);
        expect(res.headers["cache-control"]).toBe("no-store");
      });

      it("POST /sources/:id/rotate-key: maps P2025 to 404 when the source vanishes between the lookup and the update", async () => {
        asRole("ADMIN");
        mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId: "t1" });
        mockedPrisma.logSource.update.mockRejectedValueOnce(
          Object.assign(new Error("Record to update not found."), { code: "P2025" }),
        );

        const res = await authed(writeApp.post("/api/v1/sources/src-1/rotate-key"));

        expect(res.status).toBe(404);
        expect(res.body.error).toBe("Source not found");
        expect(res.headers["cache-control"]).toBe("no-store");
      });

      // The reveal route is gone: every role gets the router's 404, and no
      // source row is read.
      it.each(["OWNER", "ADMIN", "MEMBER", "VIEWER"] as const)(
        "POST /sources/:id/reveal: %s gets 404 and no source is read",
        async (role) => {
          asRole(role);

          const res = await authed(writeApp.post("/api/v1/sources/src-1/reveal"));

          expect(res.status).toBe(404);
          expect(mockedPrisma.logSource.findUnique).not.toHaveBeenCalled();
        },
      );

      // The two routes run against one in-memory source table that answers the
      // lookups the router makes (by id for the team, by apiKeyHash for ingest), so
      // the ingest key check sees the effect of the delete and the rotation.
      describe("against a stateful source table", () => {
        let rows: Array<ReturnType<typeof makeSourceRow>>;

        beforeEach(() => {
          rows = [makeSourceRow({ apiKeyHash: sha256Hex("lf_oldkey"), keyHint: "****" })];
          mockedPrisma.logSource.findUnique.mockImplementation(
            async (args: { where: { id?: string; apiKeyHash?: string } }) =>
              rows.find((row) =>
                args.where.id !== undefined
                  ? row.id === args.where.id
                  : row.apiKeyHash === args.where.apiKeyHash,
              ) ?? null,
          );
          mockedPrisma.logSource.findMany.mockImplementation(async () => [...rows]);
          mockedPrisma.logSource.delete.mockImplementation(async (args: { where: { id: string } }) => {
            const index = rows.findIndex((row) => row.id === args.where.id);
            return rows.splice(index, 1)[0];
          });
          mockedPrisma.logSource.update.mockImplementation(
            async (args: { where: { id: string }; data: { apiKeyHash: string; keyHint: string } }) => {
              const row = rows.find((candidate) => candidate.id === args.where.id)!;
              row.apiKeyHash = args.data.apiKeyHash;
              row.keyHint = args.data.keyHint;
              return row;
            },
          );
        });

        const ingest = (key: string) =>
          writeApp
            .post("/api/v1/ingest/src-1")
            .set("X-API-Key", key)
            .send({ logs: ["hello"] });

        it("ingest works with the key before the delete", async () => {
          const res = await ingest("lf_oldkey");

          expect(res.status).toBe(202);
        });

        it("after the delete the row is gone, the list is empty and the old key answers 403 Invalid API key", async () => {
          asRole("OWNER");
          const deleted = await authed(writeApp.delete("/api/v1/sources/src-1"));
          expect(deleted.status).toBe(204);

          asRole("OWNER");
          const listed = await authed(writeApp.get("/api/v1/sources?teamId=t1"));
          expect(listed.status).toBe(200);
          expect(listed.body.sources).toEqual([]);

          const res = await ingest("lf_oldkey");
          expect(res.status).toBe(403);
          expect(res.body).toEqual({ error: "Invalid API key" });
          expect(clickhouseCalls()).toEqual([]);
        });

        it("after the rotation the old key answers 403, the new key authenticates, and only OWNER and ADMIN can list it", async () => {
          asRole("ADMIN");
          const rotated = await authed(writeApp.post("/api/v1/sources/src-1/rotate-key"));
          expect(rotated.status).toBe(200);
          const newKey = rotated.body.source.apiKey as string;
          expect(newKey).toMatch(KEY_FORMAT);
          expect(newKey).not.toBe("lf_oldkey");

          const oldKeyResponse = await ingest("lf_oldkey");
          expect(oldKeyResponse.status).toBe(403);
          expect(oldKeyResponse.body).toEqual({ error: "Invalid API key" });

          const newKeyResponse = await ingest(newKey);
          expect(newKeyResponse.status).toBe(202);

          // The stored hash is not a key: presenting it is refused like any unknown key.
          const hashResponse = await ingest(sha256Hex(newKey));
          expect(hashResponse.status).toBe(403);
          expect(hashResponse.body).toEqual({ error: "Invalid API key" });
          expect(logsCarryNone(newKey, sha256Hex(newKey), "lf_oldkey")).toBe(true);

          for (const role of ["MEMBER", "VIEWER"] as const) {
            asRole(role);
            const listed = await authed(writeApp.get("/api/v1/sources?teamId=t1"));
            expect(listed.status, role).toBe(200);
            expect(listed.body.sources).toHaveLength(1);
            expect(listed.body.sources[0], role).not.toHaveProperty("apiKey");
            expect(listed.body.sources[0], role).not.toHaveProperty("keyHint");
            expect(listed.text, role).not.toContain(newKey);
            expect(listed.text, role).not.toContain(sha256Hex(newKey));
          }

          asRole("OWNER");
          const ownerList = await authed(writeApp.get("/api/v1/sources?teamId=t1"));
          expect(ownerList.body.sources[0]).not.toHaveProperty("apiKey");
          expect(ownerList.text).not.toContain(newKey);
          expect(ownerList.text).not.toContain(sha256Hex(newKey));
          expect(ownerList.body.sources[0].keyHint).toBe(`lf_****${newKey.slice(-4)}`);
        });

        it("a refused rotation (MEMBER) leaves the old key working", async () => {
          asRole("MEMBER");
          const refused = await authed(writeApp.post("/api/v1/sources/src-1/rotate-key"));
          expect(refused.status).toBe(403);

          const res = await ingest("lf_oldkey");
          expect(res.status).toBe(202);
        });
      });
    });

    it("OWNER and ADMIN keep write access (POST /sources)", async () => {
      for (const role of ["OWNER", "ADMIN"] as const) {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership(role));
        mockedPrisma.logSource.create.mockResolvedValueOnce({
          id: "src-1",
          teamId: "t1",
          name: "web",
          type: "HTTP",
          config: {},
          retentionDays: 7,
          apiKeyHash: sha256Hex("lf_key"),
          keyHint: "****",
          createdAt: new Date("2026-03-23T00:00:00.000Z"),
        });

        const res = await authed(writeApp.post("/api/v1/sources")).send({
          teamId: "t1",
          name: "web",
          type: "HTTP",
        });

        expect(res.status, `role ${role}`).toBe(201);
      }
    });

    // A by-id write route must not tell a caller whether an id exists in a team
    // they are not a member of: a resource of another team and a nonexistent id
    // answer with the same status and the same bytes. A member whose role cannot
    // write already knows the resource exists and keeps the 403.
    describe("by-id write routes: another team's resource answers like a nonexistent one", () => {
      interface ByIdCase {
        name: string;
        send: () => supertest.Test;
        // Makes the resource lookup find a resource owned by `teamId`.
        found: (teamId: string) => void;
        // Makes the resource lookup find nothing.
        missing: () => void;
        notFoundMessage: string;
        mutations: () => Array<ReturnType<typeof vi.fn>>;
      }

      const ruleLookup = (teamId: string | null) =>
        mockedPrisma.alertRule.findUnique.mockResolvedValueOnce(teamId === null ? null : { teamId });
      const byIdCases: ByIdCase[] = [
        {
          name: "PUT /sources/:id",
          send: () => authed(writeApp.put("/api/v1/sources/src-1")).send({ name: "renamed" }),
          found: (teamId) => mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId }),
          missing: () => mockedPrisma.logSource.findUnique.mockResolvedValueOnce(null),
          notFoundMessage: "Source not found",
          mutations: () => [mockedPrisma.logSource.update],
        },
        {
          name: "DELETE /sources/:id",
          send: () => authed(writeApp.delete("/api/v1/sources/src-1")),
          found: (teamId) => mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId }),
          missing: () => mockedPrisma.logSource.findUnique.mockResolvedValueOnce(null),
          notFoundMessage: "Source not found",
          mutations: () => [mockedPrisma.logSource.delete],
        },
        {
          name: "POST /sources/:id/rotate-key",
          send: () => authed(writeApp.post("/api/v1/sources/src-1/rotate-key")),
          found: (teamId) => mockedPrisma.logSource.findUnique.mockResolvedValueOnce({ teamId }),
          missing: () => mockedPrisma.logSource.findUnique.mockResolvedValueOnce(null),
          notFoundMessage: "Source not found",
          mutations: () => [mockedPrisma.logSource.update],
        },
        {
          name: "PUT /alerts/rules/:id",
          send: () => authed(writeApp.put("/api/v1/alerts/rules/rule-1")).send({ enabled: false }),
          found: (teamId) => ruleLookup(teamId),
          missing: () => ruleLookup(null),
          notFoundMessage: "Alert rule not found",
          mutations: () => [mockedPrisma.alertRule.update],
        },
        {
          name: "DELETE /alerts/rules/:id",
          send: () => authed(writeApp.delete("/api/v1/alerts/rules/rule-1")),
          found: (teamId) => ruleLookup(teamId),
          missing: () => ruleLookup(null),
          notFoundMessage: "Alert rule not found",
          mutations: () => [mockedPrisma.alertRule.delete, mockedPrisma.alertSubscription.deleteMany],
        },
        {
          name: "POST /alerts/rules/:id/mute",
          send: () => authed(writeApp.post("/api/v1/alerts/rules/rule-1/mute")).send({ durationMinutes: 30 }),
          found: (teamId) => ruleLookup(teamId),
          missing: () => ruleLookup(null),
          notFoundMessage: "Alert rule not found",
          mutations: () => [mockedPrisma.alertRule.update],
        },
        {
          name: "POST /alerts/rules/:id/unmute",
          send: () => authed(writeApp.post("/api/v1/alerts/rules/rule-1/unmute")),
          found: (teamId) => ruleLookup(teamId),
          missing: () => ruleLookup(null),
          notFoundMessage: "Alert rule not found",
          mutations: () => [mockedPrisma.alertRule.update],
        },
        {
          name: "DELETE /maintenance-windows/:id",
          send: () => authed(writeApp.delete("/api/v1/maintenance-windows/mw-1")),
          found: (teamId) => mockedPrisma.maintenanceWindow.findUnique.mockResolvedValueOnce({ teamId }),
          missing: () => mockedPrisma.maintenanceWindow.findUnique.mockResolvedValueOnce(null),
          notFoundMessage: "Maintenance window not found",
          mutations: () => [mockedPrisma.maintenanceWindow.delete],
        },
        ...(["acknowledge", "resolve", "reopen"] as const).map(
          (action): ByIdCase => ({
            name: `POST /alerts/incidents/:id/${action}`,
            send: () => authed(writeApp.post(`/api/v1/alerts/incidents/inc-1/${action}`)).send({}),
            found: (teamId) =>
              mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce({ rule: { teamId } }),
            missing: () => mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce(null),
            notFoundMessage: "Incident not found",
            mutations: () => [mockedPrisma.alertIncident.update, mockedPrisma.incidentEvent.create],
          }),
        ),
        {
          name: "PUT /issues/:id",
          send: () => authed(writeApp.put("/api/v1/issues/issue-1")).send({ status: "RESOLVED" }),
          found: (teamId) => mockedPrisma.issue.findUnique.mockResolvedValueOnce({ id: "issue-1", teamId }),
          missing: () => mockedPrisma.issue.findUnique.mockResolvedValueOnce(null),
          notFoundMessage: "Issue not found",
          mutations: () => [mockedPrisma.issue.update],
        },
      ];

      it("covers every route that resolves its team with teamFromResource", () => {
        expect(byIdCases.map((c) => c.name).sort()).toEqual(
          [
            "DELETE /alerts/rules/:id",
            "DELETE /maintenance-windows/:id",
            "DELETE /sources/:id",
            "POST /alerts/incidents/:id/acknowledge",
            "POST /alerts/incidents/:id/reopen",
            "POST /alerts/incidents/:id/resolve",
            "POST /alerts/rules/:id/mute",
            "POST /alerts/rules/:id/unmute",
            "POST /sources/:id/rotate-key",
            "PUT /alerts/rules/:id",
            "PUT /issues/:id",
            "PUT /sources/:id",
          ].sort(),
        );
      });

      for (const c of byIdCases) {
        it(`${c.name}: a resource of another team and a nonexistent id answer with the same status and body`, async () => {
          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
          c.found("other-team");
          mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
          const foreign = await c.send();

          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
          c.missing();
          const nonexistent = await c.send();

          expect(nonexistent.status).toBe(404);
          expect(foreign.status).toBe(nonexistent.status);
          // Byte for byte, not only the parsed JSON.
          expect(foreign.text).toBe(nonexistent.text);
          expect(JSON.parse(foreign.text)).toEqual({ error: c.notFoundMessage });
          for (const mutation of c.mutations()) {
            expect(mutation).not.toHaveBeenCalled();
          }
        });

        it(`${c.name}: a member of the resource's own team without write access still gets 403`, async () => {
          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
          c.found("t1");
          mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership("VIEWER"));

          const res = await c.send();

          expect(res.status).toBe(403);
          expect(res.body).toEqual({ error: "Forbidden" });
          for (const mutation of c.mutations()) {
            expect(mutation).not.toHaveBeenCalled();
          }
        });
      }
    });

    // The by-id read routes and DELETE /invites/:id follow the same rule as the
    // write routes above: a resource of a team the caller is not in answers
    // exactly like a nonexistent id. The own-team answer stays what it was.
    describe("by-id read routes and invite revoke: another team's resource answers like a nonexistent one", () => {
      interface ReadCase {
        name: string;
        send: () => supertest.Test;
        // Makes the resource lookup find a resource owned by `teamId`.
        found: (teamId: string) => unknown;
        // Makes the resource lookup find nothing.
        missing: () => unknown;
        notFoundMessage: string;
        // The caller is a member of the owning team: status and the role used.
        own: { role: Role; status: number; arrange?: () => void };
        // Must stay untouched when the caller is not a member.
        untouched: () => Array<ReturnType<typeof vi.fn>>;
      }

      // The job registry is real in this suite, so a job is started through the
      // facets endpoint; the poll then targets the id that start returned.
      let jobId = "unknown-job";
      const startJob = async (teamId: string) => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership("MEMBER"));
        mockedClickhouse.query.mockResolvedValueOnce(
          makeClickhouseResult([{ field: "level", value: "error", count: 3 }]),
        );
        const started = await authed(writeApp.post("/api/v1/logs/facets")).send({
          teamId,
          async: true,
          fields: ["level"],
        });
        expect(started.status).toBe(202);
        jobId = started.body.requestId as string;
      };

      const readCases: ReadCase[] = [
        {
          name: "GET /alerts/incidents/:id/timeline",
          send: () => authed(writeApp.get("/api/v1/alerts/incidents/inc-1/timeline")),
          found: (teamId) =>
            mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce({ rule: { teamId } }),
          missing: () => mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce(null),
          notFoundMessage: "Incident not found",
          own: {
            role: "VIEWER",
            status: 200,
            arrange: () => mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce([]),
          },
          untouched: () => [mockedPrisma.incidentEvent.findMany],
        },
        {
          name: "GET /issues/:id",
          send: () => authed(writeApp.get("/api/v1/issues/issue-1")),
          found: (teamId) => mockedPrisma.issue.findUnique.mockResolvedValueOnce({ id: "issue-1", teamId }),
          missing: () => mockedPrisma.issue.findUnique.mockResolvedValueOnce(null),
          notFoundMessage: "Issue not found",
          own: { role: "VIEWER", status: 200 },
          untouched: () => [],
        },
        {
          name: "GET /query/jobs/:id",
          send: () => authed(writeApp.get(`/api/v1/query/jobs/${jobId}`)),
          found: (teamId) => startJob(teamId),
          missing: () => {
            jobId = "unknown-job";
          },
          notFoundMessage: "Job not found",
          own: { role: "VIEWER", status: 200 },
          untouched: () => [],
        },
        {
          name: "DELETE /invites/:id",
          send: () => authed(writeApp.delete("/api/v1/invites/inv-1")),
          found: (teamId) =>
            mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce({
              id: "inv-1",
              teamId,
              email: null,
              tokenHash: hashValue("inv_abcdef0123456789abcdef01"),
              role: "MEMBER",
              createdBy: "admin-1",
              expiresAt: new Date("2099-01-01T00:00:00.000Z"),
              usedAt: null,
              createdAt: new Date("2026-03-23T00:00:00.000Z"),
            }),
          missing: () => mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce(null),
          notFoundMessage: "Invite not found",
          own: {
            role: "ADMIN",
            status: 204,
            arrange: () => mockedPrisma.teamInvite.deleteMany.mockResolvedValueOnce({ count: 1 }),
          },
          untouched: () => [mockedPrisma.teamInvite.deleteMany],
        },
      ];

      it("covers the by-id read routes and the invite revoke", () => {
        expect(readCases.map((c) => c.name).sort()).toEqual([
          "DELETE /invites/:id",
          "GET /alerts/incidents/:id/timeline",
          "GET /issues/:id",
          "GET /query/jobs/:id",
        ]);
      });

      for (const c of readCases) {
        it(`${c.name}: a resource of another team and a nonexistent id answer with the same status and body`, async () => {
          await c.found("other-team");
          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
          mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
          const foreign = await c.send();

          await c.missing();
          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
          const nonexistent = await c.send();

          expect(nonexistent.status).toBe(404);
          expect(foreign.status).toBe(nonexistent.status);
          // Byte for byte, not only the parsed JSON.
          expect(foreign.text).toBe(nonexistent.text);
          expect(JSON.parse(foreign.text)).toEqual({ error: c.notFoundMessage });
          for (const mock of c.untouched()) {
            expect(mock).not.toHaveBeenCalled();
          }
        });

        it(`${c.name}: a member of the resource's own team keeps the unchanged answer`, async () => {
          await c.found("t1");
          mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
          mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership(c.own.role));
          c.own.arrange?.();

          const res = await c.send();

          expect(res.status).toBe(c.own.status);
          expect(mockedPrisma.teamMember.findUnique).toHaveBeenLastCalledWith({
            where: { teamId_userId: { teamId: "t1", userId: "user-1" } },
          });
        });
      }

      it("DELETE /invites/:id: a member of the invite's team without the manage role gets the unknown-invite 404", async () => {
        await readCases[3].found("t1");
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership("MEMBER"));

        const res = await readCases[3].send();

        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "Invite not found" });
        expect(mockedPrisma.teamInvite.deleteMany).not.toHaveBeenCalled();
      });
    });

    // Only the resolver's not-a-member outcome may become a 403 or a 404. A
    // failing membership lookup says nothing about membership, so it must reach
    // the caller as a 500, not tell an own-team caller their resource is gone.
    describe("a failing membership lookup is a 500, not a not-found or forbidden answer", () => {
      const lookupFails = () => {
        mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
        mockedPrisma.teamMember.findUnique.mockRejectedValueOnce(new Error("connection reset"));
      };

      it.each([
        [
          "PUT /alerts/rules/:id (not-found branch)",
          () => {
            mockedPrisma.alertRule.findUnique.mockResolvedValueOnce({ teamId: "t1" });
            return authed(writeApp.put("/api/v1/alerts/rules/rule-1")).send({ enabled: false });
          },
        ],
        [
          "PUT /issues/:id (not-found branch)",
          () => {
            mockedPrisma.issue.findUnique.mockResolvedValueOnce({ id: "issue-1", teamId: "t1" });
            return authed(writeApp.put("/api/v1/issues/issue-1")).send({ status: "RESOLVED" });
          },
        ],
        [
          "GET /alerts/incidents/:id/timeline (not-found branch)",
          () => {
            mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce({ rule: { teamId: "t1" } });
            return authed(writeApp.get("/api/v1/alerts/incidents/inc-1/timeline"));
          },
        ],
        [
          "DELETE /invites/:id (not-found branch)",
          () => {
            mockedPrisma.teamInvite.findUnique.mockResolvedValueOnce({ id: "inv-1", teamId: "t1" });
            return authed(writeApp.delete("/api/v1/invites/inv-1"));
          },
        ],
        ["GET /sources (403 branch)", () => authed(writeApp.get("/api/v1/sources?teamId=t1"))],
        [
          "POST /sources (write gate, 403 branch)",
          () => authed(writeApp.post("/api/v1/sources")).send({ teamId: "t1", name: "web", type: "HTTP" }),
        ],
      ] as const)("%s", async (_name, arrange) => {
        lookupFails();
        const req = arrange();

        const res = await req;

        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "Internal server error" });
        expect(mockedPrisma.alertRule.update).not.toHaveBeenCalled();
        expect(mockedPrisma.issue.update).not.toHaveBeenCalled();
        expect(mockedPrisma.logSource.create).not.toHaveBeenCalled();
        expect(mockedPrisma.teamInvite.deleteMany).not.toHaveBeenCalled();
      });
    });

    it("a non-member still gets 403 on a write route (membership check unchanged)", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);

      const res = await authed(writeApp.post("/api/v1/sources")).send({
        teamId: "t1",
        name: "web",
        type: "HTTP",
      });

      expect(res.status).toBe(403);
      expect(mockedPrisma.logSource.create).not.toHaveBeenCalled();
    });

    it("VIEWER can still read: GET /alerts/incidents/:id/timeline returns 200", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.alertIncident.findUnique.mockResolvedValueOnce({ rule: { teamId: "t1" } });
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership("VIEWER"));
      mockedPrisma.incidentEvent.findMany.mockResolvedValueOnce([]);

      const res = await authed(writeApp.get("/api/v1/alerts/incidents/inc-1/timeline"));

      expect(res.status).toBe(200);
      expect(res.body.events).toEqual([]);
    });

    it("VIEWER can still read: GET /sources returns 200", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(membership("VIEWER"));

      const res = await authed(writeApp.get("/api/v1/sources?teamId=t1"));

      expect(res.status).toBe(200);
    });

    it("canWrite: OWNER, ADMIN and MEMBER may write, VIEWER may not", async () => {
      const { canWrite } = await import("../../src/api/rest/router.js");
      expect(canWrite("OWNER")).toBe(true);
      expect(canWrite("ADMIN")).toBe(true);
      expect(canWrite("MEMBER")).toBe(true);
      expect(canWrite("VIEWER")).toBe(false);
    });
  });

  describe("bounded search inputs", () => {
    // Own app instance: the file-wide app's general limiter (200 requests a
    // minute) is shared by every request in this file, and this block alone
    // sends dozens, so it must not draw from the shared bucket.
    let app: supertest.Agent;
    let boundedServer: Server;

    beforeAll(async () => {
      const { createApp } = await import("../../src/app.js");
      boundedServer = await new Promise<Server>((resolve, reject) => {
        const s = createApp().listen(0);
        s.once("listening", () => resolve(s));
        s.once("error", reject);
      });
      app = supertest(boundedServer);
    });

    afterAll(async () => {
      if (!boundedServer) return;
      await new Promise<void>((resolve, reject) => {
        boundedServer.close((err) => (err ? reject(err) : resolve()));
      });
    });

    // Values mirror the constants in backend/src/constants/search.ts spelled
    // out here so the pins are visible at the route; the unit file
    // tests/unit/search-input-limits.test.ts pins the constants themselves.
    const queryAt = "q".repeat(2000);
    const queryOver = "q".repeat(2001);
    const tokensAt = Array.from({ length: 64 }, (_, i) => `tok${i}`).join(" ");
    const tokensOver = Array.from({ length: 65 }, (_, i) => `tok${i}`).join(" ");

    afterEach(() => {
      // Only spies created by this describe exist at this point (spies are the
      // only thing restoreAllMocks unwraps; the vi.fn() module mocks are
      // re-seeded by the top-level beforeEach), so this just drops the
      // QueryService.prototype spies created below.
      vi.restoreAllMocks();
    });

    function authedMember() {
      // One session value per request: on the natural-language paths the rate
      // gate resolves the session and the handler reuses its user id; every
      // other request resolves it once in the handler.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      });
    }

    function stubEmptySearch() {
      mockedClickhouse.query
        .mockResolvedValueOnce(makeClickhouseResult([{ total: "0" }]))
        .mockResolvedValueOnce(makeClickhouseResult([]));
    }

    it("POST /logs/search accepts a query of exactly the maximum length", async () => {
      authedMember();
      stubEmptySearch();
      const res = await app.post("/api/v1/logs/search").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        query: queryAt,
      });
      expect(res.status).toBe(200);
    });

    it("POST /logs/search rejects a query one character over the maximum with the flatten shape", async () => {
      authedMember();
      const res = await app.post("/api/v1/logs/search").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        query: queryOver,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.query).toBeDefined();
      expect(mockedClickhouse.query).not.toHaveBeenCalled();
    });

    it("POST /logs/search accepts the maximum filter count and rejects one more", async () => {
      authedMember();
      stubEmptySearch();
      const filters = Array.from({ length: 100 }, (_, i) => ({
        field: `field_${i}`,
        operator: "eq",
        value: `v${i}`,
      }));
      const ok = await app.post("/api/v1/logs/search").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        filters,
      });
      expect(ok.status).toBe(200);

      authedMember();
      const over = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", filters: [...filters, { field: "f101", operator: "eq", value: "v101" }] });
      expect(over.status).toBe(400);
      expect(over.body.error.fieldErrors.filters).toBeDefined();
    });

    it("POST /logs/search accepts 64 distinct tokens and rejects 65 with the limit-error shape", async () => {
      authedMember();
      stubEmptySearch();
      const ok = await app.post("/api/v1/logs/search").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        query: tokensAt,
      });
      expect(ok.status).toBe(200);

      authedMember();
      const over = await app.post("/api/v1/logs/search").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        query: tokensOver,
      });
      expect(over.status).toBe(400);
      expect(typeof over.body.error).toBe("string");
      expect(over.body.error).toContain("64 search terms");
      // The refusal happens before the query service runs: no ClickHouse call
      // beyond the two the accepted request already made.
      expect(mockedClickhouse.query).toHaveBeenCalledTimes(2);
    });

    it("POST /logs/search with queryType natural is not refused by the token cap", async () => {
      const searchSpy = vi
        .spyOn(QueryService.prototype, "search")
        .mockResolvedValue({ logs: [], total: 0 } as never);
      authedMember();
      const natural = await app.post("/api/v1/logs/search").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        query: tokensOver,
        queryType: "natural",
      });
      expect(natural.status).toBe(200);
      expect(searchSpy).toHaveBeenCalledTimes(1);

      authedMember();
      const sql = await app.post("/api/v1/logs/search").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        query: tokensOver,
        queryType: "sql",
      });
      expect(sql.status).toBe(400);
      expect(searchSpy).toHaveBeenCalledTimes(1);
    });

    it.each(["facets", "histogram", "patterns"])(
      "POST /logs/%s rejects 65 distinct tokens with the limit-error shape",
      async (route) => {
        authedMember();
        const res = await app.post(`/api/v1/logs/${route}`).set("Authorization", "Bearer sess_admin").send({
          teamId: "t1",
          query: tokensOver,
        });
        expect(res.status).toBe(400);
        expect(typeof res.body.error).toBe("string");
        expect(res.body.error).toContain("64 search terms");
        expect(mockedClickhouse.query).not.toHaveBeenCalled();
      },
    );

    it("POST /logs/search counts repeated tokens once against the token cap", async () => {
      authedMember();
      stubEmptySearch();
      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", query: Array.from({ length: 200 }, () => "alpha").join(" ") });
      expect(res.status).toBe(200);
    });

    it("GET /logs accepts the maximum query length and rejects one character over", async () => {
      authedMember();
      stubEmptySearch();
      const ok = await app
        .get(`/api/v1/logs?teamId=t1&query=${queryAt}`)
        .set("Authorization", "Bearer sess_admin");
      expect(ok.status).toBe(200);

      authedMember();
      const over = await app
        .get(`/api/v1/logs?teamId=t1&query=${queryOver}`)
        .set("Authorization", "Bearer sess_admin");
      expect(over.status).toBe(400);
      expect(over.body.error.fieldErrors.query).toBeDefined();
    });

    it("GET /logs rejects 65 distinct tokens and accepts 64", async () => {
      authedMember();
      stubEmptySearch();
      const ok = await app
        .get(`/api/v1/logs?teamId=t1&query=${encodeURIComponent(tokensAt)}`)
        .set("Authorization", "Bearer sess_admin");
      expect(ok.status).toBe(200);

      authedMember();
      const over = await app
        .get(`/api/v1/logs?teamId=t1&query=${encodeURIComponent(tokensOver)}`)
        .set("Authorization", "Bearer sess_admin");
      expect(over.status).toBe(400);
      expect(typeof over.body.error).toBe("string");
    });

    it("GET /logs with queryType=natural is not refused by the token cap", async () => {
      const searchSpy = vi
        .spyOn(QueryService.prototype, "search")
        .mockResolvedValue({ logs: [], total: 0 } as never);
      authedMember();
      const res = await app
        .get(`/api/v1/logs?teamId=t1&queryType=natural&query=${encodeURIComponent(tokensOver)}`)
        .set("Authorization", "Bearer sess_admin");
      expect(res.status).toBe(200);
      expect(searchSpy).toHaveBeenCalledTimes(1);
    });

    it("POST /query/natural accepts the maximum query and rejects one character over", async () => {
      const explainSpy = vi
        .spyOn(QueryService.prototype, "explainNaturalQuery")
        .mockResolvedValue({ explanation: "stub", filtersApplied: [] } as never);
      authedMember();
      const ok = await app.post("/api/v1/query/natural").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        query: queryAt,
      });
      expect(ok.status).toBe(200);
      expect(explainSpy).toHaveBeenCalledTimes(1);

      authedMember();
      const over = await app.post("/api/v1/query/natural").set("Authorization", "Bearer sess_admin").send({
        teamId: "t1",
        query: queryOver,
      });
      expect(over.status).toBe(400);
      expect(over.body.error.fieldErrors.query).toBeDefined();
      expect(explainSpy).toHaveBeenCalledTimes(1);
    });

    it.each(["facets", "histogram", "patterns"])("POST /logs/%s rejects a query over the maximum", async (route) => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app
        .post(`/api/v1/logs/${route}`)
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", query: queryOver });
      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.query).toBeDefined();
    });

    it("a ~900 KB search query is rejected without reaching queryService.search", async () => {
      const searchSpy = vi.spyOn(QueryService.prototype, "search");
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app
        .post("/api/v1/logs/search")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", query: "x".repeat(900_000) });
      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.query).toBeDefined();
      expect(searchSpy).not.toHaveBeenCalled();
    });

    it("a ~900 KB natural query is rejected without reaching queryService.explainNaturalQuery", async () => {
      const explainSpy = vi.spyOn(QueryService.prototype, "explainNaturalQuery");
      // One session lookup: the natural-query rate gate resolves the caller and
      // the handler reuses it.
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      const res = await app
        .post("/api/v1/query/natural")
        .set("Authorization", "Bearer sess_admin")
        .send({ teamId: "t1", query: "x".repeat(900_000) });
      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.query).toBeDefined();
      expect(explainSpy).not.toHaveBeenCalled();
    });
  });

  describe("bounded duplicate saved-view and maintenance-window names", () => {
    // Own app instance for the same rate-limiter reason as the saved-view
    // blocks above.
    let boundApp: supertest.Agent;
    let boundServer: Server;

    beforeAll(async () => {
      const { createApp } = await import("../../src/app.js");
      boundServer = await new Promise<Server>((resolve, reject) => {
        const s = createApp().listen(0);
        s.once("listening", () => resolve(s));
        s.once("error", reject);
      });
      boundApp = supertest(boundServer);
    });

    afterAll(async () => {
      if (!boundServer) return;
      await new Promise<void>((resolve, reject) => {
        boundServer.close((err) => (err ? reject(err) : resolve()));
      });
    });

    const definition = { filters: [], columns: [], facets: [], exclusions: [], pageSize: 50 };
    const stamp = new Date("2026-03-23T00:00:00.000Z");
    const view = (over: Record<string, unknown> = {}) => ({
      id: "view-7",
      teamId: "t1",
      ownerUserId: "user-1",
      name: "Mine",
      isShared: false,
      isDefault: false,
      definition,
      createdAt: stamp,
      updatedAt: stamp,
      ...over,
    });
    const asMember = () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-1",
        teamId: "t1",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: stamp,
      });
    };
    const duplicate = (body: Record<string, unknown>) =>
      boundApp
        .post("/api/v1/logs/views/view-7/duplicate")
        .set("Authorization", "Bearer sess_admin")
        .send(body);
    const window = (over: Record<string, unknown> = {}) => ({
      teamId: "t1",
      name: "Deploy freeze",
      startsAt: "2026-07-01T00:00:00.000Z",
      endsAt: "2026-07-01T01:00:00.000Z",
      ...over,
    });

    it("rejects a duplicate name of 121 characters and creates nothing", async () => {
      asMember();
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
      mockedPrisma.logView.create.mockResolvedValueOnce(view({ id: "copy" }));

      const res = await duplicate({ teamId: "t1", name: "n".repeat(121) });

      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.name).toBeDefined();
      expect(mockedPrisma.logView.create).not.toHaveBeenCalled();
    });

    it("accepts a duplicate name of 120 characters", async () => {
      asMember();
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
      mockedPrisma.logView.create.mockResolvedValueOnce(view({ id: "copy", name: "n".repeat(120) }));

      const res = await duplicate({ teamId: "t1", name: "n".repeat(120) });

      expect(res.status).toBe(201);
      expect(mockedPrisma.logView.create.mock.calls[0][0].data.name).toBe("n".repeat(120));
    });

    it.each([
      ["omitted", undefined],
      ["empty", ""],
      ["whitespace-only", "   "],
    ])("still names the copy \"<name> (copy)\" for a %s name", async (_label, name) => {
      asMember();
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(view({ name: "Team view" }));
      mockedPrisma.logView.create.mockResolvedValueOnce(view({ id: "copy", name: "Team view (copy)" }));

      const body = name === undefined ? { teamId: "t1" } : { teamId: "t1", name };
      const res = await duplicate(body);

      expect(res.status).toBe(201);
      expect(mockedPrisma.logView.create.mock.calls[0][0].data.name).toBe("Team view (copy)");
    });

    it("rejects a non-string duplicate name instead of ignoring it", async () => {
      asMember();
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
      mockedPrisma.logView.create.mockResolvedValueOnce(view({ id: "copy" }));

      const res = await duplicate({ teamId: "t1", name: 42 });

      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.name).toBeDefined();
      expect(mockedPrisma.logView.create).not.toHaveBeenCalled();
    });

    it("looks up membership and stores the copy under the teamId of the body", async () => {
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce({
        id: "member-2",
        teamId: "t2",
        userId: "user-1",
        role: "MEMBER",
        joinedAt: stamp,
      });
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(view({ teamId: "t2" }));
      mockedPrisma.logView.create.mockResolvedValueOnce(view({ id: "copy", teamId: "t2" }));

      const res = await duplicate({ teamId: "t2", name: "Copy" });

      expect(res.status).toBe(201);
      expect(mockedPrisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId: "t2", userId: "user-1" } },
      });
      expect(mockedPrisma.logView.create.mock.calls[0][0].data.teamId).toBe("t2");
    });

    it("rejects a duplicate body without teamId", async () => {
      asMember();
      mockedPrisma.logView.findUnique.mockResolvedValueOnce(view());
      mockedPrisma.logView.create.mockResolvedValueOnce(view({ id: "copy" }));

      const res = await duplicate({ name: "Copy" });

      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.teamId).toBeDefined();
      expect(mockedPrisma.logView.create).not.toHaveBeenCalled();
    });

    it("validates the duplicate body before the membership lookup", async () => {
      // The caller is not a member of the team the body names: the schema
      // refuses the over-long name first, so no teamMember lookup happens at
      // all (the same order as POST /logs/views).
      mockedPrisma.session.findUnique.mockResolvedValueOnce(makeSession({ userId: "user-1" }));
      mockedPrisma.teamMember.findUnique.mockResolvedValueOnce(null);
      mockedPrisma.logView.create.mockResolvedValueOnce(view({ id: "copy" }));

      const res = await duplicate({ teamId: "t1", name: "n".repeat(121) });

      expect(res.status).toBe(400);
      expect(mockedPrisma.teamMember.findUnique).not.toHaveBeenCalled();
      expect(mockedPrisma.logView.create).not.toHaveBeenCalled();
    });

    it("rejects a maintenance window name of 201 characters and creates nothing", async () => {
      asMember();
      mockedPrisma.maintenanceWindow.create.mockResolvedValueOnce({ id: "mw-1" });

      const res = await boundApp
        .post("/api/v1/maintenance-windows")
        .set("Authorization", "Bearer sess_admin")
        .send(window({ name: "n".repeat(201) }));

      expect(res.status).toBe(400);
      expect(res.body.error.fieldErrors.name).toBeDefined();
      expect(mockedPrisma.maintenanceWindow.create).not.toHaveBeenCalled();
    });

    it("accepts a maintenance window name of 200 characters", async () => {
      asMember();
      mockedPrisma.maintenanceWindow.create.mockResolvedValueOnce({ id: "mw-1", name: "n".repeat(200) });

      const res = await boundApp
        .post("/api/v1/maintenance-windows")
        .set("Authorization", "Bearer sess_admin")
        .send(window({ name: "n".repeat(200) }));

      expect(res.status).toBe(201);
      expect(mockedPrisma.maintenanceWindow.create.mock.calls[0][0].data.name).toBe("n".repeat(200));
    });
  });
});
