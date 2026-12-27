import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";

// Route-level tests for revoking access: a session stops working when its user
// is not ACTIVE, an admin disabling a user deletes that user's sessions and
// their unused invites, POST /auth/logout ends the presented session only, and
// removing a member from a team removes that member's subscriptions and their
// unused invites of that team in the same transaction (as does an
// add-to-team that changes an existing membership to a read-only role). Own
// app instance, like ingest-incident-subscription-routes.test.ts, to stay
// clear of the shared app's rate-limit budget.

vi.mock("../../src/ingestion/ingestion-service.js", () => ({
  IngestBatchTooLargeError: class IngestBatchTooLargeError extends Error {},
  SourceNotFoundError: class SourceNotFoundError extends Error {},
  IngestContentRejectedError: class IngestContentRejectedError extends Error {},
  IngestionService: class {
    events = { on: vi.fn(), off: vi.fn(), emit: vi.fn() };
    ingest = vi.fn();
  },
}));

const { subscribeCalls } = vi.hoisted(() => ({
  subscribeCalls: [] as Array<{ teamId: string; revalidate?: () => Promise<boolean> }>,
}));

// Records what the route hands to the stream and ends the response, so the
// heartbeat check can be driven directly (the timing is in streaming-service.test.ts).
vi.mock("../../src/services/streaming/streaming-service.js", () => ({
  StreamingService: class {
    subscribe(teamId: string, res: { end: () => void }, _filters: unknown, revalidate?: () => Promise<boolean>) {
      subscribeCalls.push({ teamId, revalidate });
      res.end();
      return () => {};
    }
  },
}));

vi.mock("../../src/utils/password.js", () => ({
  hashPassword: vi.fn(async () => "hash"),
  hashPasswordSync: vi.fn(() => "hash"),
  verifyPassword: vi.fn(async () => true),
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
    subscriptionsMaxPerUserPerTeam: 20,
    // Cap checked by IssueService.trackErrors; the key must be present so
    // a mocked config never compares against undefined. Default mirrors the
    // config default.
    issuesMaxPerTeam: 10000,
  },
}));

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../../src/repositories/prisma.js", () => ({
  prisma: {
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
    session: { findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
    user: { findUnique: vi.fn(), update: vi.fn() },
    teamMember: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), delete: vi.fn() },
    teamInvite: { deleteMany: vi.fn() },
    alertSubscription: { deleteMany: vi.fn() },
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
  redis: {
    get: vi.fn(),
    set: vi.fn(),
    getdel: vi.fn(),
    keys: vi.fn(),
    del: vi.fn(),
    ping: vi.fn(),
    connect: vi.fn(),
    quit: vi.fn(),
    on: vi.fn(),
  },
  connectRedis: vi.fn(),
  disconnectRedis: vi.fn(),
}));

import { prisma } from "../../src/repositories/prisma.js";
import { redis } from "../../src/repositories/redis.js";
import { hashValue } from "../../src/utils/id.js";

type Mock = ReturnType<typeof vi.fn>;
const db = prisma as unknown as {
  $transaction: Mock;
  session: { findUnique: Mock; create: Mock; deleteMany: Mock };
  user: { findUnique: Mock; update: Mock };
  teamMember: { findMany: Mock; findUnique: Mock; update: Mock; delete: Mock };
  teamInvite: { deleteMany: Mock };
  alertSubscription: { deleteMany: Mock };
};

const redisMock = redis as unknown as { getdel: ReturnType<typeof vi.fn> };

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

type Status = "ACTIVE" | "PENDING" | "DISABLED";

// Session rows by token; the user status is the one the session lookup returns.
function sessionFor(token: string, userId: string, status: Status) {
  return {
    id: `row-${token}`,
    userId,
    tokenHash: hashValue(token),
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    user: { status },
  };
}

