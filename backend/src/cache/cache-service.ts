import { redis } from "../repositories/redis.js";
import { createChildLogger } from "../logger.js";

const log = createChildLogger("cache");

// Keys per SCAN step of invalidate(). A SCAN COUNT is a hint, not a limit:
// Redis returns about this many keys per call and may return more, so this
// bounds the work per round trip, not the response size.
const CACHE_SCAN_COUNT = 100;

export class CacheService {
  async get<T>(key: string): Promise<T | null> {
    const raw = await redis.get(key);
    if (!raw) return null;

    try {
      log.debug({ key }, "Cache hit");
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
    log.debug({ key, ttlSeconds }, "Cache set");
  }

  // Delete one exact key. Callers that hold the key they wrote must use this,
  // not invalidate(): a literal key passed as a glob pattern works but still
  // walks the keyspace.
  async delete(key: string): Promise<void> {
    await redis.del(key);
    log.debug({ key }, "Cache entry deleted");
  }

  // Delete every key matching a glob pattern, for the genuine pattern cases
  // (invalidate a whole family when the exact members are not tracked). The
  // keyspace is walked with SCAN, a cursor over the keyspace, never with
  // KEYS: KEYS blocks the Redis server for the whole walk, which on a large
  // keyspace stalls every other request through this process.
  async invalidate(pattern: string): Promise<void> {
    let cursor = "0";
    let count = 0;
    do {
      const [nextCursor, found] = await redis.scan(cursor, "MATCH", pattern, "COUNT", CACHE_SCAN_COUNT);
      cursor = nextCursor;
      if (found.length > 0) {
        await redis.del(...found);
        count += found.length;
      }
    } while (cursor !== "0");
    if (count > 0) {
      log.debug({ pattern, count }, "Cache invalidated");
    }
  }
}

export const cache = new CacheService();
