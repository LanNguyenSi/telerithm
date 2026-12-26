import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mocks — must appear before any import that resolves the mocked modules
// ---------------------------------------------------------------------------

const {
  mockTeamInviteCreate,
  mockTeamInviteFindUnique,
  mockTeamInviteUpdate,
  mockTeamInviteUpdateMany,
  mockTeamInviteFindMany,
  mockTeamInviteDelete,
  mockTeamInviteDeleteMany,
  mockTeamMemberFindUnique,
  mockTeamMemberCreate,
  mockTeamMemberUpdate,
  mockTeamMemberDelete,
  mockTeamMemberFindFirst,
  mockTeamMemberUpsert,
  mockTeamMemberFindMany,
  mockTxTeamMemberFindUnique,
  mockTxUserFindUnique,
  mockUserFindUnique,
  mockUserUpdate,
  mockTeamFindUnique,
  mockTeamCreate,
  mockTeamFindUniqueOrThrow,
  mockTransaction,
  mockAlertSubscriptionDeleteMany,
  mockSessionFindUnique,
  mockLogSourceFindMany,
  mockLogSourceFindUnique,
  mockLogSourceUpdate,
  mockLogSourceDelete,
  mockLogSourceCreate,
  configMock,
} = vi.hoisted(() => ({
  mockTeamInviteCreate: vi.fn(),
  mockTeamInviteFindUnique: vi.fn(),
  mockTeamInviteUpdate: vi.fn(),
  mockTeamInviteUpdateMany: vi.fn(),
  mockTeamInviteFindMany: vi.fn(),
  mockTeamInviteDelete: vi.fn(),
  mockTeamInviteDeleteMany: vi.fn(),
  mockTeamMemberFindUnique: vi.fn(),
  mockTeamMemberCreate: vi.fn(),
  mockTeamMemberUpdate: vi.fn(),
  mockTeamMemberDelete: vi.fn(),
  mockTeamMemberFindFirst: vi.fn(),
  mockTeamMemberUpsert: vi.fn(),
  mockTeamMemberFindMany: vi.fn(),
  mockTxTeamMemberFindUnique: vi.fn(),
  mockTxUserFindUnique: vi.fn(),
  mockUserFindUnique: vi.fn(),
  mockUserUpdate: vi.fn(),
  mockTeamFindUnique: vi.fn(),
  mockTeamCreate: vi.fn(),
  mockTeamFindUniqueOrThrow: vi.fn(),
  mockTransaction: vi.fn(),
  mockAlertSubscriptionDeleteMany: vi.fn(),
  mockSessionFindUnique: vi.fn(),
  mockLogSourceFindMany: vi.fn(),
  mockLogSourceFindUnique: vi.fn(),
  mockLogSourceUpdate: vi.fn(),
  mockLogSourceDelete: vi.fn(),
  mockLogSourceCreate: vi.fn(),
  configMock: { multiTenant: true, registrationMode: "approval", adminEmail: undefined as string | undefined },
}));

vi.mock("../../src/config/index.js", () => ({
  config: configMock,
}));

vi.mock("../../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  createChildLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock("../../src/repositories/prisma.js", () => ({
  prisma: {
    teamInvite: {
      create: mockTeamInviteCreate,
      findUnique: mockTeamInviteFindUnique,
      update: mockTeamInviteUpdate,
      updateMany: mockTeamInviteUpdateMany,
      findMany: mockTeamInviteFindMany,
      delete: mockTeamInviteDelete,
      deleteMany: mockTeamInviteDeleteMany,
    },
    teamMember: {
      findUnique: mockTeamMemberFindUnique,
      create: mockTeamMemberCreate,
      update: mockTeamMemberUpdate,
      delete: mockTeamMemberDelete,
      findFirst: mockTeamMemberFindFirst,
      upsert: mockTeamMemberUpsert,
      findMany: mockTeamMemberFindMany,
    },
    user: {
      findUnique: mockUserFindUnique,
      update: mockUserUpdate,
    },
    team: {
      findUnique: mockTeamFindUnique,
      create: mockTeamCreate,
      findUniqueOrThrow: mockTeamFindUniqueOrThrow,
    },
    logSource: {
      findMany: mockLogSourceFindMany,
      findUnique: mockLogSourceFindUnique,
      update: mockLogSourceUpdate,
      delete: mockLogSourceDelete,
      create: mockLogSourceCreate,
    },
    alertSubscription: {
      deleteMany: mockAlertSubscriptionDeleteMany,
    },
    session: {
      findUnique: mockSessionFindUnique,
    },
    $transaction: mockTransaction,
  },
}));

import { TeamService } from "../../src/services/team/team-service.js";
import { sourceKeyHint } from "../../src/utils/source-key-hint.js";
import { InviteRejectedError } from "../../src/errors.js";
import { hashValue } from "../../src/utils/id.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TEAM_A = "team-aaa";
const TEAM_B = "team-bbb";
const USER_ID = "user-1";
const ACTOR_ID = "actor-1";

// The join token the caller holds; the database row holds only its SHA-256.
const INVITE_TOKEN = "inv_abcdef0123456789abcdef01";

function makeInvite(overrides: Record<string, unknown> = {}) {
  return {
    id: "invite-1",
    teamId: TEAM_A,
    email: null,
    tokenHash: hashValue(INVITE_TOKEN),
    role: "MEMBER",
    createdBy: ACTOR_ID,
    expiresAt: new Date(Date.now() + 60_000),
    usedAt: null,
    createdAt: new Date("2024-01-15T10:00:00.000Z"),
    ...overrides,
  };
}

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: USER_ID,
    email: "u@example.com",
    name: "User One",
    role: "USER",
    status: "ACTIVE",
    createdAt: new Date("2024-01-15T10:00:00.000Z"),
    ...overrides,
  };
}

// A teamMember.findUnique that answers by the teamId AND user id of the
// composite key it was asked for, so one mock serves a lookup of the accepting
// user and a lookup of the invite's creator without either one inheriting the
// other's answer, and without a creator's role in another team being read as
// the role in the invite's team.
function membershipsByTeamAndUser(rows: Array<{ teamId: string; userId: string; role: string }>) {
  return async ({ where }: { where: { teamId_userId: { teamId: string; userId: string } } }) =>
    rows.find(
      (row) => row.userId === where.teamId_userId.userId && row.teamId === where.teamId_userId.teamId,
    ) ?? null;
}