// Looks a row up by token (bearer) or by id (a stream opened with a ticket).
function mockSessions(...rows: Array<ReturnType<typeof sessionFor>>) {
  db.session.findUnique.mockImplementation(
    async ({ where }: { where: { tokenHash?: string; id?: string } }) =>
      rows.find((row) => (where.tokenHash !== undefined ? row.tokenHash === where.tokenHash : row.id === where.id)) ?? null,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation(async (ops: Array<Promise<unknown>>) => Promise.all(ops));
  db.teamMember.findMany.mockResolvedValue([]);
  db.session.deleteMany.mockResolvedValue({ count: 1 });
  db.teamInvite.deleteMany.mockResolvedValue({ count: 0 });
});

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe("a session whose user is not ACTIVE", () => {
  it("is accepted for an ACTIVE user (control)", async () => {
    mockSessions(sessionFor("sess_a", "u1", "ACTIVE"));

    const res = await app.get("/api/v1/teams").set(bearer("sess_a"));

    expect(res.status).toBe(200);
  });

  it("is rejected with 401 on a bearer route once the user is DISABLED", async () => {
    mockSessions(sessionFor("sess_a", "u1", "DISABLED"));

    const res = await app.get("/api/v1/teams").set(bearer("sess_a"));

    expect(res.status).toBe(401);
    expect(db.teamMember.findMany).not.toHaveBeenCalled();
  });

  it("is rejected with 401 when the user is PENDING", async () => {
    mockSessions(sessionFor("sess_a", "u1", "PENDING"));

    const res = await app.get("/api/v1/teams").set(bearer("sess_a"));

    expect(res.status).toBe(401);
  });

  it("is rejected with 401 on the log stream, by header and by ticket", async () => {
    mockSessions(sessionFor("sess_a", "u1", "DISABLED"));
    redisMock.getdel.mockResolvedValue(JSON.stringify({ sessionId: "row-sess_a", userId: "u1", teamId: "t1" }));

    const byHeader = await app.get("/api/v1/stream/logs?teamId=t1").set(bearer("sess_a"));
    const byTicket = await app.get("/api/v1/stream/logs?teamId=t1&ticket=tk");

    expect(byHeader.status).toBe(401);
    expect(byTicket.status).toBe(401);
  });

  it("is rejected with 401 on the admin routes even for a DISABLED admin", async () => {
    mockSessions(sessionFor("sess_admin", "admin-1", "DISABLED"));
    db.user.findUnique.mockResolvedValue({ id: "admin-1", role: "ADMIN" });

    const res = await app.get("/api/v1/admin/stats").set(bearer("sess_admin"));

    expect(res.status).toBe(401);
  });

  it("works again after the user is re-enabled and logs in afresh", async () => {
    db.user.findUnique.mockResolvedValue({
      id: "u1",
      email: "u1@test.com",
      passwordHash: "hash",
      name: "U One",
      role: "USER",
      status: "ACTIVE",
      createdAt: new Date("2026-03-23T00:00:00.000Z"),
    });
    db.session.create.mockResolvedValue({ id: "new-row" });

    const login = await app
      .post("/api/v1/auth/login")
      .send({ email: "u1@test.com", password: "pw-long-enough" });

    expect(login.status).toBe(200);
    const token = login.body.token as string;
    expect(token).toMatch(/^sess_[0-9a-f]{24}$/);
    // The row written carries the SHA-256 of the token the caller got, and the
    // clear token in no column.
    expect(db.session.create).toHaveBeenCalledOnce();
    const written = db.session.create.mock.calls[0][0].data;
    expect(written.tokenHash).toBe(hashValue(token));
    expect(written.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.values(written)).not.toContain(token);
    mockSessions(sessionFor(token, "u1", "ACTIVE"));
    const res = await app.get("/api/v1/teams").set(bearer(token));
    expect(res.status).toBe(200);
  });

  it("cannot log in while DISABLED", async () => {
    db.user.findUnique.mockResolvedValue({
      id: "u1",
      email: "u1@test.com",
      passwordHash: "hash",
      status: "DISABLED",
    });

    const login = await app
      .post("/api/v1/auth/login")
      .send({ email: "u1@test.com", password: "pw-long-enough" });

    expect(login.status).toBe(401);
    expect(db.session.create).not.toHaveBeenCalled();
  });
});

