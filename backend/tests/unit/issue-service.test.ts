import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockFindMany, mockUpdateMany, mockCount, mockCreateMany, mockDeleteMany, mockLogError, mockLogInfo } =
  vi.hoisted(() => ({
    mockFindMany: vi.fn(),
    mockUpdateMany: vi.fn(),
    mockCount: vi.fn(),
    mockCreateMany: vi.fn(),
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

// The limit value this file reads. A mock without this key would make the
// comparison `count >= undefined` pass silently, so the refusal rows below
// would no longer test the limit.
vi.mock("../../src/config/index.js", () => ({ config: { issuesMaxPerTeam: 10 } }));

vi.mock("../../src/repositories/prisma.js", () => ({
  prisma: {
    issue: {
      findMany: mockFindMany,
      updateMany: mockUpdateMany,
      count: mockCount,
      createMany: mockCreateMany,
      deleteMany: mockDeleteMany,
    },
  },
}));

import { IssueService } from "../../src/services/issue/issue-service.js";
import { computeFingerprint } from "../../src/services/ingestion/fingerprint.js";

const TEAM = "team-1";
// Every message below is one distinct fingerprint unless it repeats verbatim;
// these two are the shared stand-ins for "known" and "new".
const KNOWN_FP = computeFingerprint("error", "api", "known boom");
const NEW_FP = computeFingerprint("error", "api", "new boom");

// The default stand-in: no fingerprint is known, both conditional updates
// match nothing (so a fingerprint is treated as new), the team is well under
// the limit, and a create succeeds. Each row overrides what it tests.
function knownRow(fingerprint: string) {
  mockFindMany.mockResolvedValueOnce([{ fingerprint }]);
}

describe("IssueService.trackErrors", () => {
  let service: IssueService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue([]);
    mockUpdateMany.mockResolvedValue({ count: 0 });
    mockCount.mockResolvedValue(0);
    mockCreateMany.mockResolvedValue({ count: 1 });
    service = new IssueService();
  });

  // The grouping is what makes a batch of repeats cost one row: three copies
  // of one message give one create with eventCount 3, one read, one count. A
  // group that is not summed would create three rows instead.
  it("groups repeated messages into one row whose eventCount is the occurrence count", async () => {
    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "boom" },
      { level: "error", service: "api", message: "boom" },
      { level: "error", service: "api", message: "boom" },
    ]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    expect(mockFindMany).toHaveBeenCalledWith({
      where: { teamId: TEAM, fingerprint: { in: [computeFingerprint("error", "api", "boom")] } },
      select: { fingerprint: true },
    });
    expect(mockCount).toHaveBeenCalledTimes(1);
    expect(mockCreateMany).toHaveBeenCalledTimes(1);
    expect(mockCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          teamId: TEAM,
          fingerprint: computeFingerprint("error", "api", "boom"),
          title: "boom",
          level: "error",
          service: "api",
          status: "NEW",
          eventCount: 3,
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("counts a known fingerprint with one update incrementing by the occurrence count, with no count or create", async () => {
    knownRow(KNOWN_FP);
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });

    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "known boom" },
      { level: "error", service: "api", message: "known boom" },
    ]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { teamId: TEAM, fingerprint: KNOWN_FP, status: { not: "IGNORED" } },
      data: { lastSeen: expect.any(Date), eventCount: { increment: 2 }, status: "ONGOING" },
    });
    expect(mockCount).not.toHaveBeenCalled();
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  // An IGNORED issue that occurs again keeps its status: the first update
  // (which would set ONGOING) matched nothing, and the fallback update carries
  // no status in its where and none in its data. It is still counted and never
  // refused, even when the team is at the limit.
  it("counts a known IGNORED issue with a status-free fallback update and never refuses it at the limit", async () => {
    knownRow(KNOWN_FP);
    mockCount.mockResolvedValue(10);
    mockUpdateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "known boom" },
      { level: "error", service: "api", message: "known boom" },
      { level: "error", service: "api", message: "new boom" },
    ]);

    // Only the new fingerprint is refused; the known one is counted.
    expect(result).toEqual({ notRecorded: 1 });
    expect(mockUpdateMany).toHaveBeenCalledTimes(2);
    expect(mockUpdateMany).toHaveBeenNthCalledWith(1, {
      where: { teamId: TEAM, fingerprint: KNOWN_FP, status: { not: "IGNORED" } },
      data: { lastSeen: expect.any(Date), eventCount: { increment: 2 }, status: "ONGOING" },
    });
    expect(mockUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { teamId: TEAM, fingerprint: KNOWN_FP },
      data: { lastSeen: expect.any(Date), eventCount: { increment: 2 } },
    });
    // The new fingerprint hit the limit: bounded count, no create.
    expect(mockCount).toHaveBeenCalledTimes(1);
    expect(mockCount).toHaveBeenCalledWith({
      where: { teamId: TEAM },
      orderBy: { fingerprint: "asc" },
      take: 10,
    });
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  const newFingerprint: Array<{ name: string; owned: number; expectCreated: boolean }> = [
    { name: "below the limit", owned: 9, expectCreated: true },
    { name: "exactly at the limit", owned: 10, expectCreated: false },
    { name: "far above the limit", owned: 40, expectCreated: false },
  ];

  it.each(newFingerprint)("creates a row for a new fingerprint $name", async ({ owned, expectCreated }) => {
    mockCount.mockResolvedValueOnce(owned);

    const result = await service.trackErrors(TEAM, [{ level: "error", service: "api", message: "new boom" }]);

    expect(mockCount).toHaveBeenCalledTimes(1);
    // A bounded count: a team far above the limit is not scanned row by row.
    expect(mockCount).toHaveBeenCalledWith({
      where: { teamId: TEAM },
      orderBy: { fingerprint: "asc" },
      take: 10,
    });
    if (expectCreated) {
      expect(result).toEqual({ notRecorded: 0 });
      expect(mockCreateMany).toHaveBeenCalledTimes(1);
      expect(mockCreateMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ fingerprint: NEW_FP, status: "NEW", eventCount: 1 })],
        skipDuplicates: true,
      });
    } else {
      expect(result).toEqual({ notRecorded: 1 });
      expect(mockCreateMany).not.toHaveBeenCalled();
    }
  });

  // The batch limit is per batch: once one bounded count says the team is full,
  // the rest of the batch's new fingerprints are refused without any further
  // statement. A count inside the refused branch (one per error) would show up
  // here as many counts.
  it("runs one read and one bounded count for a batch of many refused new fingerprints and nothing else", async () => {
    mockCount.mockResolvedValue(10);
    // Five distinct messages that stay distinct after normalisation (letters,
    // not the digits a fingerprint would fold into <N>), so they are five new
    // fingerprints that must share a single bounded count once the team is full.
    const letters = ["a", "b", "c", "d", "e"];
    const errors = letters.map((letter) => ({
      level: "error",
      service: "api",
      message: `boom ${letter}`,
    }));

    const result = await service.trackErrors(TEAM, errors);

    expect(result).toEqual({ notRecorded: 5 });
    expect(mockFindMany).toHaveBeenCalledWith({
      where: {
        teamId: TEAM,
        fingerprint: { in: expect.arrayContaining([computeFingerprint("error", "api", "boom a")]) },
      },
      select: { fingerprint: true },
    });
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    expect(mockCount).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it("counts before every create, so a team one below the limit gets one of two new fingerprints", async () => {
    mockCount.mockResolvedValueOnce(9).mockResolvedValueOnce(10);

    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "boom a" },
      { level: "error", service: "api", message: "boom b" },
      { level: "error", service: "api", message: "boom b" },
    ]);

    expect(result).toEqual({ notRecorded: 2 });
    expect(mockCreateMany).toHaveBeenCalledTimes(1);
  });

  // A failed update says nothing about whether the row exists, and a failed
  // count nothing about room for a new one: neither may lead to a create.
  it.each<[string, () => void, string]>([
    [
      "the update of a known fingerprint",
      () => {
        knownRow(computeFingerprint("error", "api", "bad one"));
        mockUpdateMany.mockRejectedValueOnce(new Error("postgres connection lost"));
      },
      "Failed to count issue occurrence",
    ],
    [
      "the count of the team's issues",
      () => mockCount.mockRejectedValueOnce(new Error("postgres connection lost")),
      "Failed to count team issues",
    ],
  ])("skips one fingerprint when %s fails and records the next", async (_name, arrange, text) => {
    arrange();

    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "bad one" },
      { level: "error", service: "api", message: "good one" },
    ]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockCreateMany).toHaveBeenCalledTimes(1);
    expect(mockCreateMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ title: "good one" })],
      skipDuplicates: true,
    });
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), teamId: TEAM }),
      text,
    );
  });

  // A batch with both a known and a new fingerprint: the known one costs one
  // conditional update (no count, no create), the new one one bounded count and
  // one create. The known one is never refused and the new one never updates a
  // row it did not own.
  it("counts a known fingerprint and creates a new one in the same batch, each with its own work", async () => {
    knownRow(KNOWN_FP);
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    mockCount.mockResolvedValueOnce(0);

    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "known boom" },
      { level: "error", service: "api", message: "known boom" },
      { level: "error", service: "api", message: "new boom" },
    ]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { teamId: TEAM, fingerprint: KNOWN_FP, status: { not: "IGNORED" } },
      data: { lastSeen: expect.any(Date), eventCount: { increment: 2 }, status: "ONGOING" },
    });
    expect(mockCount).toHaveBeenCalledTimes(1);
    expect(mockCreateMany).toHaveBeenCalledTimes(1);
    expect(mockCreateMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ fingerprint: NEW_FP, eventCount: 1 })],
      skipDuplicates: true,
    });
  });

  // A known fingerprint whose row was deleted between the read and the update:
  // both updates match nothing, so it is treated as new (counted, then created).
  it("treats a known fingerprint whose row was deleted in between as new", async () => {
    knownRow(NEW_FP);
    mockUpdateMany.mockResolvedValue({ count: 0 });
    mockCount.mockResolvedValueOnce(3);

    const result = await service.trackErrors(TEAM, [{ level: "error", service: "api", message: "new boom" }]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockUpdateMany).toHaveBeenCalledTimes(2);
    expect(mockCount).toHaveBeenCalledTimes(1);
    expect(mockCreateMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ fingerprint: NEW_FP })],
      skipDuplicates: true,
    });
  });

  it("counts the occurrences on the existing row when a concurrent create wins the unique constraint", async () => {
    mockCreateMany.mockResolvedValueOnce({ count: 0 });
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });

    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "new boom" },
      { level: "error", service: "api", message: "new boom" },
    ]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockCreateMany).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { teamId: TEAM, fingerprint: NEW_FP, status: { not: "IGNORED" } },
      data: { lastSeen: expect.any(Date), eventCount: { increment: 2 }, status: "ONGOING" },
    });
  });

  // The loser of the unique constraint counts on a row that has since also gone
  // (both updates match nothing): the event is lost, so it must be logged, and
  // it must not be silently reported as recorded.
  it("logs the failure when the unique-constraint loser finds no row to count on", async () => {
    mockCreateMany.mockResolvedValueOnce({ count: 0 });
    mockUpdateMany.mockResolvedValue({ count: 0 });

    const result = await service.trackErrors(TEAM, [{ level: "error", service: "api", message: "new boom" }]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: TEAM, fingerprint: NEW_FP }),
      "Failed to count occurrence on existing issue",
    );
  });

  it("logs a failing write of one fingerprint and records the others in the same batch", async () => {
    mockCreateMany
      .mockRejectedValueOnce(new Error("postgres connection lost"))
      .mockResolvedValueOnce({ count: 1 });

    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "bad one" },
      { level: "error", service: "api", message: "good one" },
    ]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockCreateMany).toHaveBeenCalledTimes(2);
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), teamId: TEAM }),
      "Failed to create issue",
    );
  });

  it("logs one line and records nothing when the known-fingerprint read fails", async () => {
    const dbError = new Error("postgres connection lost");
    mockFindMany.mockRejectedValueOnce(dbError);

    const result = await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: "boom a" },
      { level: "error", service: "api", message: "boom b" },
    ]);

    expect(result).toEqual({ notRecorded: 0 });
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ err: dbError, teamId: TEAM, fingerprints: 2 }),
      "Failed to look up known issue fingerprints",
    );
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockCount).not.toHaveBeenCalled();
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it("gives other work a turn while it fingerprints a batch of long messages", async () => {
    const order: string[] = [];
    mockFindMany.mockImplementationOnce(async () => {
      order.push("read of known fingerprints");
      return [];
    });
    setImmediate(() => order.push("other work"));

    const long = "x".repeat(200_000);
    await service.trackErrors(TEAM, [
      { level: "error", service: "api", message: long },
      { level: "error", service: "api", message: long },
    ]);

    expect(order).toEqual(["other work", "read of known fingerprints"]);
  });

  const titles: Array<{ name: string; message: string; title: string }> = [
    { name: "201 characters cut to 200", message: "x".repeat(201), title: "x".repeat(200) },
    {
      name: "an astral pair whose high surrogate is above 0xd900 straddling the 200th code unit is dropped whole",
      message: "z".repeat(199) + "\u{10FFFF}" + "tail",
      title: "z".repeat(199),
    },
    {
      name: "a pair ending exactly at the cut is kept whole",
      message: "\u{1F600}" + "w".repeat(199) + "end",
      title: "\u{1F600}" + "w".repeat(198),
    },
  ];

  it.each(titles)(
    "cuts the issue title $name without splitting a surrogate pair",
    async ({ message, title }) => {
      await service.trackErrors(TEAM, [{ level: "error", service: "api", message }]);

      expect(mockCreateMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ title })],
        skipDuplicates: true,
      });
    },
  );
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

  // The cutoff is the literal 30 days before the fixed time, not recomputed
  // from the exported constant: a constant that drifted to 30 hours would keep
  // this assertion honest. The two exceptions are conditions of the where, so
  // an assignment or status change made between the timer firing and here is
  // respected by the delete itself.
  it("deletes issues older than 30 days that are neither assigned nor IGNORED in one statement with the exceptions in the where, and logs the count", async () => {
    mockDeleteMany.mockResolvedValueOnce({ count: 4 });

    const deleted = await service.deleteStale();

    expect(deleted).toBe(4);
    expect(mockDeleteMany).toHaveBeenCalledTimes(1);
    expect(mockDeleteMany).toHaveBeenCalledWith({
      where: {
        lastSeen: { lt: new Date("2026-05-16T12:00:00.000Z") },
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