// ---------------------------------------------------------------------------
// createInvite
// ---------------------------------------------------------------------------

describe("TeamService.createInvite", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    configMock.multiTenant = true;
    service = new TeamService();
  });

  it("creates an invite scoped to the given teamId/creator/role/email", async () => {
    mockTeamInviteCreate.mockResolvedValue(makeInvite({ teamId: TEAM_A, email: "x@y.com", role: "ADMIN" }));

    const result = await service.createInvite(TEAM_A, ACTOR_ID, "ADMIN", "x@y.com");

    expect(mockTeamInviteCreate).toHaveBeenCalledWith({
      data: {
        teamId: TEAM_A,
        email: "x@y.com",
        tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        role: "ADMIN",
        createdBy: ACTOR_ID,
        expiresAt: expect.any(Date),
      },
    });
    expect(result.teamId).toBe(TEAM_A);
    expect(result.role).toBe("ADMIN");
  });

  it("returns the clear token once and writes only its SHA-256 to the row", async () => {
    mockTeamInviteCreate.mockResolvedValue(makeInvite());

    const result = await service.createInvite(TEAM_A, ACTOR_ID);

    expect(result.token).toMatch(/^inv_[0-9a-f]{24}$/);
    const data = mockTeamInviteCreate.mock.calls[0][0].data;
    expect(data.tokenHash).toBe(hashValue(result.token));
    expect(data).not.toHaveProperty("token");
    expect(Object.values(data)).not.toContain(result.token);
  });

  it("defaults role to MEMBER and email to null when omitted", async () => {
    mockTeamInviteCreate.mockResolvedValue(makeInvite());

    await service.createInvite(TEAM_A, ACTOR_ID);

    expect(mockTeamInviteCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ role: "MEMBER", email: null }),
      }),
    );
  });

  it("rejects invite creation in single-tenant mode regardless of team/role and never touches prisma", async () => {
    configMock.multiTenant = false;

    await expect(service.createInvite(TEAM_A, ACTOR_ID, "ADMIN")).rejects.toThrow(
      "Invites are disabled in single-tenant mode",
    );
    expect(mockTeamInviteCreate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// acceptInvite
// ---------------------------------------------------------------------------

describe("TeamService.acceptInvite", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    configMock.multiTenant = true;
    service = new TeamService();
    // The invite's creator holds the right by default: an ACTIVE OWNER of the
    // invite's team, read through the transaction client and answered by the
    // teamId and user id it was asked for. A test that needs a creator who lost
    // the right says so on these two mocks, and the accepting user's own
    // lookups keep their own answers.
    mockTxTeamMemberFindUnique.mockImplementation(
      membershipsByTeamAndUser([{ teamId: TEAM_A, userId: ACTOR_ID, role: "OWNER" }]),
    );
    mockTxUserFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        where.id === ACTOR_ID ? { id: ACTOR_ID, status: "ACTIVE" } : null,
    );
    mockTransaction.mockImplementation(
      async (arg: Array<Promise<unknown>> | ((tx: unknown) => Promise<unknown>)) =>
        typeof arg === "function"
          ? arg({
              teamInvite: { updateMany: mockTeamInviteUpdateMany },
              teamMember: { create: mockTeamMemberCreate, findUnique: mockTxTeamMemberFindUnique },
              user: { findUnique: mockTxUserFindUnique },
            })
          : Promise.all(arg),
    );
  });

  it("looks up the invite by token, checks membership scoped to the invite's team, and creates a membership with the invite's role", async () => {
    const invite = makeInvite({ teamId: TEAM_A, role: "VIEWER" });
    mockTeamInviteFindUnique.mockResolvedValue(invite);
    mockTeamMemberFindUnique.mockResolvedValue(null);
    mockTeamMemberCreate.mockResolvedValue({ id: "tm-1" });
    mockTeamInviteUpdateMany.mockResolvedValue({ count: 1 });
    mockTeamFindUniqueOrThrow.mockResolvedValue({
      id: TEAM_A,
      name: "Team A",
      slug: "team-a",
      createdAt: new Date("2024-01-15T10:00:00.000Z"),
    });

    const result = await service.acceptInvite(INVITE_TOKEN, USER_ID);

    expect(mockTeamInviteFindUnique).toHaveBeenCalledWith({ where: { tokenHash: hashValue(INVITE_TOKEN) } });
    expect(mockTeamMemberFindUnique).toHaveBeenCalledWith({
      where: { teamId_userId: { teamId: TEAM_A, userId: USER_ID } },
    });
    expect(mockTransaction).toHaveBeenCalledOnce();
    // The invite is consumed inside the transaction with the usedAt and
    // expiresAt guards in the where clause, so only one concurrent accept
    // can match a row.
    expect(mockTeamInviteUpdateMany).toHaveBeenCalledWith({
      where: { id: invite.id, usedAt: null, expiresAt: { gt: expect.any(Date) } },
      data: { usedAt: expect.any(Date) },
    });
    expect(mockTeamMemberCreate).toHaveBeenCalledWith({
      data: { teamId: TEAM_A, userId: USER_ID, role: "VIEWER" },
    });
    expect(mockTeamFindUniqueOrThrow).toHaveBeenCalledWith({ where: { id: TEAM_A } });
    expect(result).toEqual({
      id: TEAM_A,
      name: "Team A",
      slug: "team-a",
      createdAt: "2024-01-15T10:00:00.000Z",
    });
  });

  it("does not accept the stored hash as the token: the presented value is hashed before the lookup", async () => {
    const invite = makeInvite();
    mockTeamInviteFindUnique.mockImplementation(async ({ where }: { where: { tokenHash: string } }) =>
      where.tokenHash === invite.tokenHash ? invite : null,
    );

    await expect(service.acceptInvite(invite.tokenHash, USER_ID)).rejects.toThrow("Invalid invite token");
    expect(mockTeamMemberFindUnique).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("rejects an invalid (unknown) token before touching membership state", async () => {
    mockTeamInviteFindUnique.mockResolvedValue(null);

    await expect(service.acceptInvite("bogus-token", USER_ID)).rejects.toThrow(
      "Invalid invite token",
    );
    await expect(service.acceptInvite("bogus-token", USER_ID)).rejects.toBeInstanceOf(InviteRejectedError);
    expect(mockTeamMemberFindUnique).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("rejects an already-used invite (usedAt set) and never creates a membership", async () => {
    // usedAt is checked before expiresAt in the source; a used-but-unexpired
    // invite must still be rejected. Guards against invite-token replay.
    const invite = makeInvite({ usedAt: new Date("2026-06-01T00:00:00.000Z") });
    mockTeamInviteFindUnique.mockResolvedValue(invite);

    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toThrow(
      "Invite already used",
    );
    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toBeInstanceOf(InviteRejectedError);
    expect(mockTeamMemberFindUnique).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("rejects an expired invite and never creates a membership", async () => {
    const invite = makeInvite({ expiresAt: new Date(Date.now() - 1000) });
    mockTeamInviteFindUnique.mockResolvedValue(invite);

    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toThrow("Invite expired");
    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toBeInstanceOf(InviteRejectedError);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("rejects when the invite is email-restricted and the accepting user's email does not match (prevents token hijack by another user)", async () => {
    const invite = makeInvite({ email: "owner@team-a.com" });
    mockTeamInviteFindUnique.mockResolvedValue(invite);
    mockUserFindUnique.mockResolvedValue(makeUser({ id: USER_ID, email: "someone-else@x.com" }));

    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toThrow(
      "Invite is for a different email",
    );
    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toBeInstanceOf(InviteRejectedError);
    expect(mockUserFindUnique).toHaveBeenCalledWith({ where: { id: USER_ID } });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("rejects when the user is already a member of the invite's team, scoped to that exact team+user pair", async () => {
    const invite = makeInvite({ teamId: TEAM_A });
    mockTeamInviteFindUnique.mockResolvedValue(invite);
    mockTeamMemberFindUnique.mockResolvedValue({ id: "existing-membership" });

    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toThrow(
      "Already a member of this team",
    );
    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toBeInstanceOf(InviteRejectedError);
    expect(mockTeamMemberFindUnique).toHaveBeenCalledWith({
      where: { teamId_userId: { teamId: TEAM_A, userId: USER_ID } },
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("throws Invite already used and creates no membership when a concurrent accept won the consume (guarded updateMany matches 0 rows)", async () => {
    // The pre-check passed for this caller, but another request flipped
    // usedAt first, so the guarded updateMany inside the transaction
    // matches nothing. Only the winner may create the membership.
    const invite = makeInvite({ teamId: TEAM_A });
    mockTeamInviteFindUnique.mockResolvedValue(invite);
    mockTeamMemberFindUnique.mockResolvedValue(null);
    mockTeamInviteUpdateMany.mockResolvedValue({ count: 0 });
    mockTeamFindUniqueOrThrow.mockResolvedValue({
      id: TEAM_A,
      name: "Team A",
      slug: "team-a",
      createdAt: new Date("2024-01-15T10:00:00.000Z"),
    });

    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toThrow(
      "Invite already used",
    );
    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toBeInstanceOf(InviteRejectedError);
    expect(mockTeamInviteUpdateMany).toHaveBeenCalledWith({
      where: { id: invite.id, usedAt: null, expiresAt: { gt: expect.any(Date) } },
      data: { usedAt: expect.any(Date) },
    });
    expect(mockTeamMemberCreate).not.toHaveBeenCalled();
  });

  it("rejects the second of two accepts run one after the other against a shared invite row, creating exactly one membership", async () => {
    // The guarded updateMany is the arbiter: the mock evaluates the where
    // clause against one row the way the database would, so a consume where
    // clause without the usedAt guard would let both accepts match.
    const invite = makeInvite({ teamId: TEAM_A });
    mockTeamInviteFindUnique.mockResolvedValue(invite);
    mockTeamMemberFindUnique.mockResolvedValue(null);
    mockTeamMemberCreate.mockResolvedValue({ id: "tm-1" });
    mockTeamFindUniqueOrThrow.mockResolvedValue({
      id: TEAM_A,
      name: "Team A",
      slug: "team-a",
      createdAt: new Date("2024-01-15T10:00:00.000Z"),
    });
    const row = { usedAt: null as Date | null };
    mockTeamInviteUpdateMany.mockImplementation(
      async (args: { where: { usedAt?: null; expiresAt?: { gt: Date } }; data: { usedAt: Date } }) => {
        const usedMatches = args.where.usedAt === undefined || row.usedAt === args.where.usedAt;
        const expiresMatches = !args.where.expiresAt || invite.expiresAt > args.where.expiresAt.gt;
        if (!usedMatches || !expiresMatches) return { count: 0 };
        row.usedAt = args.data.usedAt;
        return { count: 1 };
      },
    );

    // These accepts run sequentially, not concurrently. The second still
    // passes the pre-transaction checks because the mocked findUnique keeps
    // handing out the pre-consume snapshot; only the guarded updateMany
    // against the shared row decides.
    await service.acceptInvite(INVITE_TOKEN, USER_ID);
    await expect(service.acceptInvite(INVITE_TOKEN, "user-2")).rejects.toThrow(
      "Invite already used",
    );
    expect(mockTeamMemberCreate).toHaveBeenCalledTimes(1);
  });

  it("keeps the invite unused when the membership create fails inside the transaction, because the rollback discards the staged consume", async () => {
    const invite = makeInvite({ teamId: TEAM_A });
    mockTeamInviteFindUnique.mockResolvedValue(invite);
    mockTeamMemberFindUnique.mockResolvedValue(null);
    mockTeamFindUniqueOrThrow.mockResolvedValue({
      id: TEAM_A,
      name: "Team A",
      slug: "team-a",
      createdAt: new Date("2024-01-15T10:00:00.000Z"),
    });

    // A transaction mock with commit semantics: the consume is staged by
    // updateMany and only written to the shared row when the callback
    // returns, so a later failure discards the staged usedAt the way a
    // database rollback discards the UPDATE.
    const row = { usedAt: null as Date | null };
    let stagedUsedAt: Date | null = null;
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      try {
        await fn({
          teamInvite: { updateMany: mockTeamInviteUpdateMany },
          teamMember: { create: mockTeamMemberCreate, findUnique: mockTxTeamMemberFindUnique },
          user: { findUnique: mockTxUserFindUnique },
        });
      } catch (error) {
        stagedUsedAt = null;
        throw error;
      }
      row.usedAt = stagedUsedAt;
    });
    mockTeamInviteUpdateMany.mockImplementation(
      async (args: { where: { usedAt?: null }; data: { usedAt: Date } }) => {
        if (row.usedAt !== null) return { count: 0 };
        stagedUsedAt = args.data.usedAt;
        return { count: 1 };
      },
    );
    mockTeamMemberCreate.mockRejectedValueOnce(new Error("membership insert failed"));

    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toThrow(
      "membership insert failed",
    );
    expect(mockTeamInviteUpdateMany).toHaveBeenCalledOnce();
    expect(row.usedAt).toBeNull();

    // The invite stayed unused, so a later accept can still consume it.
    mockTeamMemberCreate.mockResolvedValue({ id: "tm-1" });
    await expect(service.acceptInvite(INVITE_TOKEN, "user-2")).resolves.toMatchObject({ id: TEAM_A });
    expect(row.usedAt).not.toBeNull();
    expect(mockTeamMemberCreate).toHaveBeenCalledTimes(2);
  });

  it("throws Invite expired when the invite expires between the pre-check and the consume", async () => {
    vi.useFakeTimers();
    try {
      const base = new Date("2026-01-01T00:00:00.000Z").getTime();
      vi.setSystemTime(base);
      const invite = makeInvite({ teamId: TEAM_A, expiresAt: new Date(base + 50) });
      mockTeamInviteFindUnique.mockResolvedValue(invite);
      mockTeamMemberFindUnique.mockImplementation(async () => {
        // The clock crosses expiresAt while the membership lookup is in flight.
        vi.advanceTimersByTime(100);
        return null;
      });
      mockTeamInviteUpdateMany.mockResolvedValue({ count: 0 });

      await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toThrow("Invite expired");
      // Same rejection through the race branch is typed as well: reset the
      // clock so the repeat call runs the same path as the first one.
      vi.setSystemTime(base);
      await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toBeInstanceOf(InviteRejectedError);
      expect(mockTeamMemberCreate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("consumes an email-bound invite through the same guarded updateMany when the emails match", async () => {
    const invite = makeInvite({ teamId: TEAM_A, email: "u@example.com" });
    mockTeamInviteFindUnique.mockResolvedValue(invite);
    mockUserFindUnique.mockResolvedValue(makeUser({ id: USER_ID, email: "u@example.com" }));
    mockTeamMemberFindUnique.mockResolvedValue(null);
    mockTeamInviteUpdateMany.mockResolvedValue({ count: 1 });
    mockTeamMemberCreate.mockResolvedValue({ id: "tm-1" });
    mockTeamFindUniqueOrThrow.mockResolvedValue({
      id: TEAM_A,
      name: "Team A",
      slug: "team-a",
      createdAt: new Date("2024-01-15T10:00:00.000Z"),
    });

    await service.acceptInvite(INVITE_TOKEN, USER_ID);

    expect(mockUserFindUnique).toHaveBeenCalledWith({ where: { id: USER_ID } });
    expect(mockTeamInviteUpdateMany).toHaveBeenCalledWith({
      where: { id: invite.id, usedAt: null, expiresAt: { gt: expect.any(Date) } },
      data: { usedAt: expect.any(Date) },
    });
    expect(mockTeamMemberCreate).toHaveBeenCalledWith({
      data: { teamId: TEAM_A, userId: USER_ID, role: "MEMBER" },
    });
  });

  it("accepts an invite whose creator is an ACTIVE ADMIN of the team", async () => {
    const invite = makeInvite({ teamId: TEAM_A });
    mockTeamInviteFindUnique.mockResolvedValue(invite);
    mockTeamMemberFindUnique.mockResolvedValue(null);
    mockTxTeamMemberFindUnique.mockImplementation(
      membershipsByTeamAndUser([{ teamId: TEAM_A, userId: ACTOR_ID, role: "ADMIN" }]),
    );
    mockTeamInviteUpdateMany.mockResolvedValue({ count: 1 });
    mockTeamMemberCreate.mockResolvedValue({ id: "tm-1" });
    mockTeamFindUniqueOrThrow.mockResolvedValue({
      id: TEAM_A,
      name: "Team A",
      slug: "team-a",
      createdAt: new Date("2024-01-15T10:00:00.000Z"),
    });

    await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).resolves.toMatchObject({ id: TEAM_A });
    expect(mockTeamMemberCreate).toHaveBeenCalledWith({
      data: { teamId: TEAM_A, userId: USER_ID, role: "MEMBER" },
    });
  });

  // One row per way the creator can lose the right to invite; everything else
  // about the invite and the accepting user stays valid. The pre-transaction
  // membership read keeps a creator who still holds the right, so a refusal can
  // only come from the read the check does inside the transaction. A membership
  // row names the team it belongs to, so the check cannot read a role held in
  // another team as the role in the invite's team.
  describe.each([
    {
      name: "is no longer a member of the team",
      memberships: [] as Array<{ teamId: string; userId: string; role: string }>,
      creatorUser: { id: ACTOR_ID, status: "ACTIVE" },
    },
    {
      name: "is a MEMBER of the team",
      memberships: [{ teamId: TEAM_A, userId: ACTOR_ID, role: "MEMBER" }],
      creatorUser: { id: ACTOR_ID, status: "ACTIVE" },
    },
    {
      name: "is a VIEWER of the team",
      memberships: [{ teamId: TEAM_A, userId: ACTOR_ID, role: "VIEWER" }],
      creatorUser: { id: ACTOR_ID, status: "ACTIVE" },
    },
    {
      name: "is an OWNER of another team only",
      memberships: [{ teamId: TEAM_B, userId: ACTOR_ID, role: "OWNER" }],
      creatorUser: { id: ACTOR_ID, status: "ACTIVE" },
    },
    {
      name: "has no user row any more",
      memberships: [{ teamId: TEAM_A, userId: ACTOR_ID, role: "OWNER" }],
      creatorUser: null,
    },
    {
      name: "is DISABLED",
      memberships: [{ teamId: TEAM_A, userId: ACTOR_ID, role: "OWNER" }],
      creatorUser: { id: ACTOR_ID, status: "DISABLED" },
    },
    {
      name: "is back to PENDING",
      memberships: [{ teamId: TEAM_A, userId: ACTOR_ID, role: "OWNER" }],
      creatorUser: { id: ACTOR_ID, status: "PENDING" },
    },
  ])("rejects when the invite's creator $name", ({ memberships, creatorUser }) => {
    it("answers the same rejection as any other refused invite, without consuming it or joining anyone", async () => {
      const invite = makeInvite({ teamId: TEAM_A });
      mockTeamInviteFindUnique.mockResolvedValue(invite);
      mockTeamMemberFindUnique.mockImplementation(
        membershipsByTeamAndUser([{ teamId: TEAM_A, userId: ACTOR_ID, role: "OWNER" }]),
      );
      mockTxTeamMemberFindUnique.mockImplementation(membershipsByTeamAndUser(memberships));
      mockTxUserFindUnique.mockResolvedValue(creatorUser);
      // A consume would mark the shared row used and let the membership in:
      // a refused invite must leave both untouched.
      const row = { usedAt: null as Date | null };
      mockTeamInviteUpdateMany.mockImplementation(async (args: { data: { usedAt: Date } }) => {
        row.usedAt = args.data.usedAt;
        return { count: 1 };
      });
      mockTeamMemberCreate.mockResolvedValue({ id: "tm-1" });
      mockTeamFindUniqueOrThrow.mockResolvedValue({
        id: TEAM_A,
        name: "Team A",
        slug: "team-a",
        createdAt: new Date("2024-01-15T10:00:00.000Z"),
      });

      await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toThrow("Invite is no longer valid");
      await expect(service.acceptInvite(INVITE_TOKEN, USER_ID)).rejects.toBeInstanceOf(InviteRejectedError);
      expect(mockTeamInviteUpdateMany).not.toHaveBeenCalled();
      expect(row.usedAt).toBeNull();
      expect(mockTeamMemberCreate).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// listInvites
// ---------------------------------------------------------------------------

describe("TeamService.listInvites", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new TeamService();
  });

  it("scopes the query to the given teamId and excludes used/expired invites", async () => {
    mockTeamInviteFindMany.mockResolvedValue([makeInvite({ teamId: TEAM_A })]);

    const result = await service.listInvites(TEAM_A);

    expect(mockTeamInviteFindMany).toHaveBeenCalledWith({
      where: { teamId: TEAM_A, usedAt: null, expiresAt: { gt: expect.any(Date) } },
      orderBy: { createdAt: "desc" },
    });
    expect(result).toHaveLength(1);
    expect(result[0].teamId).toBe(TEAM_A);
  });

  it("lists an invite without its token and without the stored hash", async () => {
    mockTeamInviteFindMany.mockResolvedValue([makeInvite()]);

    const [listed] = await service.listInvites(TEAM_A);

    expect(Object.keys(listed).sort()).toEqual(
      ["createdAt", "createdBy", "email", "expiresAt", "id", "role", "teamId", "usedAt"],
    );
  });

  it("never leaks another team's invites — a different teamId produces a differently-scoped query", async () => {
    mockTeamInviteFindMany.mockResolvedValue([]);

    await service.listInvites(TEAM_B);

    expect(mockTeamInviteFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ teamId: TEAM_B }) }),
    );
  });

  it("returns an empty array when there are no active invites", async () => {
    mockTeamInviteFindMany.mockResolvedValue([]);

    const result = await service.listInvites(TEAM_A);

    expect(result).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// revokeInvite
// ---------------------------------------------------------------------------

describe("TeamService.revokeInvite", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new TeamService();
  });

  it("deletes the invite scoped to BOTH inviteId and teamId (never an unscoped delete)", async () => {
    mockTeamInviteDeleteMany.mockResolvedValue({ count: 1 });

    await service.revokeInvite("invite-1", TEAM_A);

    expect(mockTeamInviteDeleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "invite-1", teamId: TEAM_A },
    });
  });

  it("throws when no row matches — missing invite", async () => {
    mockTeamInviteDeleteMany.mockResolvedValue({ count: 0 });

    await expect(service.revokeInvite("missing-invite", TEAM_A)).rejects.toThrow(
      "Invite not found",
    );
  });

  it("throws when the invite belongs to a different team (cross-tenant revoke stays a no-op)", async () => {
    // The scoped where clause means a TEAM_A invite id paired with TEAM_B
    // matches zero rows; the service must surface that, not silently succeed.
    mockTeamInviteDeleteMany.mockResolvedValue({ count: 0 });

    await expect(service.revokeInvite("invite-1", TEAM_B)).rejects.toThrow("Invite not found");
    expect(mockTeamInviteDeleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "invite-1", teamId: TEAM_B },
    });
  });
});

// ---------------------------------------------------------------------------
// addUserToTeam: a role change below the invite-management role takes the
// user's unused invites of that team with it
// ---------------------------------------------------------------------------

describe("TeamService.addUserToTeam", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTransaction.mockImplementation(async (ops: Array<Promise<unknown>>) => Promise.all(ops));
    service = new TeamService();
  });

  describe.each(["MEMBER", "VIEWER"])("when an existing membership is set to %s", (role) => {
    it("changes the role and deletes that user's unused invites of that team in one transaction", async () => {
      const updated = Promise.resolve({ id: "tm-1", teamId: TEAM_A, userId: USER_ID, role });
      const deleted = Promise.resolve({ count: 3 });
      mockTeamMemberFindUnique.mockResolvedValue({ id: "tm-1", teamId: TEAM_A, userId: USER_ID, role: "OWNER" });
      mockTeamMemberUpdate.mockReturnValue(updated);
      mockTeamInviteDeleteMany.mockReturnValue(deleted);

      const result = await service.addUserToTeam(USER_ID, TEAM_A, role as "MEMBER" | "VIEWER");

      expect(mockTeamMemberUpdate).toHaveBeenCalledExactlyOnceWith({
        where: { teamId_userId: { teamId: TEAM_A, userId: USER_ID } },
        data: { role },
      });
      // Scoped by team AND creator, and only while unused: another creator's
      // invite, another team's invite and an already-used one all stay.
      expect(mockTeamInviteDeleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { teamId: TEAM_A, createdBy: USER_ID, usedAt: null },
      });
      expect(mockTransaction).toHaveBeenCalledExactlyOnceWith([updated, deleted]);
      expect(result).toEqual({ id: "tm-1", teamId: TEAM_A, userId: USER_ID, role });
    });
  });

  describe.each(["ADMIN", "OWNER"])("when an existing membership is set to %s", (role) => {
    it("changes the role alone: no invite is touched and no transaction is opened", async () => {
      mockTeamMemberFindUnique.mockResolvedValue({ id: "tm-1", teamId: TEAM_A, userId: USER_ID, role: "MEMBER" });
      mockTeamMemberUpdate.mockResolvedValue({ id: "tm-1", teamId: TEAM_A, userId: USER_ID, role });

      const result = await service.addUserToTeam(USER_ID, TEAM_A, role as "ADMIN" | "OWNER");

      expect(mockTeamMemberUpdate).toHaveBeenCalledExactlyOnceWith({
        where: { teamId_userId: { teamId: TEAM_A, userId: USER_ID } },
        data: { role },
      });
      expect(mockTeamInviteDeleteMany).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
      expect(result).toEqual({ id: "tm-1", teamId: TEAM_A, userId: USER_ID, role });
    });
  });

  it("creates the membership alone when the user was not a member yet, whatever the role", async () => {
    mockTeamMemberFindUnique.mockResolvedValue(null);
    mockTeamMemberCreate.mockResolvedValue({ id: "tm-new", teamId: TEAM_A, userId: USER_ID, role: "MEMBER" });

    await service.addUserToTeam(USER_ID, TEAM_A, "MEMBER");

    expect(mockTeamMemberCreate).toHaveBeenCalledExactlyOnceWith({
      data: { userId: USER_ID, teamId: TEAM_A, role: "MEMBER" },
    });
    expect(mockTeamMemberUpdate).not.toHaveBeenCalled();
    expect(mockTeamInviteDeleteMany).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// removeUserFromTeam
// ---------------------------------------------------------------------------

describe("TeamService.removeUserFromTeam", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockTransaction.mockImplementation(async (ops: Array<Promise<unknown>>) => Promise.all(ops));
    service = new TeamService();
  });

  it("deletes the membership scoped to the exact teamId_userId composite key", async () => {
    mockTeamMemberDelete.mockResolvedValue({ id: "tm-1" });

    await service.removeUserFromTeam(USER_ID, TEAM_A);

    expect(mockTeamMemberDelete).toHaveBeenCalledExactlyOnceWith({
      where: { teamId_userId: { teamId: TEAM_A, userId: USER_ID } },
    });
  });

  it("deletes the user's subscriptions of that team only, in the same transaction as the membership", async () => {
    const deleteSubs = Promise.resolve({ count: 2 });
    const deleteInvites = Promise.resolve({ count: 1 });
    const deleteMember = Promise.resolve({ id: "tm-1" });
    mockAlertSubscriptionDeleteMany.mockReturnValue(deleteSubs);
    mockTeamInviteDeleteMany.mockReturnValue(deleteInvites);
    mockTeamMemberDelete.mockReturnValue(deleteMember);

    await service.removeUserFromTeam(USER_ID, TEAM_A);

    expect(mockAlertSubscriptionDeleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { teamId: TEAM_A, userId: USER_ID },
    });
    expect(mockTeamMemberDelete).toHaveBeenCalledExactlyOnceWith({
      where: { teamId_userId: { teamId: TEAM_A, userId: USER_ID } },
    });
    expect(mockTransaction).toHaveBeenCalledExactlyOnceWith([deleteSubs, deleteInvites, deleteMember]);
  });

  it("deletes only the user's unused invites of that team, in the same transaction as the membership", async () => {
    // Scoped by team AND creator, and only while unused: another creator's
    // invite, another team's invite and an already-used one all stay.
    mockTeamInviteDeleteMany.mockResolvedValue({ count: 1 });
    mockTeamMemberDelete.mockResolvedValue({ id: "tm-1" });

    await service.removeUserFromTeam(USER_ID, TEAM_A);

    expect(mockTeamInviteDeleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { teamId: TEAM_A, createdBy: USER_ID, usedAt: null },
    });
    const ops = mockTransaction.mock.calls[0][0] as unknown[];
    expect(ops).toHaveLength(3);
  });

  it("fails safely (no silent cross-team fallback) when the user is not a member of the given team", async () => {
    mockTeamMemberDelete.mockRejectedValue(new Error("Record to delete does not exist (P2025)"));

    await expect(service.removeUserFromTeam(USER_ID, TEAM_B)).rejects.toThrow("P2025");
    expect(mockTeamMemberDelete).toHaveBeenCalledExactlyOnceWith({
      where: { teamId_userId: { teamId: TEAM_B, userId: USER_ID } },
    });
    expect(mockAlertSubscriptionDeleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { teamId: TEAM_B, userId: USER_ID },
    });
    expect(mockTeamInviteDeleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { teamId: TEAM_B, createdBy: USER_ID, usedAt: null },
    });
  });
});

// ---------------------------------------------------------------------------
// createTeam: the token is resolved through the shared active-session check
// ---------------------------------------------------------------------------

describe("TeamService.createTeam session check", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    configMock.multiTenant = true;
    service = new TeamService();
  });

  it("rejects a token whose user is DISABLED and creates nothing", async () => {
    mockSessionFindUnique.mockResolvedValue({
      userId: USER_ID,
      tokenHash: hashValue("sess_x"),
      expiresAt: new Date(Date.now() + 60_000),
      user: { status: "DISABLED" },
    });

    await expect(service.createTeam("sess_x", "T", "t")).rejects.toThrow("Unauthorized");
    expect(mockTeamCreate).not.toHaveBeenCalled();
  });

  it("creates the team for a token whose user is ACTIVE, with that user as OWNER", async () => {
    mockSessionFindUnique.mockResolvedValue({
      userId: USER_ID,
      tokenHash: hashValue("sess_x"),
      expiresAt: new Date(Date.now() + 60_000),
      user: { status: "ACTIVE" },
    });
    mockTeamCreate.mockResolvedValue({ id: "team-new", name: "T", slug: "t", createdAt: new Date() });

    await service.createTeam("sess_x", "T", "t");

    expect(mockTeamCreate).toHaveBeenCalledWith({
      data: { name: "T", slug: "t", members: { create: { userId: USER_ID, role: "OWNER" } } },
    });
  });
});