describe("GET /api/v1/stream/logs re-validation", () => {
  beforeEach(() => {
    subscribeCalls.length = 0;
    db.teamMember.findUnique.mockResolvedValue({ id: "tm", teamId: "t1", userId: "u1", role: "MEMBER" });
  });

  async function openStream(by: "header" | "ticket") {
    mockSessions(sessionFor("sess_a", "u1", "ACTIVE"));
    redisMock.getdel.mockResolvedValue(JSON.stringify({ sessionId: "row-sess_a", userId: "u1", teamId: "t1" }));
    const req =
      by === "header"
        ? app.get("/api/v1/stream/logs?teamId=t1").set(bearer("sess_a"))
        : app.get("/api/v1/stream/logs?teamId=t1&ticket=tk");
    await req;
    expect(subscribeCalls).toHaveLength(1);
    expect(subscribeCalls[0].teamId).toBe("t1");
    return subscribeCalls[0].revalidate!;
  }

  it("hands the stream a check that passes while session and membership hold", async () => {
    const revalidate = await openStream("header");

    await expect(revalidate()).resolves.toBe(true);
  });

  it("does the same for a stream opened with a ticket, which keeps the session by id", async () => {
    const revalidate = await openStream("ticket");

    await expect(revalidate()).resolves.toBe(true);
  });

  it("refuses a stream whose bearer is the stored hash of a live session", async () => {
    mockSessions(sessionFor("sess_a", "u1", "ACTIVE"));

    const res = await app.get("/api/v1/stream/logs?teamId=t1").set(bearer(hashValue("sess_a")));

    expect(res.status).toBe(401);
    expect(subscribeCalls).toHaveLength(0);
  });

  it("fails the ticket stream's check once the user is disabled after the stream opened", async () => {
    const revalidate = await openStream("ticket");
    mockSessions(sessionFor("sess_a", "u1", "DISABLED"));

    await expect(revalidate()).resolves.toBe(false);
  });

  it("fails the ticket stream's check once the session is deleted after the stream opened", async () => {
    const revalidate = await openStream("ticket");
    mockSessions();

    await expect(revalidate()).resolves.toBe(false);
  });

  it("fails the ticket stream's check once the user is removed from the team after the stream opened", async () => {
    const revalidate = await openStream("ticket");
    db.teamMember.findUnique.mockResolvedValue(null);

    await expect(revalidate()).resolves.toBe(false);
  });

  it("fails the check once the user is disabled after the stream opened", async () => {
    const revalidate = await openStream("header");
    mockSessions(sessionFor("sess_a", "u1", "DISABLED"));

    await expect(revalidate()).resolves.toBe(false);
  });

  it("fails the check once the session is deleted after the stream opened", async () => {
    const revalidate = await openStream("header");
    mockSessions();

    await expect(revalidate()).resolves.toBe(false);
  });

  it("fails the check once the user is removed from the team after the stream opened", async () => {
    const revalidate = await openStream("header");
    db.teamMember.findUnique.mockResolvedValue(null);

    await expect(revalidate()).resolves.toBe(false);
  });
});

