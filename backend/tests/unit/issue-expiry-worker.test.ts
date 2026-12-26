import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockDeleteStale, mockLogInfo } = vi.hoisted(() => ({
  mockDeleteStale: vi.fn(),
  mockLogInfo: vi.fn(),
}));

vi.mock("../../src/logger.js", () => ({
  createChildLogger: () => ({
    info: mockLogInfo,
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// deleteStale is what the worker schedules; it logs its own count and never
// rejects, so the worker only has to fire it on the right times and stop it.
vi.mock("../../src/services/issue/issue-service.js", () => ({
  IssueService: vi.fn().mockImplementation(function () {
    return { deleteStale: mockDeleteStale };
  }),
}));

import {
  IssueExpiryWorker,
  ISSUE_EXPIRY_FIRST_RUN_MS,
  ISSUE_EXPIRY_INTERVAL_MS,
} from "../../src/services/issue/issue-expiry-worker.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("IssueExpiryWorker", () => {
  let worker: IssueExpiryWorker;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockDeleteStale.mockResolvedValue(0);
    worker = new IssueExpiryWorker();
  });

  afterEach(() => {
    worker.stop();
    vi.useRealTimers();
  });

  it("deletes one minute after start and then every hour", () => {
    worker.start();

    // Nothing before the first minute, and the minute itself is not early.
    vi.advanceTimersByTime(ISSUE_EXPIRY_FIRST_RUN_MS - 1);
    expect(mockDeleteStale).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mockDeleteStale).toHaveBeenCalledTimes(1);

    // The hourly pass starts on its own schedule, not on the first run's.
    vi.advanceTimersByTime(HOUR - ISSUE_EXPIRY_FIRST_RUN_MS - 1);
    expect(mockDeleteStale).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(mockDeleteStale).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(HOUR);
    expect(mockDeleteStale).toHaveBeenCalledTimes(3);
  });

  it("runs no delete when stopped before the first run", () => {
    worker.start();
    worker.stop();

    vi.advanceTimersByTime(HOUR + HOUR);
    expect(mockDeleteStale).not.toHaveBeenCalled();
  });

  it("runs no delete when stopped between two hourly runs", () => {
    worker.start();
    vi.advanceTimersByTime(MINUTE);
    expect(mockDeleteStale).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HOUR);
    expect(mockDeleteStale).toHaveBeenCalledTimes(2);

    worker.stop();
    vi.advanceTimersByTime(HOUR * 5);
    expect(mockDeleteStale).toHaveBeenCalledTimes(2);
  });

  it("does not start twice", () => {
    worker.start();
    worker.start();

    vi.advanceTimersByTime(MINUTE);
    expect(mockDeleteStale).toHaveBeenCalledTimes(1);
  });
});
