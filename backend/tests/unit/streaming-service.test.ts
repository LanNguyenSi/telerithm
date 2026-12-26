import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Response } from "express";

const { inc, dec } = vi.hoisted(() => ({ inc: vi.fn(), dec: vi.fn() }));

vi.mock("../../src/metrics/index.js", () => ({ activeConnections: { inc, dec } }));

import { StreamingService } from "../../src/services/streaming/streaming-service.js";

// An EventEmitter, so a test can emit the `close` and `error` a real response emits.
function fakeRes() {
  return Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
    // Takes every write at once, as a connection with a reader that keeps up.
    write: vi.fn((_chunk: unknown, done: () => void) => queueMicrotask(done)),
    end: vi.fn(),
    destroy: vi.fn(),
  });
}

const asRes = (res: ReturnType<typeof fakeRes>) => res as unknown as Response;
const written = (res: ReturnType<typeof fakeRes>, line: string) =>
  res.write.mock.calls.filter(([chunk]) => String(chunk) === line).length;
const pings = (res: ReturnType<typeof fakeRes>) => written(res, "event: ping\n");

describe("StreamingService heartbeat re-validation", () => {
  let events: EventEmitter;
  let service: StreamingService;

  beforeEach(() => {
    vi.useFakeTimers();
    inc.mockClear();
    dec.mockClear();
    events = new EventEmitter();
    service = new StreamingService(events);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps streaming and pings while the check keeps passing", async () => {
    const res = fakeRes();
    const revalidate = vi.fn().mockResolvedValue(true);
    service.subscribe("t1", asRes(res), undefined, revalidate);

    await vi.advanceTimersByTimeAsync(15000);
    await vi.advanceTimersByTimeAsync(15000);

    expect(revalidate).toHaveBeenCalledTimes(2);
    expect(pings(res)).toBe(2);
    expect(res.end).not.toHaveBeenCalled();
    events.emit("log:new", { teamId: "t1", message: "m", service: "s", host: "h" });
    expect(written(res, "event: log:new\n")).toBe(1);
  });

  it("ends the stream at the next heartbeat once the check fails, and stops delivering logs", async () => {
    const res = fakeRes();
    const revalidate = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    service.subscribe("t1", asRes(res), undefined, revalidate);

    await vi.advanceTimersByTimeAsync(15000);
    expect(res.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);

    expect(res.end).toHaveBeenCalledTimes(1);
    expect(dec).toHaveBeenCalledTimes(1);
    expect(pings(res)).toBe(1);
    events.emit("log:new", { teamId: "t1", message: "m", service: "s", host: "h" });
    expect(written(res, "event: log:new\n")).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(revalidate).toHaveBeenCalledTimes(2);
  });

  it("does not end before the first heartbeat", async () => {
    const res = fakeRes();
    service.subscribe("t1", asRes(res), undefined, vi.fn().mockResolvedValue(false));

    await vi.advanceTimersByTimeAsync(14999);

    expect(res.end).not.toHaveBeenCalled();
  });

  it("keeps the stream when the check itself fails (not a verdict) and tries again at the next beat", async () => {
    const res = fakeRes();
    const revalidate = vi.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValue(false);
    service.subscribe("t1", asRes(res), undefined, revalidate);

    await vi.advanceTimersByTimeAsync(15000);
    expect(res.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);

    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it("closes once even when the client disconnect and a failed check both close it", async () => {
    const res = fakeRes();
    const close = service.subscribe("t1", asRes(res), undefined, vi.fn().mockResolvedValue(false));

    await vi.advanceTimersByTimeAsync(15000);
    close();

    expect(res.end).toHaveBeenCalledTimes(1);
    expect(dec).toHaveBeenCalledTimes(1);
  });

  it("writes no ping and ends once when the stream is closed while the check is pending and then passes", async () => {
    const res = fakeRes();
    let resolveCheck!: (allowed: boolean) => void;
    const revalidate = vi.fn(() => new Promise<boolean>((resolve) => (resolveCheck = resolve)));
    const close = service.subscribe("t1", asRes(res), undefined, revalidate);

    await vi.advanceTimersByTimeAsync(15000);
    expect(revalidate).toHaveBeenCalledTimes(1);
    close();
    resolveCheck(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(pings(res)).toBe(0);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(dec).toHaveBeenCalledTimes(1);
  });

  it("writes no ping and ends once when the stream is closed while the check is pending and then fails", async () => {
    const res = fakeRes();
    let rejectCheck!: (error: Error) => void;
    const revalidate = vi.fn(() => new Promise<boolean>((_resolve, reject) => (rejectCheck = reject)));
    const close = service.subscribe("t1", asRes(res), undefined, revalidate);

    await vi.advanceTimersByTimeAsync(15000);
    expect(revalidate).toHaveBeenCalledTimes(1);
    close();
    rejectCheck(new Error("db down"));
    await vi.advanceTimersByTimeAsync(0);

    expect(pings(res)).toBe(0);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(dec).toHaveBeenCalledTimes(1);
  });

  it("without a check it only pings", async () => {
    const res = fakeRes();
    service.subscribe("t1", asRes(res));

    await vi.advanceTimersByTimeAsync(30000);

    expect(pings(res)).toBe(2);
    expect(res.end).not.toHaveBeenCalled();
  });
});

describe("StreamingService per-user stream cap", () => {
  let events: EventEmitter;
  let service: StreamingService;

  beforeEach(() => {
    vi.useFakeTimers();
    inc.mockClear();
    dec.mockClear();
    events = new EventEmitter();
    service = new StreamingService(events);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const open = (userId: string, max: number, res = fakeRes()) =>
    service.subscribe("t1", asRes(res), undefined, undefined, { userId, max });

  it("takes a slot per open stream and counts per user", () => {
    open("u1", 5);
    open("u1", 5);
    open("u2", 5);

    expect(service.activeStreamsFor("u1")).toBe(2);
    expect(service.activeStreamsFor("u2")).toBe(1);
    expect(service.activeStreamsFor("nobody")).toBe(0);
  });

  it("answers null at the cap and writes nothing to the response", () => {
    open("u1", 2);
    open("u1", 2);
    const res = fakeRes();

    const refused = open("u1", 2, res);

    expect(refused).toBeNull();
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
    expect(inc).toHaveBeenCalledTimes(2);
    expect(events.listenerCount("log:new")).toBe(2);
    expect(service.activeStreamsFor("u1")).toBe(2);
  });

  it("does not let one user's streams count against another user", () => {
    open("u1", 1);

    expect(open("u1", 1)).toBeNull();
    expect(open("u2", 1)).not.toBeNull();
  });

  it("leaves a stream without a limit uncounted", () => {
    for (let i = 0; i < 8; i++) service.subscribe("t1", asRes(fakeRes()));

    expect(service.activeStreamsFor("u1")).toBe(0);
  });

  it("gives the slot back when the stream is closed, so a new one opens", () => {
    const first = open("u1", 1)!;
    expect(open("u1", 1)).toBeNull();

    first();

    expect(service.activeStreamsFor("u1")).toBe(0);
    expect(open("u1", 1)).not.toBeNull();
  });

  it("releases once: closing twice does not free a second slot", () => {
    const first = open("u1", 3)!;
    open("u1", 3);
    open("u1", 3);

    first();
    first();

    expect(service.activeStreamsFor("u1")).toBe(2);
    expect(open("u1", 3)).not.toBeNull();
    expect(open("u1", 3)).toBeNull();
  });

  it("deletes the user's entry when the last stream closes, so ids do not pile up", () => {
    const close = open("u1", 5)!;
    expect(service["streamsByUser"].size).toBe(1);

    close();

    expect(service["streamsByUser"].size).toBe(0);
  });

  it("releases the slot when the response closes (client left)", () => {
    const res = fakeRes();
    open("u1", 1, res);

    res.emit("close");

    expect(service.activeStreamsFor("u1")).toBe(0);
    expect(dec).toHaveBeenCalledTimes(1);
    expect(events.listenerCount("log:new")).toBe(0);
  });

  it("releases the slot when the response fails", () => {
    const res = fakeRes();
    open("u1", 1, res);

    res.emit("error", new Error("socket hang up"));

    expect(service.activeStreamsFor("u1")).toBe(0);
    expect(dec).toHaveBeenCalledTimes(1);
  });

  it("releases the slot when the check ends the stream", async () => {
    const res = fakeRes();
    service.subscribe("t1", asRes(res), undefined, vi.fn().mockResolvedValue(false), {
      userId: "u1",
      max: 1,
    });

    await vi.advanceTimersByTimeAsync(15000);

    expect(res.end).toHaveBeenCalledTimes(1);
    expect(service.activeStreamsFor("u1")).toBe(0);
  });

  it("releases the slot and rethrows when writing the headers throws", () => {
    const res = fakeRes();
    res.flushHeaders.mockImplementation(() => {
      throw new Error("write after end");
    });

    expect(() => open("u1", 1, res)).toThrow("write after end");

    expect(service.activeStreamsFor("u1")).toBe(0);
    expect(inc).not.toHaveBeenCalled();
    expect(events.listenerCount("log:new")).toBe(0);
  });

  describe("a response that is already gone when the stream is subscribed", () => {
    it.each([["destroyed"], ["closed"], ["writableEnded"]])(
      "subscribes nothing and takes no slot when res.%s is true",
      (flag) => {
        const res = Object.assign(fakeRes(), { [flag]: true });

        const close = open("u1", 1, res);

        expect(close).toBeTypeOf("function");
        expect(res.setHeader).not.toHaveBeenCalled();
        expect(inc).not.toHaveBeenCalled();
        expect(events.listenerCount("log:new")).toBe(0);
        expect(res.listenerCount("close")).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(service.activeStreamsFor("u1")).toBe(0);
        expect(() => close!()).not.toThrow();
        expect(dec).not.toHaveBeenCalled();
      },
    );

    it("does not count a gone response against a user at the cap", () => {
      open("u1", 1);

      expect(open("u1", 1, Object.assign(fakeRes(), { destroyed: true }))).not.toBeNull();
      expect(service.activeStreamsFor("u1")).toBe(1);
    });
  });
});

describe("StreamingService unsent data per connection", () => {
  const LIMIT = 4 * 1024 * 1024;
  const MESSAGE = "x".repeat(64 * 1024);
  // 100 events of 64 KiB are about 6.4 MiB, above the limit.
  const EVENTS = 100;
  let events: EventEmitter;
  let service: StreamingService;

  beforeEach(() => {
    vi.useFakeTimers();
    inc.mockClear();
    dec.mockClear();
    events = new EventEmitter();
    service = new StreamingService(events);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // A response that holds what is written until the reader takes it: `take`
  // runs the callbacks of the oldest writes, as a socket does once sent.
  function slowRes() {
    const held: Array<(error?: Error) => void> = [];
    const res = fakeRes();
    res.write.mockImplementation((_chunk: unknown, done: (error?: Error) => void) => void held.push(done));
    // Bounded, so a service that never stops writing fails instead of hanging.
    const take = (writes = 10_000, error?: Error) => {
      for (let i = 0; i < writes && held.length > 0; i++) held.shift()!(error);
    };
    return Object.assign(res, { take });
  }

  const emit = (count: number, message = MESSAGE) => {
    for (let i = 0; i < count; i++)
      events.emit("log:new", { teamId: "t1", message, service: "s", host: "h" });
  };
  const chunks = (res: ReturnType<typeof fakeRes>) => res.write.mock.calls.map(([chunk]) => String(chunk));

  function openStalled() {
    const res = slowRes();
    service.subscribe("t1", asRes(res), undefined, undefined, { userId: "u1", max: 1 });
    emit(EVENTS);
    return res;
  }

  it.each([
    { characters: "one-byte", message: MESSAGE },
    // Three bytes and one string length unit each. Under 64 KiB an event, so it
    // is written as a string, while the one-byte event above is sliced.
    { characters: "multibyte", message: "€".repeat(20 * 1024) },
  ])(
    "holds up to the limit in bytes, reports the drops once and delivers again ($characters)",
    ({ message }) => {
      const res = slowRes();
      service.subscribe("t1", asRes(res));

      // Twice: the second time shows that what was taken no longer counts.
      for (let time = 0; time < 2; time++) {
        res.write.mockClear();
        emit(EVENTS, message);
        res.take();

        const sent = chunks(res);
        const delivered = written(res, "event: log:new\n");
        const notice = ["event: dropped\n", `data: {"count":${EVENTS - delivered}}\n\n`];
        const bytes = sent.slice(0, -2).reduce((sum, chunk) => sum + Buffer.byteLength(chunk), 0);
        expect(delivered).toBeLessThan(EVENTS);
        expect(written(res, "event: dropped\n")).toBe(1);
        expect(sent.slice(-2)).toEqual(notice);
        // At least the limit, and at most one event above it.
        expect(bytes).toBeGreaterThan(LIMIT);
        expect(bytes).toBeLessThanOrEqual(LIMIT + Buffer.byteLength(message) + 1024);
      }

      emit(1, "after");
      res.take();

      expect(chunks(res).at(-1)).toContain('"message":"after"');
    },
  );

  it("delivers an event above the size of one write unchanged, multibyte characters included", () => {
    const res = slowRes();
    service.subscribe("t1", asRes(res));
    // Counts up, so a lost, repeated or swapped part shows.
    const message = Array.from({ length: 30_000 }, (_, i) => `${i}\u20ac`).join("");

    emit(1, message);
    res.take();

    const sent = Buffer.concat(res.write.mock.calls.map(([chunk]) => Buffer.from(chunk as string)));
    const frame = `event: log:new\ndata: ${JSON.stringify({ teamId: "t1", message, service: "s", host: "h" })}\n\n`;
    expect(sent.equals(Buffer.from(frame))).toBe(true);
  });

  it("destroys, not ends, when the re-check fails while data is unsent", async () => {
    const res = slowRes();
    service.subscribe("t1", asRes(res), undefined, vi.fn().mockResolvedValue(false), {
      userId: "u1",
      max: 1,
    });
    emit(1);

    await vi.advanceTimersByTimeAsync(15000);

    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
    expect(service.activeStreamsFor("u1")).toBe(0);
  });

  it("loses nothing of a batch of 1000 entries below the limit, even before the reader takes any of it", () => {
    const res = slowRes();
    service.subscribe("t1", asRes(res));

    emit(1000, "x".repeat(3000));
    res.take();

    expect(written(res, "event: log:new\n")).toBe(1000);
    expect(written(res, "event: dropped\n")).toBe(0);
  });

  it("destroys, not ends, a connection above the limit that takes nothing between two heartbeats", async () => {
    const res = openStalled();

    // The first beat may follow the burst at once: not a full interval yet.
    await vi.advanceTimersByTimeAsync(15000);
    expect(res.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);

    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
    expect(dec).toHaveBeenCalledTimes(1);
    expect(events.listenerCount("log:new")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(service.activeStreamsFor("u1")).toBe(0);
  });

  it("keeps a connection that takes something between heartbeats, though it stays above the limit", async () => {
    const res = openStalled();

    for (let beat = 0; beat < 4; beat++) {
      await vi.advanceTimersByTimeAsync(15000);
      res.take(1);
    }

    expect(res.destroy).not.toHaveBeenCalled();
    expect(written(res, "event: dropped\n")).toBe(0);
  });

  it("does not take a failed write for progress and writes nothing more after it", async () => {
    const res = openStalled();
    const before = res.write.mock.calls.length;

    await vi.advanceTimersByTimeAsync(15000);
    res.take(Infinity, new Error("write EPIPE"));
    await vi.advanceTimersByTimeAsync(15000);

    expect(res.write).toHaveBeenCalledTimes(before);
    expect(res.destroy).toHaveBeenCalledTimes(1);
  });

  it("keeps a connection below the limit that takes nothing", async () => {
    const res = slowRes();
    service.subscribe("t1", asRes(res));
    emit(10);

    await vi.advanceTimersByTimeAsync(60000);

    expect(res.destroy).not.toHaveBeenCalled();
  });

  it("adds no ping to a connection above the limit", async () => {
    const res = openStalled();

    await vi.advanceTimersByTimeAsync(15000);
    res.take();

    expect(pings(res)).toBe(0);
  });

  it("writes nothing once closed, though earlier writes complete afterwards", () => {
    const res = slowRes();
    const close = service.subscribe("t1", asRes(res));
    emit(EVENTS);
    const before = res.write.mock.calls.length;

    close();
    res.take();

    expect(res.write).toHaveBeenCalledTimes(before);
  });
});