describe("PUT /api/v1/admin/users/:id", () => {
  const updated = (status: Status) => ({
    id: "target",
    email: "t@test.com",
    name: "T",
    role: "USER",
    status,
    createdAt: new Date("2026-03-23T00:00:00.000Z"),
  });

  beforeEach(() => {
    mockSessions(sessionFor("sess_admin", "admin-1", "ACTIVE"));
    db.user.findUnique.mockResolvedValue({ id: "admin-1", role: "ADMIN" });
  });

  it("deletes every session of the user it disables", async () => {
    db.user.update.mockResolvedValue(updated("DISABLED"));

    const res = await app
      .put("/api/v1/admin/users/target")
      .set(bearer("sess_admin"))
      .send({ disabled: true });

    expect(res.status).toBe(200);
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { userId: "target" } });
    // Issuing an invite takes an ACTIVE user who may manage invites, so the
    // disabled user's unused invites go too, in every team (no team filter),
    // and only the unused ones.
    expect(db.teamInvite.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { createdBy: "target", usedAt: null },
    });
  });

  it("deletes the sessions when the status is set to DISABLED directly", async () => {
    db.user.update.mockResolvedValue(updated("DISABLED"));

    const res = await app
      .put("/api/v1/admin/users/target")
      .set(bearer("sess_admin"))
      .send({ status: "DISABLED" });

    expect(res.status).toBe(200);
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { userId: "target" } });
    expect(db.teamInvite.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { createdBy: "target", usedAt: null },
    });
  });

  it("deletes the sessions and the invites when the status is set to PENDING", async () => {
    db.user.update.mockResolvedValue(updated("PENDING"));

    const res = await app
      .put("/api/v1/admin/users/target")
      .set(bearer("sess_admin"))
      .send({ status: "PENDING" });

    expect(res.status).toBe(200);
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { userId: "target" } });
    expect(db.teamInvite.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { createdBy: "target", usedAt: null },
    });
  });

  it("keeps the sessions when it re-enables the user", async () => {
    db.user.update.mockResolvedValue(updated("ACTIVE"));

    const res = await app
      .put("/api/v1/admin/users/target")
      .set(bearer("sess_admin"))
      .send({ disabled: false });

    expect(res.status).toBe(200);
    expect(db.session.deleteMany).not.toHaveBeenCalled();
    expect(db.teamInvite.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps the sessions of an ACTIVE user whose role changes", async () => {
    db.user.update.mockResolvedValue(updated("ACTIVE"));

    const res = await app.put("/api/v1/admin/users/target").set(bearer("sess_admin")).send({ role: "ADMIN" });

    expect(res.status).toBe(200);
    expect(db.session.deleteMany).not.toHaveBeenCalled();
    expect(db.teamInvite.deleteMany).not.toHaveBeenCalled();
  });

  it("still cleans up a role-only change on a user who is already not ACTIVE", async () => {
    // No status in the request, so the update runs on its own; the stored
    // status is what decides, and a user already DISABLED is still cleaned up.
    db.user.update.mockResolvedValue(updated("DISABLED"));

    const res = await app.put("/api/v1/admin/users/target").set(bearer("sess_admin")).send({ role: "ADMIN" });

    expect(res.status).toBe(200);
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { userId: "target" } });
    expect(db.teamInvite.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { createdBy: "target", usedAt: null },
    });
  });

  it.each<Status>(["DISABLED", "PENDING"])("sets %s and runs both deletes in one transaction", async (status) => {
    // Capture what $transaction is handed: a cleanup that was moved out of the
    // transaction would run as a separate write and survive the status change
    // failing, so both deletes must be inside the same transaction array.
    const txOps: Array<{ del?: string; where?: unknown }> = [];
    db.$transaction.mockImplementation(async (ops: Array<{ del?: string; where?: unknown }>) => {
      txOps.push(...ops);
      return Promise.all(ops);
    });
    db.user.update.mockImplementation(async () => updated(status));
    db.session.deleteMany.mockImplementation((a: { where: unknown }) => ({ del: "session", where: a.where }));
    db.teamInvite.deleteMany.mockImplementation((a: { where: unknown }) => ({ del: "invite", where: a.where }));

    const res = await app.put("/api/v1/admin/users/target").set(bearer("sess_admin")).send({ status });

    expect(res.status).toBe(200);
    expect(res.body.user.status).toBe(status);
    expect(txOps.filter((o) => o.del)).toEqual([
      { del: "session", where: { userId: "target" } },
      { del: "invite", where: { createdBy: "target", usedAt: null } },
    ]);
  });

  it("answers 404 and keeps the cleanup inside the failed update's transaction when the user does not exist", async () => {
    let txOps: unknown[] = [];
    db.$transaction.mockImplementation(async (ops: unknown[]) => {
      txOps = ops;
      return Promise.all(ops);
    });
    db.user.update.mockRejectedValue(Object.assign(new Error("not found"), { code: "P2025" }));

    const res = await app.put("/api/v1/admin/users/ghost").set(bearer("sess_admin")).send({ disabled: true });

    expect(res.status).toBe(404);
    // Nothing persists: both cleanups are queued in the same transaction as the
    // update that failed, so the database rolls all three back together.
    expect(txOps).toHaveLength(3);
  });
});

describe("POST /api/v1/auth/logout", () => {
  it("deletes the presented session by its token and answers 204", async () => {
    mockSessions(sessionFor("sess_phone", "u1", "ACTIVE"), sessionFor("sess_laptop", "u1", "ACTIVE"));

    const res = await app.post("/api/v1/auth/logout").set(bearer("sess_phone"));

    expect(res.status).toBe(204);
    expect(db.session.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { tokenHash: hashValue("sess_phone") } });
  });

  it("leaves the user's other sessions alone: the delete is keyed on the token, not on the user", async () => {
    mockSessions(sessionFor("sess_phone", "u1", "ACTIVE"), sessionFor("sess_laptop", "u1", "ACTIVE"));

    await app.post("/api/v1/auth/logout").set(bearer("sess_phone"));

    const where = db.session.deleteMany.mock.calls[0][0].where;
    expect(where).not.toHaveProperty("userId");
    expect(where.tokenHash).not.toBe(hashValue("sess_laptop"));
  });

  it("answers 401 without a token and deletes nothing", async () => {
    const res = await app.post("/api/v1/auth/logout");

    expect(res.status).toBe(401);
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });

  it("answers 401 when the stored hash is presented as the token, and deletes nothing", async () => {
    mockSessions(sessionFor("sess_phone", "u1", "ACTIVE"));

    const res = await app.post("/api/v1/auth/logout").set(bearer(hashValue("sess_phone")));

    expect(res.status).toBe(401);
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });

  it("answers 401 for an unknown token and deletes nothing", async () => {
    mockSessions();

    const res = await app.post("/api/v1/auth/logout").set(bearer("sess_unknown"));

    expect(res.status).toBe(401);
    expect(db.session.deleteMany).not.toHaveBeenCalled();
  });
});

