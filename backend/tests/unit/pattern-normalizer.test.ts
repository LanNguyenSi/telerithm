import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { normalizePatternMessage } from "../../src/services/query/pattern-normalizer.js";

// The base implementation, kept as the reference for the equivalence tests:
// the same pipeline with the old quadratic ID regex. normalizePatternMessage
// must return byte-identical output to this for every input.
const BASE_ID_RE = /\b[a-zA-Z_][a-zA-Z0-9_-]*\d+[a-zA-Z0-9_-]*\b/g;

function normalizePatternMessageBase(message: string): string {
  return message
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/g, "<TS>")
    .replace(/"[^"]*"|'[^']*'/g, "<QUOTED>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<HEX>")
    .replace(BASE_ID_RE, "<ID>")
    .replace(/\b\d+\b/g, "<N>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

describe("normalizePatternMessage", () => {
  it("replaces UUIDs, numbers, and quoted values", () => {
    const normalized = normalizePatternMessage(
      `User "alice" with id abc123 failed for request 42 and trace 550e8400-e29b-41d4-a716-446655440000`,
    );

    expect(normalized).toContain("<quoted>");
    expect(normalized).toContain("<id>");
    expect(normalized).toContain("<n>");
    expect(normalized).toContain("<uuid>");
  });

  it("replaces timestamps and hex tokens", () => {
    const normalized = normalizePatternMessage("At 2026-03-23T10:05:00Z code 0xDEADBEEF happened");
    expect(normalized).toContain("<ts>");
    expect(normalized).toContain("<hex>");
  });

  it("pins the ID step's exact output", () => {
    expect(normalizePatternMessage("request req-7f3a9 failed")).toBe("request <id> failed");
    expect(normalizePatternMessage("order order-123-abc- shipped")).toBe("order <id>- shipped");
    expect(normalizePatternMessage("cache key a1--b- evicted")).toBe("cache key <id>- evicted");
    expect(normalizePatternMessage("socket x9_ closed")).toBe("socket <id> closed");
    expect(normalizePatternMessage("row _1 deleted")).toBe("row <id> deleted");
    expect(normalizePatternMessage("code 9abc1 rejected")).toBe("code 9abc1 rejected");
    expect(normalizePatternMessage("user user_42 signed in")).toBe("user <id> signed in");
  });

  it("returns byte-identical output to the base regex on realistic messages", () => {
    const messages = [
      "request req-7f3a9 timed out",
      "user user_42 signed in",
      "order order-123-abc- shipped",
      "cache key a1--b- evicted",
      "socket x9_ closed",
      "row _1 deleted",
      "code 9abc1 rejected",
      "trace 550e8400-e29b-41d4-a716-446655440000 failed",
      'user "alice" ran job-77 for id 42',
      "GET /api/v1/orders-2 done in 15ms",
      "deploy build 0xDEADBEEF to prod-1.example.com",
      "at 2026-03-23T10:05:00Z worker-3 wrote 512 bytes",
      "straße async-9 failed on host_7",
      "value ä123 rejected for user_42",
      "no ids here at all",
      "mixed 550e8400-e29b-41d4-a716-446655440000 and req-7f3a9 in 'quotes 42'",
      "path /var/log/app-2026_01.log line 8",
      "id=abc123 and 9ä and x_",
    ];
    for (const message of messages) {
      expect(normalizePatternMessage(message)).toBe(normalizePatternMessageBase(message));
    }
  });

  it("returns byte-identical output to the base regex on 20000 seeded strings", () => {
    const alphabet = ["a", "Z", "_", "-", "1", "9", " ", ".", "ä", "/", "x", "0", "é"];
    for (const input of generatedStrings(20000, 20, alphabet, 0x5eed17)) {
      expect(normalizePatternMessage(input)).toBe(normalizePatternMessageBase(input));
    }
  });

  it("returns byte-identical output to the base regex on a wider seeded alphabet", () => {
    const alphabet = [
      "a",
      "b",
      "Q",
      "Z",
      "e",
      "x",
      "0",
      "5",
      "9",
      "_",
      "-",
      " ",
      ".",
      "/",
      ":",
      "@",
      '"',
      "'",
      "\\",
      "ä",
      "é",
    ];
    for (const input of generatedStrings(8000, 60, alphabet, 0xc0ffee)) {
      expect(normalizePatternMessage(input)).toBe(normalizePatternMessageBase(input));
    }
  });

  it("normalises an alternating letter-dash run of 50k characters in linear time", () => {
    const input = "a-".repeat(25_000);
    const started = performance.now();
    const normalized = normalizePatternMessage(input);
    const elapsedMs = performance.now() - started;
    expect(normalized).toBe(input);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("normalises a digit, a 50k dash run and a letter in linear time", () => {
    const input = "a1" + "-".repeat(50_000) + "x";
    const started = performance.now();
    const normalized = normalizePatternMessage(input);
    const elapsedMs = performance.now() - started;
    expect(normalized).toBe("<id>");
    expect(elapsedMs).toBeLessThan(100);
  });

  it("normalises a 10 MB alternating letter-underscore-dash string in linear time", () => {
    const input = "a_-".repeat(3_495_254);
    const started = performance.now();
    const normalized = normalizePatternMessage(input);
    const elapsedMs = performance.now() - started;
    expect(normalized).toBe(input);
    expect(elapsedMs).toBeLessThan(1000);
  });
});

// Deterministic PRNG (mulberry32) so the generated corpus is stable across runs.
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generatedStrings(count: number, maxLength: number, alphabet: string[], seed: number): string[] {
  const random = seededRandom(seed);
  const strings: string[] = [];
  for (let i = 0; i < count; i++) {
    const length = Math.floor(random() * (maxLength + 1));
    let s = "";
    for (let j = 0; j < length; j++) {
      s += alphabet[Math.floor(random() * alphabet.length)];
    }
    strings.push(s);
  }
  return strings;
}

describe("normalizePatternMessage with millions of numbers", () => {
  it("keeps working under a 256 MB heap on a 10 MB number flood", () => {
    // A per-match result chain (what a plain String.replace builds) aborts the
    // whole process with a heap OOM that no try/catch sees, so the check runs in
    // a child process with a small heap and asserts a clean exit. A 10 MB "1 "
    // flood leaves five million single spaces for the whitespace step after the
    // number step, so that step is bounded too.
    const moduleUrl = new URL("../../src/services/query/pattern-normalizer.ts", import.meta.url).href;
    const code = `
      const { normalizePatternMessage } = await import(${JSON.stringify(moduleUrl)});
      const MB = 10 * 1024 * 1024;
      const digits = "1 ".repeat(Math.ceil(MB / 2));
      const a = normalizePatternMessage(digits);
      const b = normalizePatternMessage(digits);
      console.log(JSON.stringify([a.length, a === b]));
    `;
    const stdout = execFileSync(
      process.execPath,
      ["--max-old-space-size=256", "--import", "tsx", "--input-type=module", "-e", code],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", timeout: 120_000 },
    );
    const [length, same] = JSON.parse(stdout.trim()) as [number, boolean];
    // Each "1 " becomes "<n> " (lower-cased token plus a space) and the trailing
    // space is trimmed.
    expect(length).toBe(5 * 1024 * 1024 * 4 - 1);
    expect(same).toBe(true);
  }, 150_000);

  it("keeps working under a 256 MB heap on a 10 MB whitespace flood", () => {
    // A message of "- " carries no digit, so the number step matches nothing and
    // the flood reaches the whitespace step alone: five million runs of one
    // space, which is what a plain String.replace turns into a per-match result
    // chain that aborts the process. Pins the whitespace bounding directly.
    const moduleUrl = new URL("../../src/services/query/pattern-normalizer.ts", import.meta.url).href;
    const code = `
      const { normalizePatternMessage } = await import(${JSON.stringify(moduleUrl)});
      const MB = 10 * 1024 * 1024;
      const spaces = "- ".repeat(MB / 2);
      const a = normalizePatternMessage(spaces);
      const b = normalizePatternMessage(spaces);
      console.log(JSON.stringify([a.length, a === b, a === spaces.slice(0, -1)]));
    `;
    const stdout = execFileSync(
      process.execPath,
      ["--max-old-space-size=256", "--import", "tsx", "--input-type=module", "-e", code],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", timeout: 120_000 },
    );
    const [length, same, shape] = JSON.parse(stdout.trim()) as [number, boolean, boolean];
    // Every run is already one space, so only the trailing space is trimmed.
    expect(length).toBe(10 * 1024 * 1024 - 1);
    expect(same).toBe(true);
    expect(shape).toBe(true);
  }, 150_000);
});
