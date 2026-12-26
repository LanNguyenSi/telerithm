import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const {
  mockUpdateMany,
  mockCount,
  mockCreate,
  mockDeleteMany,
  mockLogError,
  mockLogInfo,
} = vi.hoisted(() => ({
  mockUpdateMany: vi.fn(),
  mockCount: vi.fn(),
  mockCreate: vi.fn(),
  mockDeleteMany: vi.fn(),
  mockLogError: vi.fn(),
  mockLogInfo: vi.fn(),
}));

vi.mock("../../src/logger.js", () => ({
  createChildLogger: () => ({
    info: mockLogInfo,
    warn: vi.fn(),
    error: mockLogError,
    debug: vi.fn(),
  }),
}));

// The cap value this file reads. A mock without this key would make the
// comparison `count >= undefined` pass silently, so the cap rows below would
// no longer test the cap.
vi.mock("../../src/config/index.js", () => ({ config: { issuesMaxPerTeam: 10 } }));

vi.mock("../../src/repositories/prisma.js", () => ({
  prisma: {
    issue: {
      updateMany: mockUpdateMany,
      count: mockCount,
      create: mockCreate,
      deleteMany: mockDeleteMany,
    },
  },
}));

import { IssueService, ISSUE_STALE_AFTER_MS } from "../../src/services/issue/issue-service.js";
import { computeFingerprint } from "../../src/services/ingestion/fingerprint.js";

const TEAM = "team-1";
const FINGERPRINT = computeFingerprint("error", "api", "boom");

function p2002(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed on the fields: (`teamId`,`fingerprint`)",
    { code: "P2002", clientVersion: "6.19.0", meta: { target: ["teamId", "fingerprint"] } },
  );
}