describe("removing a member from a team", () => {
  beforeEach(() => {
    mockSessions(sessionFor("sess_admin", "admin-1", "ACTIVE"));
    db.user.findUnique.mockResolvedValue({ id: "admin-1", role: "ADMIN" });
    db.alertSubscription.deleteMany.mockResolvedValue({ count: 2 });
    db.teamMember.delete.mockResolvedValue({ id: "tm-1" });
  });

  it("DELETE /admin/users/:id/remove-from-team/:teamId deletes the member's subscriptions of that team with the membership", async () => {
    const res = await app.delete("/api/v1/admin/users/u9/remove-from-team/t1").set(bearer("sess_admin"));

    expect(res.status).toBe(204);
    expect(db.alertSubscription.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { teamId: "t1", userId: "u9" },
    });
    // Their unused invites of that team go with the membership: scoped by team
    // AND creator, used invites excluded, so another creator's invite, another
    // team's invite and an already-used one all stay.
    expect(db.teamInvite.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { teamId: "t1", createdBy: "u9", usedAt: null },
    });
    expect(db.teamMember.delete).toHaveBeenCalledExactlyOnceWith({
      where: { teamId_userId: { teamId: "t1", userId: "u9" } },
    });
    expect(db.$transaction).toHaveBeenCalledOnce();
  });

  it("DELETE /admin/teams/:id/members/:userId deletes the member's subscriptions of that team with the membership", async () => {
    const res = await app.delete("/api/v1/admin/teams/t1/members/u9").set(bearer("sess_admin"));

    expect(res.status).toBe(204);
    expect(db.alertSubscription.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { teamId: "t1", userId: "u9" },
    });
    expect(db.teamInvite.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { teamId: "t1", createdBy: "u9", usedAt: null },
    });
    expect(db.teamMember.delete).toHaveBeenCalledExactlyOnceWith({
      where: { teamId_userId: { teamId: "t1", userId: "u9" } },
    });
    expect(db.$transaction).toHaveBeenCalledOnce();
  });

  it("DELETE /admin/teams/:id/members/:userId still answers 404 for a user who is not a member", async () => {
    db.teamMember.delete.mockRejectedValue(
      Object.assign(new Error("Record to delete does not exist"), {
        code: "P2025",
        name: "PrismaClientKnownRequestError",
      }),
    );

    const res = await app.delete("/api/v1/admin/teams/t1/members/ghost").set(bearer("sess_admin"));

    expect(res.status).toBe(404);
  });
});

describe("POST /api/v1/admin/users/:id/add-to-team changes an existing membership", () => {
  beforeEach(() => {
    mockSessions(sessionFor("sess_admin", "admin-1", "ACTIVE"));
    db.user.findUnique.mockResolvedValue({ id: "admin-1", role: "ADMIN" });
    // The user is already an OWNER of t1, so every role below that is a change
    // of an existing membership rather than a new member.
    db.teamMember.findUnique.mockResolvedValue({
      id: "tm-1",
      teamId: "t1",
      userId: "u9",
      role: "OWNER",
      joinedAt: new Date("2026-03-23T00:00:00.000Z"),
    });
    db.teamMember.update.mockImplementation(
      async ({ data }: { data: { role: string } }) => ({
        id: "tm-1",
        teamId: "t1",
        userId: "u9",
        role: data.role,
        joinedAt: new Date("2026-03-23T00:00:00.000Z"),
      }),
    );
  });

  describe.each(["MEMBER", "VIEWER"])("to %s", (role) => {
    it("deletes that user's unused invites of that team with the role change", async () => {
      const res = await app
        .post("/api/v1/admin/users/u9/add-to-team")
        .set(bearer("sess_admin"))
        .send({ teamId: "t1", role });

      expect(res.status).toBe(201);
      expect(res.body.membership.role).toBe(role);
      expect(db.teamMember.update).toHaveBeenCalledOnce();
      // Scoped by team AND creator, used invites excluded: another creator's
      // invite, another team's invite and an already-used one all stay.
      expect(db.teamInvite.deleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { teamId: "t1", createdBy: "u9", usedAt: null },
      });
      expect(db.$transaction).toHaveBeenCalledOnce();
    });
  });

  describe.each(["ADMIN", "OWNER"])("to %s", (role) => {
    it("changes the role alone: the user may still manage invites, so nothing else is touched", async () => {
      const res = await app
        .post("/api/v1/admin/users/u9/add-to-team")
        .set(bearer("sess_admin"))
        .send({ teamId: "t1", role });

      expect(res.status).toBe(201);
      expect(res.body.membership.role).toBe(role);
      expect(db.teamInvite.deleteMany).not.toHaveBeenCalled();
    });
  });
});
