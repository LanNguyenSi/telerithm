// Unit tests for CacheService's two delete paths (backend/src/cache/cache-service.ts):
// delete() removes one exact key with DEL, and invalidate() walks the keyspace
// with a SCAN cursor (MATCH + COUNT), never with KEYS, which blocks the Redis
// server for the whole walk. The redis module mock also carries a keys spy so
// a test can pin that neither path ever calls it.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGet, mockSet, mockDel, mockScan, mockKeys } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockSet: vi.fn(),
  mockDel: vi.fn(),
  mockScan: vi.fn(),
  mockKeys: vi.fn(),
}));

vi.mock("../../src/repositories/redis.js", () => ({
  redis: {
    get: mockGet,
    set: mockSet,
    del: mockDel,
    scan: mockScan,
    keys: mockKeys,
  },
  connectRedis: vi.fn(),
  disconnectRedis: vi.fn(),
}));

vi.mock("../../src/logger.js", () => ({
  createChildLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { cache } from "../../src/cache/cache-service.js";

describe("CacheService.delete", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDel.mockResolvedValue(1);
  });

  it("deletes exactly the given key with DEL", async () => {
    await cache.delete("dashboard:overview:team-1");

    expect(mockDel).toHaveBeenCalledTimes(1);
    expect(mockDel).toHaveBeenCalledWith("dashboard:overview:team-1");
  });

  it("never walks the keyspace: no KEYS and no SCAN", async () => {
    await cache.delete("dashboard:overview:team-1");

    expect(mockKeys).not.toHaveBeenCalled();
    expect(mockScan).not.toHaveBeenCalled();
  });
});

describe("CacheService.invalidate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDel.mockResolvedValue(1);
  });

  it("walks the keyspace with a SCAN cursor and deletes the found keys", async () => {
    mockScan
      .mockResolvedValueOnce(["17", ["dashboard:overview:t1", "dashboard:overview:t2"]])
      .mockResolvedValueOnce(["0", []]);

    await cache.invalidate("dashboard:overview:*");

    // First step starts at cursor 0 and carries both MATCH and COUNT.
    const firstCall = mockScan.mock.calls[0]!;
    expect(firstCall[0]).toBe("0");
    expect(firstCall).toContain("MATCH");
    expect(firstCall).toContain("dashboard:overview:*");
    expect(firstCall).toContain("COUNT");
    // The next step resumes at the returned cursor, not at 0.
    expect(mockScan.mock.calls[1]![0]).toBe("17");
    // The run ends at cursor 0 and deletes everything the walk found.
    expect(mockScan).toHaveBeenCalledTimes(2);
    expect(mockDel).toHaveBeenCalledTimes(1);
    expect(mockDel).toHaveBeenCalledWith("dashboard:overview:t1", "dashboard:overview:t2");
  });

  it("never calls KEYS, whatever the walk finds", async () => {
    mockScan.mockResolvedValueOnce(["0", ["a", "b"]]);

    await cache.invalidate("a*");

    expect(mockKeys).not.toHaveBeenCalled();
    expect(mockDel).toHaveBeenCalledWith("a", "b");
  });

  it("deletes nothing when the walk finds no keys", async () => {
    mockScan.mockResolvedValueOnce(["0", []]);

    await cache.invalidate("missing:*");

    expect(mockDel).not.toHaveBeenCalled();
  });

  it("keeps walking until the cursor returns to 0", async () => {
    mockScan
      .mockResolvedValueOnce(["5", ["k1"]])
      .mockResolvedValueOnce(["9", ["k2"]])
      .mockResolvedValueOnce(["0", []]);

    await cache.invalidate("k*");

    expect(mockScan).toHaveBeenCalledTimes(3);
    expect(mockScan.mock.calls[1]![0]).toBe("5");
    expect(mockScan.mock.calls[2]![0]).toBe("9");
    expect(mockDel).toHaveBeenCalledTimes(2);
  });
});