// ---------------------------------------------------------------------------
// approveUser
// ---------------------------------------------------------------------------

describe("TeamService.approveUser", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new TeamService();
  });

  it("activates the exact userId and auto-assigns a MEMBER role on the default team when single-tenant and unassigned", async () => {
    configMock.multiTenant = false;
    mockUserUpdate.mockResolvedValue(makeUser({ id: USER_ID, role: "USER", status: "ACTIVE" }));
    mockTeamMemberFindFirst.mockResolvedValue(null);
    mockTeamFindUnique.mockResolvedValue({ id: "default-team", name: "Default", slug: "default" });
    mockTeamMemberUpsert.mockResolvedValue({ id: "tm-new" });

    const result = await service.approveUser(USER_ID);

    expect(mockUserUpdate).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: { status: "ACTIVE" },
      select: { id: true, email: true, name: true, role: true, status: true, createdAt: true },
    });
    expect(mockTeamMemberFindFirst).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(mockTeamFindUnique).toHaveBeenCalledWith({ where: { slug: "default" } });
    expect(mockTeamMemberUpsert).toHaveBeenCalledWith({
      where: { teamId_userId: { teamId: "default-team", userId: USER_ID } },
      create: { teamId: "default-team", userId: USER_ID, role: "MEMBER" },
      update: { role: "MEMBER" },
    });
    expect(result.id).toBe(USER_ID);
    expect(result.status).toBe("ACTIVE");
  });

  it("assigns OWNER (not MEMBER) when the approved user's role is ADMIN", async () => {
    configMock.multiTenant = false;
    mockUserUpdate.mockResolvedValue(makeUser({ id: USER_ID, role: "ADMIN" }));
    mockTeamMemberFindFirst.mockResolvedValue(null);
    mockTeamFindUnique.mockResolvedValue({ id: "default-team", name: "Default", slug: "default" });
    mockTeamMemberUpsert.mockResolvedValue({ id: "tm-new" });

    await service.approveUser(USER_ID);

    expect(mockTeamMemberUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { teamId: "default-team", userId: USER_ID, role: "OWNER" },
        update: { role: "OWNER" },
      }),
    );
  });

  it("does not touch team membership at all in multi-tenant mode (no automatic team grant)", async () => {
    configMock.multiTenant = true;
    mockUserUpdate.mockResolvedValue(makeUser({ id: USER_ID }));

    await service.approveUser(USER_ID);

    expect(mockTeamMemberFindFirst).not.toHaveBeenCalled();
    expect(mockTeamMemberUpsert).not.toHaveBeenCalled();
  });

  it("does not reassign role when the user already has a team membership in single-tenant mode", async () => {
    configMock.multiTenant = false;
    mockUserUpdate.mockResolvedValue(makeUser({ id: USER_ID }));
    mockTeamMemberFindFirst.mockResolvedValue({ id: "existing-tm", teamId: TEAM_A, userId: USER_ID, role: "MEMBER" });

    await service.approveUser(USER_ID);

    expect(mockTeamFindUnique).not.toHaveBeenCalled();
    expect(mockTeamMemberUpsert).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// listTeamsForUser
// ---------------------------------------------------------------------------

describe("TeamService.listTeamsForUser", () => {
  let service: TeamService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new TeamService();
  });

  it("carries the caller's own membership role on each team", async () => {
    mockTeamMemberFindMany.mockResolvedValue([
      {
        userId: USER_ID,
        role: "VIEWER",
        team: { id: TEAM_A, name: "A", slug: "a", createdAt: new Date("2024-01-15T10:00:00.000Z") },
      },
      {
        userId: USER_ID,
        role: "OWNER",
        team: { id: TEAM_B, name: "B", slug: "b", createdAt: new Date("2024-02-01T10:00:00.000Z") },
      },
    ]);

    const teams = await service.listTeamsForUser(USER_ID);

    expect(teams).toEqual([
      { id: TEAM_A, name: "A", slug: "a", createdAt: "2024-01-15T10:00:00.000Z", role: "VIEWER" },
      { id: TEAM_B, name: "B", slug: "b", createdAt: "2024-02-01T10:00:00.000Z", role: "OWNER" },
    ]);
  });

  it("reads only the caller's memberships and never loads other members", async () => {
    mockTeamMemberFindMany.mockResolvedValue([]);

    await service.listTeamsForUser(USER_ID);

    expect(mockTeamMemberFindMany).toHaveBeenCalledExactlyOnceWith({
      where: { userId: USER_ID },
      include: { team: true },
    });
  });
});