describe("IssueService.trackError", () => {
  let service: IssueService;

  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no row matches either conditional update (new fingerprint),
    // the team owns no issues, and a create succeeds.
    mockUpdateMany.mockResolvedValue({ count: 0 });
    mockCount.mockResolvedValue(0);
    mockCreate.mockResolvedValue({});
    service = new IssueService();
  });

  // The update runs first, so the cap can only ever refuse a new
  // fingerprint. Each case is one update statement with its condition in the
  // where (no read-then-write), pinned exactly: the where shape is what makes
  // an assignment or a status change made in between respected.
  it("counts an occurrence of a known non-IGNORED issue in one conditional update, without counting the team's issues", async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });

    const outcome = await service.trackError(TEAM, "error", "api", "boom");

    expect(outcome).toBe("recorded");
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { teamId: TEAM, fingerprint: FINGERPRINT, status: { not: "IGNORED" } },
      data: { lastSeen: expect.any(Date), eventCount: { increment: 1 }, status: "ONGOING" },
    });
    expect(mockCount).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("counts an occurrence of a known IGNORED issue without touching its status", async () => {
    mockUpdateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const outcome = await service.trackError(TEAM, "error", "api", "boom");

    expect(outcome).toBe("recorded");
    expect(mockUpdateMany).toHaveBeenCalledTimes(2);
    // The first update (which would set ONGOING) carried the not-IGNORED
    // condition and matched nothing; this second statement carries the
    // IGNORED condition and its data holds no status.
    expect(mockUpdateMany).toHaveBeenLastCalledWith({
      where: { teamId: TEAM, fingerprint: FINGERPRINT, status: "IGNORED" },
      data: { lastSeen: expect.any(Date), eventCount: { increment: 1 } },
    });
    expect(mockCount).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  const newFingerprint: Array<{
    name: string;
    owned: number;
    expectRecorded: boolean;
  }> = [
    { name: "below the cap", owned: 9, expectRecorded: true },
    { name: "at the cap", owned: 10, expectRecorded: false },
    { name: "far above the cap", owned: 40, expectRecorded: false },
  ];

  it.each(newFingerprint)(
    "creates an issue for a new fingerprint $name",
    async ({ owned, expectRecorded }) => {
      mockCount.mockResolvedValueOnce(owned);

      const outcome = await service.trackError(TEAM, "error", "api", "boom");

      expect(outcome).toBe(expectRecorded ? "recorded" : "capped");
      expect(mockCount).toHaveBeenCalledTimes(1);
      expect(mockCount).toHaveBeenCalledWith({ where: { teamId: TEAM } });
      if (expectRecorded) {
        expect(mockCreate).toHaveBeenCalledWith({
          data: {
            teamId: TEAM,
            fingerprint: FINGERPRINT,
            title: "boom",
            level: "error",
            service: "api",
            status: "NEW",
            firstSeen: expect.any(Date),
            lastSeen: expect.any(Date),
            eventCount: 1,
          },
        });
      } else {
        expect(mockCreate).not.toHaveBeenCalled();
      }
    },
  );

  it("counts and updates a known fingerprint while the team is at the cap, never reading the count", async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    mockCount.mockResolvedValue(10);

    const outcome = await service.trackError(TEAM, "error", "api", "boom");

    expect(outcome).toBe("recorded");
    expect(mockCount).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("counts the event on the existing row when a concurrent create wins the unique constraint", async () => {
    // First round: no row. Create loses the race. Second round counts the
    // event on the row the winner created.
    mockUpdateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    mockCreate.mockRejectedValueOnce(p2002());

    const outcome = await service.trackError(TEAM, "error", "api", "boom");

    expect(outcome).toBe("recorded");
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledTimes(3);
    expect(mockUpdateMany).toHaveBeenLastCalledWith({
      where: { teamId: TEAM, fingerprint: FINGERPRINT, status: { not: "IGNORED" } },
      data: { lastSeen: expect.any(Date), eventCount: { increment: 1 }, status: "ONGOING" },
    });
  });

  it("logs a database failure and reports failed (not capped) so it never joins the cap warning", async () => {
    const dbError = new Error("postgres connection lost");
    mockUpdateMany.mockRejectedValueOnce(dbError);

    const outcome = await service.trackError(TEAM, "error", "api", "boom");

    expect(outcome).toBe("failed");
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ err: dbError, teamId: TEAM, fingerprint: FINGERPRINT }),
      "Failed to track issue",
    );
    expect(mockCreate).not.toHaveBeenCalled();
  });

  const titles: Array<{ name: string; message: string; title: string }> = [
    {
      name: "a message of 201 characters is cut to 200",
      message: "x".repeat(201),
      title: "x".repeat(200),
    },
    {
      name: "a message of exactly 200 characters is kept whole",
      message: "y".repeat(200),
      title: "y".repeat(200),
    },
    {
      name: "an emoji straddling the 200th code unit is dropped whole, not cut in half",
      message: "z".repeat(199) + "\u{1F600}" + "tail",
      title: "z".repeat(199),
    },
    {
      name: "a pair ending exactly at the cut is kept whole",
      message: "\u{1F600}" + "w".repeat(199) + "end",
      title: "\u{1F600}" + "w".repeat(198),
    },
  ];

  it.each(titles)("cuts the issue title $name", async ({ message, title }) => {
    await service.trackError(TEAM, "error", "api", message);

    expect(mockCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ title }),
    });
  });
});

describe("IssueService.deleteStale", () => {
  const NOW = new Date("2026-06-15T12:00:00.000Z");
  let service: IssueService;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    mockDeleteMany.mockResolvedValue({ count: 0 });
    service = new IssueService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("deletes issues older than 30 days that are neither assigned nor IGNORED in one statement with the exceptions in the where, and logs the count", async () => {
    mockDeleteMany.mockResolvedValueOnce({ count: 4 });

    const deleted = await service.deleteStale();

    expect(deleted).toBe(4);
    expect(mockDeleteMany).toHaveBeenCalledTimes(1);
    expect(mockDeleteMany).toHaveBeenCalledWith({
      where: {
        lastSeen: { lt: new Date(NOW.getTime() - ISSUE_STALE_AFTER_MS) },
        assigneeId: null,
        status: { not: "IGNORED" },
      },
    });
    expect(mockLogInfo).toHaveBeenCalledWith({ deleted: 4 }, expect.any(String));
  });

  it("logs nothing for a run that deleted no row", async () => {
    const deleted = await service.deleteStale();

    expect(deleted).toBe(0);
    expect(mockLogInfo).not.toHaveBeenCalled();
    expect(mockLogError).not.toHaveBeenCalled();
  });

  it("logs a failing run and reports zero deletions, so the process and later runs are unaffected", async () => {
    const dbError = new Error("postgres connection lost");
    mockDeleteMany.mockRejectedValueOnce(dbError);

    await expect(service.deleteStale()).resolves.toBe(0);

    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ err: dbError }),
      "Failed to delete expired issues",
    );
  });
});
