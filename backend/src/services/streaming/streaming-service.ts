import type { EventEmitter } from "node:events";
import type { Response } from "express";
import type { LogEntry } from "../../types/domain.js";
import { activeConnections } from "../../metrics/index.js";

type StreamFilters = {
  sourceId?: string;
  service?: string;
  host?: string;
  level?: string;
  query?: string;
};

// Called on every heartbeat. Resolving false ends the stream; a rejection is
// not a verdict and leaves it open until the next heartbeat.
type Revalidate = () => Promise<boolean>;

// The cap has no default here: the caller passes the configured value
// (`config.maxStreamsPerUser`), which holds the only default.
type StreamLimit = { userId: string; max: number };

// Bytes a connection may hold unsent before further log events are dropped, so
// one connection holds at most this much plus one event.
const MAX_UNSENT_BYTES = 4 * 1024 * 1024;

// How much of that is handed to the response at a time, and the largest single
// write; the rest waits here. A socket write reports nothing until all of it is
// sent, so a whole ingest batch or one large event handed over at once would
// make a slow reader look stalled.
const WRITE_AHEAD_BYTES = 64 * 1024;

export class StreamingService {
  // Open streams per user id, in this process only. An entry exists only while
  // its count is above zero.
  private readonly streamsByUser = new Map<string, number>();

  constructor(private readonly events: EventEmitter) {}

  activeStreamsFor(userId: string): number {
    return this.streamsByUser.get(userId) ?? 0;
  }

  private takeSlot(userId: string, max: number): (() => void) | null {
    const open = this.activeStreamsFor(userId);
    if (open >= max) {
      return null;
    }
    this.streamsByUser.set(userId, open + 1);
    // Called once, from the stream's idempotent close.
    return () => {
      const left = this.activeStreamsFor(userId) - 1;
      if (left > 0) {
        this.streamsByUser.set(userId, left);
      } else {
        this.streamsByUser.delete(userId);
      }
    };
  }