// ---------------------------------------------------------------------------
// listSources / renameSource: the ingest key is opt-in
// ---------------------------------------------------------------------------

describe("TeamService source key visibility", () => {
  let service: TeamService;

  const sourceRow = (overrides: Record<string, unknown> = {}) => ({
    id: "src-1",
    teamId: TEAM_A,
    name: "web",
    type: "HTTP",
    config: {},
    retentionDays: 7,
    apiKeyHash: hashValue("lf_secret"),
    keyHint: "****",
    createdAt: new Date("2024-01-15T10:00:00.000Z"),
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    service = new TeamService();
  });

  it("listSources with the hint view returns keyHint and never the full key", async () => {
    mockLogSourceFindMany.mockResolvedValue([
      sourceRow({ apiKeyHash: hashValue("lf_0123456789abcdef01234567"), keyHint: "lf_****4567" }),
    ]);

    const sources = await service.listSources(TEAM_A, { keyView: "hint" });

    expect(mockLogSourceFindMany).toHaveBeenCalledExactlyOnceWith({ where: { teamId: TEAM_A } });
    expect(sources).toEqual([
      {
        id: "src-1",
        teamId: TEAM_A,
        name: "web",
        type: "HTTP",
        config: {},
        retentionDays: 7,
        createdAt: "2024-01-15T10:00:00.000Z",
        keyHint: "lf_****4567",
      },
    ]);
    expect("apiKey" in sources[0]).toBe(false);
    expect(JSON.stringify(sources)).not.toContain(hashValue("lf_0123456789abcdef01234567"));
  });

  it("listSources with the none view omits both apiKey and keyHint (absent, not masked)", async () => {
    mockLogSourceFindMany.mockResolvedValue([sourceRow(), sourceRow({ id: "src-2" })]);

    const sources = await service.listSources(TEAM_A, { keyView: "none" });

    expect(sources).toHaveLength(2);
    for (const source of sources) {
      expect("apiKey" in source).toBe(false);
      expect("keyHint" in source).toBe(false);
    }
    expect(JSON.stringify(sources)).not.toContain(hashValue("lf_secret"));
  });

  it("renameSource updates by id and team, and applies the same key view", async () => {
    mockLogSourceUpdate.mockResolvedValue(sourceRow({ name: "renamed", keyHint: "lf_****4567" }));

    const withHint = await service.renameSource(TEAM_A, "src-1", "renamed", { keyView: "hint" });
    const withoutKey = await service.renameSource(TEAM_A, "src-1", "renamed", { keyView: "none" });

    expect(mockLogSourceUpdate).toHaveBeenCalledWith({
      where: { id: "src-1", teamId: TEAM_A },
      data: { name: "renamed" },
    });
    expect(withHint).toMatchObject({ name: "renamed", keyHint: "lf_****4567" });
    expect("apiKey" in withHint).toBe(false);
    expect("apiKey" in withoutKey).toBe(false);
    expect("keyHint" in withoutKey).toBe(false);
  });

  it("deleteSource deletes the row scoped by id and team and returns nothing", async () => {
    mockLogSourceDelete.mockResolvedValue(sourceRow());

    const result = await service.deleteSource(TEAM_A, "src-1");

    expect(mockLogSourceDelete).toHaveBeenCalledExactlyOnceWith({ where: { id: "src-1", teamId: TEAM_A } });
    expect(result).toBeUndefined();
  });

  it("deleteSource lets Prisma's not-found error reach the caller", async () => {
    mockLogSourceDelete.mockRejectedValue(Object.assign(new Error("not found"), { code: "P2025" }));

    await expect(service.deleteSource(TEAM_A, "src-1")).rejects.toMatchObject({ code: "P2025" });
  });

  it("rotateSourceKey writes the new key's hash and hint together, scoped by id and team, and returns the clear key", async () => {
    mockLogSourceUpdate.mockImplementation(async (args: { data: Record<string, unknown> }) =>
      sourceRow({ ...args.data }),
    );

    const rotated = await service.rotateSourceKey(TEAM_A, "src-1");

    expect(rotated.apiKey).toMatch(/^lf_[0-9a-f]{24}$/);
    expect(mockLogSourceUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: "src-1", teamId: TEAM_A },
      data: { apiKeyHash: hashValue(rotated.apiKey!), keyHint: sourceKeyHint(rotated.apiKey!) },
    });
    expect(rotated.apiKey).not.toBe("lf_secret");
    expect("keyHint" in rotated).toBe(false);
    expect(JSON.stringify(rotated)).not.toContain(hashValue(rotated.apiKey!));
  });

  it("rotateSourceKey draws a different key on each call", async () => {
    mockLogSourceUpdate.mockImplementation(async (args: { data: Record<string, unknown> }) =>
      sourceRow({ ...args.data }),
    );

    const first = await service.rotateSourceKey(TEAM_A, "src-1");
    const second = await service.rotateSourceKey(TEAM_A, "src-1");

    expect(first.apiKey).not.toBe(second.apiKey);
  });

  it("createSource writes only the hash and hint of the key it returns, and the key is of the same format as a rotated one", async () => {
    mockLogSourceCreate.mockImplementation(async (args: { data: Record<string, unknown> }) =>
      sourceRow({ ...args.data }),
    );
    mockLogSourceUpdate.mockImplementation(async (args: { data: Record<string, unknown> }) =>
      sourceRow({ ...args.data }),
    );

    const created = await service.createSource(TEAM_A, "web", "HTTP");
    const rotated = await service.rotateSourceKey(TEAM_A, "src-1");

    expect(created.apiKey).toMatch(/^lf_[0-9a-f]{24}$/);
    expect(rotated.apiKey).toMatch(/^lf_[0-9a-f]{24}$/);
    expect(mockLogSourceCreate).toHaveBeenCalledExactlyOnceWith({
      data: {
        teamId: TEAM_A,
        name: "web",
        type: "HTTP",
        config: {},
        retentionDays: 7,
        apiKeyHash: hashValue(created.apiKey!),
        keyHint: sourceKeyHint(created.apiKey!),
      },
    });
    expect(JSON.stringify(mockLogSourceCreate.mock.calls)).not.toContain(created.apiKey);
  });
});

describe("sourceKeyHint", () => {
  it("keeps the prefix through the first underscore and the last four characters", () => {
    expect(sourceKeyHint("lf_0123456789abcdef01234567")).toBe("lf_****4567");
  });

  it("caps the visible prefix at eight characters", () => {
    expect(sourceKeyHint("telerithm_0123456789abcdef")).toBe("telerith****cdef");
  });

  it("shows no prefix for a key without an underscore", () => {
    expect(sourceKeyHint("0123456789abcdef")).toBe("****cdef");
  });

  it("hints a 12-character key whose 8-character prefix plus 4-character tail leave 0 hidden as ****", () => {
    expect(sourceKeyHint("abcdefg_hijk")).toBe("****");
  });

  it("keeps the shape for a 16-character key without an underscore (4 shown, 12 hidden)", () => {
    expect(sourceKeyHint("abcdefghijklmnop")).toBe("****mnop");
  });

  it("hints a 16-character key with an 8-character prefix (8 shown plus 4 tail, 4 hidden) as ****", () => {
    expect(sourceKeyHint("abcdefg_hijklmno")).toBe("****");
  });

  it("keeps the shape when exactly 8 characters stay hidden", () => {
    expect(sourceKeyHint("lf_0123456789ab")).toBe("lf_****89ab");
  });

  it("hints as **** when only 7 characters stay hidden", () => {
    expect(sourceKeyHint("lf_0123456789a")).toBe("****");
  });

  it("hints a short key that would leave 3 characters hidden as **** only", () => {
    expect(sourceKeyHint("lf_abcdefg")).toBe("****");
  });

  it("hints the empty key as ****", () => {
    expect(sourceKeyHint("")).toBe("****");
  });
});