  // With `limit`, returns null when the user already has `limit.max` streams
  // open (nothing is written to `res` then). Returns a no-op close when `res` is
  // already gone: the client left while the caller was still checking its
  // credentials, so no `close` event will fire for a listener registered from
  // here on. The stream ends itself, and gives its slot back, when `res` closes
  // or fails; the returned function ends it earlier and is safe to call twice.
  subscribe(teamId: string, res: Response, filters?: StreamFilters, revalidate?: Revalidate): () => void;
  subscribe(
    teamId: string,
    res: Response,
    filters: StreamFilters | undefined,
    revalidate: Revalidate | undefined,
    limit: StreamLimit,
  ): (() => void) | null;
  subscribe(
    teamId: string,
    res: Response,
    filters?: StreamFilters,
    revalidate?: Revalidate,
    limit?: StreamLimit,
  ): (() => void) | null {
    if (res.destroyed || res.closed || res.writableEnded) {
      return () => {};
    }

    let releaseSlot = () => {};
    if (limit) {
      const release = this.takeSlot(limit.userId, limit.max);
      if (release === null) {
        return null;
      }
      releaseSlot = release;
    }

    try {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
    } catch (error) {
      releaseSlot();
      throw error;
    }

    activeConnections.inc();

    let closed = false;
    // Chunks accepted for this connection and not handed to `res` yet: added to
    // `incoming`, taken from the end of `outgoing`, its reversed predecessor.
    // `shift()` on one array would copy the whole backlog on every call.
    let incoming: Array<string | Buffer> = [];
    let outgoing: Array<string | Buffer> = [];
    // Bytes accepted and not taken yet: the queued chunks and the ones `res`
    // holds (`handedOver`), until the callback of their write.
    let unsent = 0;
    let handedOver = 0;
    let dropped = 0;
    // Above the limit at the last heartbeat and nothing taken since.
    let stalled = false;

    const nextChunk = (): string | Buffer | undefined => {
      if (outgoing.length === 0) {
        outgoing = incoming.reverse();
        incoming = [];
      }
      return outgoing.pop();
    };

    const flush = () => {
      while (handedOver < WRITE_AHEAD_BYTES) {
        const chunk = nextChunk();
        if (chunk === undefined) {
          return;
        }
        const bytes = Buffer.byteLength(chunk);
        handedOver += bytes;
        res.write(chunk, (error) => {
          if (error || closed) {
            return;
          }
          handedOver -= bytes;
          unsent -= bytes;
          stalled = false;
          flush();
          reportDropped();
        });
      }
    };

    // The only way onto the connection. False: over the limit, nothing added.
    const send = (event: string, data: string): boolean => {
      if (unsent > MAX_UNSENT_BYTES) {
        return false;
      }
      for (const line of [`event: ${event}\n`, `data: ${data}\n\n`]) {
        const bytes = Buffer.byteLength(line);
        unsent += bytes;
        // Only a line too large for one write becomes byte slices: a Buffer per
        // small line would keep several times its size in memory.
        if (bytes <= WRITE_AHEAD_BYTES) {
          incoming.push(line);
          continue;
        }
        const whole = Buffer.from(line);
        for (let at = 0; at < whole.length; at += WRITE_AHEAD_BYTES) {
          // A copy, so the sent part of a large event can be freed.
          incoming.push(Buffer.from(whole.subarray(at, at + WRITE_AHEAD_BYTES)));
        }
      }
      flush();
      return true;
    };

    // Tells the reader about the gap, ahead of anything sent after it.
    const reportDropped = () => {
      if (dropped > 0 && send("dropped", JSON.stringify({ count: dropped }))) {
        dropped = 0;
      }
    };

    const onLog = (log: LogEntry) => {
      if (log.teamId !== teamId) {
        return;
      }
      if (filters?.sourceId && log.sourceId !== filters.sourceId) {
        return;
      }
      if (filters?.service && log.service !== filters.service) {
        return;
      }
      if (filters?.host && log.host !== filters.host) {
        return;
      }
      if (filters?.level && log.level !== filters.level) {
        return;
      }
      if (filters?.query) {
        const lowered = filters.query.toLowerCase();
        const haystack = `${log.message} ${log.service} ${log.host}`.toLowerCase();
        if (!haystack.includes(lowered)) {
          return;
        }
      }

      if (!send("log:new", JSON.stringify(log))) {
        dropped += 1;
      }
    };

    this.events.on("log:new", onLog);

    // False when the stream was closed before.
    const release = (): boolean => {
      if (closed) {
        return false;
      }
      closed = true;
      // Write callbacks `res` still holds keep this scope alive.
      incoming = [];
      outgoing = [];
      releaseSlot();
      activeConnections.dec();
      clearInterval(heartbeat);
      this.events.off("log:new", onLog);
      return true;
    };

    const close = () => {
      if (release()) {
        res.end();
      }
    };

    // For unsent data that may never be read: `end()` would wait behind it and
    // keep it in memory.
    const disconnect = () => {
      if (release()) {
        res.destroy();
      }
    };

    const ping = () => send("ping", "{}");

    const heartbeat = setInterval(() => {
      // Ahead of the re-check, so a slow database does not delay it.
      if (unsent > MAX_UNSENT_BYTES) {
        if (stalled) {
          disconnect();
          return;
        }
        stalled = true;
      }
      if (!revalidate) {
        ping();
        return;
      }
      revalidate().then(
        (stillAllowed) => {
          if (closed) {
            return;
          }
          if (!stillAllowed) {
            // `end()` would leave unsent data with a client that may never
            // read it, after its slot is free.
            if (unsent > 0) {
              disconnect();
            } else {
              close();
            }
            return;
          }
          ping();
        },
        () => {
          // Lookup failed: not a verdict. Keep the stream, try again next beat.
          if (!closed) {
            ping();
          }
        },
      );
    }, 15000);

    // `close` fires on every end of the connection, `error` on a socket that
    // failed while the response was open.
    res.once("close", close);
    res.once("error", close);

    return close;
  }
}
