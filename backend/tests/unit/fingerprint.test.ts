import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { computeFingerprint, normalizeMessage } from "../../src/services/ingestion/fingerprint.js";
import { replaceAllBounded } from "../../src/services/replace-bounded.js";

describe("normalizeMessage", () => {
  it("replaces UUIDs with <UUID>", () => {
    const result = normalizeMessage(
      "user 123e4567-e89b-12d3-a456-426614174000 not found",
    );
    expect(result).toBe("user <UUID> not found");
  });

  it("replaces ISO timestamps with <TS>", () => {
    const result = normalizeMessage("request failed at 2024-01-15T10:30:00.123Z");
    expect(result).toBe("request failed at <TS>");
  });

  it("replaces IPv4 addresses with <IP>", () => {
    const result = normalizeMessage("connection from 192.168.1.10 refused");
    expect(result).toBe("connection from <IP> refused");
  });

  it("replaces hex literals with <HEX>", () => {
    const result = normalizeMessage("segfault at address 0x7ffeedc9a3f0");
    expect(result).toBe("segfault at address <HEX>");
  });

  it("replaces file:line references with <PATH>", () => {
    const result = normalizeMessage("error thrown at /app/src/index.js:42");
    expect(result).toBe("error thrown at <PATH>");
  });

  it("replaces bare numbers with <N>", () => {
    const result = normalizeMessage("retry attempt 3 of 5 failed");
    expect(result).toBe("retry attempt <N> of <N> failed");
  });

  it("trims leading and trailing whitespace", () => {
    const result = normalizeMessage("   padded message   ");
    expect(result).toBe("padded message");
  });

  it("does NOT normalize case (dedup is case-sensitive on remaining text)", () => {
    expect(normalizeMessage("Connection Refused")).toBe("Connection Refused");
    expect(normalizeMessage("connection refused")).toBe("connection refused");
  });

  it("applies replacements in combination for a realistic log line", () => {
    const result = normalizeMessage(
      "User 123e4567-e89b-12d3-a456-426614174000 from 10.0.0.5 hit /handlers/user.ts:88 at 2024-05-01T00:00:00Z after 7 retries",
    );
    expect(result).toBe("User <UUID> from <IP> hit <PATH> at <TS> after <N> retries");
  });
});

describe("computeFingerprint", () => {
  it("returns a 16-character lowercase hex string", () => {
    const fp = computeFingerprint("error", "api", "Something broke");
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
  });

  it("produces the same fingerprint for identical level/service/message (dedup correctness)", () => {
    const a = computeFingerprint("error", "checkout-api", "Payment gateway timeout");
    const b = computeFingerprint("error", "checkout-api", "Payment gateway timeout");
    expect(a).toBe(b);
  });

  it("produces the same fingerprint when only the normalized-away parts differ (dynamic tokens)", () => {
    const a = computeFingerprint(
      "error",
      "checkout-api",
      "Payment gateway timeout after 3 retries for user 123e4567-e89b-12d3-a456-426614174000",
    );
    const b = computeFingerprint(
      "error",
      "checkout-api",
      "Payment gateway timeout after 9 retries for user 999e4567-e89b-12d3-a456-426614174999",
    );
    expect(a).toBe(b);
  });

  it("produces a distinct fingerprint when the message differs beyond normalization", () => {
    const a = computeFingerprint("error", "checkout-api", "Payment gateway timeout");
    const b = computeFingerprint("error", "checkout-api", "Payment gateway rejected");
    expect(a).not.toBe(b);
  });

  it("produces a distinct fingerprint when level differs", () => {
    const a = computeFingerprint("error", "checkout-api", "Payment gateway timeout");
    const b = computeFingerprint("warn", "checkout-api", "Payment gateway timeout");
    expect(a).not.toBe(b);
  });

  it("produces a distinct fingerprint when service differs", () => {
    const a = computeFingerprint("error", "checkout-api", "Payment gateway timeout");
    const b = computeFingerprint("error", "billing-api", "Payment gateway timeout");
    expect(a).not.toBe(b);
  });

  it("is sensitive to case in the non-normalized remainder (not case-normalized)", () => {
    const a = computeFingerprint("error", "api", "Connection Refused");
    const b = computeFingerprint("error", "api", "connection refused");
    expect(a).not.toBe(b);
  });

  it("is a deterministic pure function across repeated calls", () => {
    const results = new Set(
      Array.from({ length: 5 }, () => computeFingerprint("fatal", "worker", "OOM killed")),
    );
    expect(results.size).toBe(1);
  });
});

// The normalisation chain as it was before the file:line matcher became linear,
// kept verbatim as the reference the current chain must match.
function referenceNormalize(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<UUID>")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[.\dZ+:-]*/g, "<TS>")
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "<IP>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<HEX>")
    .replace(/[/\\][\w./-]+:\d+/g, "<PATH>")
    .replace(/\b\d+\b/g, "<N>")
    .trim();
}

// Small deterministic PRNG (mulberry32) so the generated corpus never changes.
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("normalizeMessage file:line matcher", () => {
  const realisticMessages = [
    "error thrown at /app/src/index.js:42",
    "User 123e4567-e89b-12d3-a456-426614174000 from 10.0.0.5 hit /handlers/user.ts:88 at 2024-05-01T00:00:00Z after 7 retries",
    "TypeError: x is not a function at /srv/app/dist/server.js:120:15",
    "Unhandled at C:\\Users\\dev\\proj\\main.js:3:1 code 7",
    "share \\\\server\\share\\dir\\f.txt:9 missing, see /var/log/app.log",
    "connect ECONNREFUSED 10.0.0.5:5432 at /app/node_modules/pg/lib/client.js:42",
    "GET https://example.com:8443/a/b/c failed after 3 retries",
    "ENOENT: no such file or directory, open '/var/lib/app/data.json'",
    "see a/b/c:1 and /:1 and //: and /a: and /a:1:2:3",
    "at Object.<anonymous> (/home/ci/work/src/a-b_c.test.ts:17:9)",
    "path /a/b/c without a line number then /d/e.js:5",
    "relative ./lib/x.js:12 and ../up/y.js:7",
    "unicode /srv/äpp/ü.js:3 and /srv/app/ä:4",
    "trailing slash /srv/app/ and colon /srv/app/:9",
    "multi\n/line/one.js:1\n/line/two.js:2\r\nend /line/three",
    "no path at all, only 42 and 0xdeadbeef",
    "",
    "/",
    "\\",
    "/:",
    "/a:1:2:3",
    // Long runs and long line numbers: a bound on either must change the output.
    `failed at /app/${"deep/".repeat(40)}handler.js:1234 now`,
    `${"/seg".repeat(60)}:7`,
    `${"/seg".repeat(60)} no line number`,
    `${"/seg".repeat(17)}:5 and ${"/seg".repeat(8)}:6`,
    `${"x".repeat(150)}/${"y".repeat(33)}:1`,
    "crash in /app/src/worker.js:123456 after 2 tries",
    "at /a.js:1234567890 and /b.js:99999",
    "at /a.js:12345:67890",
  ];

  it.each(realisticMessages)("matches the reference chain for %j", (message) => {
    expect(normalizeMessage(message)).toBe(referenceNormalize(message));
  });

  it("keeps a path without a line number and replaces one with a line number", () => {
    expect(normalizeMessage("see /var/log/app.log then /a/b.js:5 end")).toBe(
      "see /var/log/app.log then <PATH> end",
    );
    expect(normalizeMessage("at /a/b.js:42")).toBe("at <PATH>");
    expect(normalizeMessage("at C:\\a\\b.js:3:1")).toBe("at C:\\a<PATH>:<N>");
  });

  it("matches the reference chain on 20,000 generated strings", () => {
    const alphabet = ["/", "\\", "a", "1", ":", ".", "-", "_", " ", "x", "9", "ä"];
    const random = seededRandom(0x5eed1234);
    for (let i = 0; i < 20_000; i++) {
      const length = Math.floor(random() * 21);
      let message = "";
      for (let j = 0; j < length; j++) {
        message += alphabet[Math.floor(random() * alphabet.length)];
      }
      const actual = normalizeMessage(message);
      const expected = referenceNormalize(message);
      if (actual !== expected) {
        throw new Error(
          `normalizeMessage diverged for ${JSON.stringify(message)}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
        );
      }
    }
  });

  it("matches the reference chain on 6,000 longer path-heavy generated strings", () => {
    // Weighted towards path characters so that runs well over 64 characters
    // occur, with rare colons and plenty of digits for multi-digit line numbers.
    const alphabet = [
      ..."/////",
      ..."\\\\",
      ..."aaaaaaaabbbbbbbb",
      ..."........",
      ..."----",
      ..."____",
      ..."1111222233334444",
      ":::",
      " ",
      "x",
    ];
    const random = seededRandom(0x10c0ffee);
    for (let i = 0; i < 6_000; i++) {
      const length = Math.floor(random() * 201);
      let message = "";
      for (let j = 0; j < length; j++) {
        message += alphabet[Math.floor(random() * alphabet.length)];
      }
      const actual = normalizeMessage(message);
      const expected = referenceNormalize(message);
      if (actual !== expected) {
        throw new Error(
          `normalizeMessage diverged for ${JSON.stringify(message)}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
        );
      }
    }
  });

  it("normalizes a 50k character slash run in well under a quadratic time", () => {
    const hostile = "/a".repeat(25_000) + " err";
    const start = performance.now();
    const result = normalizeMessage(hostile);
    const elapsed = performance.now() - start;
    expect(result).toBe(hostile);
    expect(result).not.toContain("<PATH>");
    expect(elapsed).toBeLessThan(250);
  });

  it("normalizes a 10 MB slash run in linear time", () => {
    const hostile = "/a".repeat(5 * 1024 * 1024);
    const start = performance.now();
    const result = normalizeMessage(hostile);
    const elapsed = performance.now() - start;
    expect(result.length).toBe(hostile.length);
    expect(result).not.toContain("<PATH>");
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe("normalizeMessage with millions of path-like tokens", () => {
  it.each([
    ["/a ", "slash tokens"],
    ["\\a", "backslash tokens"],
  ])("normalizes 10 MB of %j without a line number quickly", (unit) => {
    const hostile = unit.repeat(Math.ceil((10 * 1024 * 1024) / unit.length));
    const start = performance.now();
    const result = normalizeMessage(hostile);
    const elapsed = performance.now() - start;
    expect(result).toBe(hostile.trim());
    expect(elapsed).toBeLessThan(5_000);
  });

  it("keeps working under a 256 MB heap on 10 MB of short path tokens", () => {
    // A per-match allocation (a capture group read by a replacer callback)
    // aborts the whole process with a heap OOM that no try/catch sees, so the
    // check runs in a child process with a small heap and asserts a clean exit.
    const moduleUrl = new URL("../../src/services/ingestion/fingerprint.ts", import.meta.url).href;
    const units = ["/a ", "\\a", "/a:1"];
    const code = `
      const { normalizeMessage } = await import(${JSON.stringify(moduleUrl)});
      for (const unit of ${JSON.stringify(units)}) {
        const input = unit.repeat(Math.ceil((10 * 1024 * 1024) / unit.length));
        const out = normalizeMessage(input);
        console.log(JSON.stringify([unit, out.length]));
      }
    `;
    const stdout = execFileSync(
      process.execPath,
      ["--max-old-space-size=256", "--import", "tsx", "--input-type=module", "-e", code],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", timeout: 60_000 },
    );
    const lines = stdout.trim().split("\n").map((line) => JSON.parse(line) as [string, number]);
    expect(lines.map(([unit]) => unit)).toEqual(units);
    // Without a line number the text is untouched (a trailing blank is trimmed).
    for (const [index, unit] of units.slice(0, 2).entries()) {
      const input = unit.repeat(Math.ceil((10 * 1024 * 1024) / unit.length));
      expect(lines[index]![1]).toBe(input.trim().length);
    }
  }, 90_000);
});

describe("computeFingerprint golden values", () => {
  // Pinned from the implementation before the file:line matcher was rewritten:
  // a change here splits or merges existing issues.
  const golden: Array<[string, string, string, string]> = [
    ["error", "api", "TypeError: x is not a function at /srv/app/dist/server.js:120:15", "9445055ade9ce0e8"],
    ["error", "win", "Unhandled at C:\\Users\\dev\\proj\\main.js:3:1 code 7", "cb22395731d2cea5"],
    [
      "fatal",
      "db",
      "connect ECONNREFUSED 10.0.0.5:5432 at /app/node_modules/pg/lib/client.js:42",
      "16c2a6dd8ce5ccc1",
    ],
    ["error", "web", "GET https://example.com:8443/a/b/c failed after 3 retries", "bf6481f8399d44df"],
    [
      "error",
      "job",
      "user 123e4567-e89b-12d3-a456-426614174000 failed at 2024-05-01T00:00:00Z in /handlers/user.ts:88",
      "f0d8a300919aeb04",
    ],
    [
      "error",
      "unc",
      "share \\\\server\\share\\dir\\f.txt:9 missing, see /var/log/app.log",
      "663d67c4ad6967ed",
    ],
    // A 220 character path:line run and a 6 digit line number: bounding the
    // run or the digits changes these.
    ["error", "deep", `failed at /app/${"deep/".repeat(40)}handler.js:1234 now`, "92d189ffaf8cefff"],
    ["error", "big", "crash in /app/src/worker.js:123456 after 2 tries", "b7e01856c786d5f6"],
  ];

  it.each(golden)("%s|%s|%j keeps its fingerprint", (level, service, message, expected) => {
    expect(computeFingerprint(level, service, message)).toBe(expected);
  });
});

// The number step of normalizeMessage now runs through replaceAllBounded
// instead of a plain String.replace. replaceAllBounded must be byte-identical to
// `s.replace(/\b\d+\b/g, "<N>")` for every input, which is what keeps every
// fingerprint and issue title unchanged.
describe("replaceAllBounded number step", () => {
  const mkNumberRe = () => /\b\d+\b/g;
  const expected = (s: string) => s.replace(/\b\d+\b/g, "<N>");

  const edgeCases = [
    "",
    " ",
    "no digits here",
    "123",
    "0",
    "42",
    "  7  ",
    "5a5",
    "abc123def",
    "a1",
    "1a",
    "_5",
    "5_",
    "5_5",
    "_5_",
    "1.2.3",
    "1:2:3",
    "00:11:22",
    "12e34",
    "٣",
    "٣٤٥",
    "5٣",
    "٣5",
    "1 22 333 4444",
    "x1y2z3",
    "v1.2.3-beta7",
    "code:500 ms:233 id:42",
    "99999999999999999999",
    "a".repeat(100) + "9",
    "9" + "b".repeat(100),
  ];

  it.each(edgeCases)("equals String.replace for %j", (s) => {
    expect(replaceAllBounded(s, mkNumberRe(), "<N>")).toBe(expected(s));
  });

  it("equals String.replace across many chunk flushes", () => {
    // 20000 matches, well over the helper's chunk threshold, so the chunked join
    // is exercised at its boundaries as well as in the middle.
    const s = "1 ".repeat(20_000) + "tail 7";
    expect(replaceAllBounded(s, mkNumberRe(), "<N>")).toBe(expected(s));
  });

  it("equals String.replace on 20000 seeded strings of digits, spaces, letters, _ . :", () => {
    const alphabet = ["0", "1", "5", "9", " ", "a", "Z", "_", ".", ":", "-"];
    const random = seededRandom(0xf19e05);
    for (let i = 0; i < 20_000; i++) {
      const length = Math.floor(random() * 41);
      let s = "";
      for (let j = 0; j < length; j++) s += alphabet[Math.floor(random() * alphabet.length)];
      const actual = replaceAllBounded(s, mkNumberRe(), "<N>");
      const want = expected(s);
      if (actual !== want) {
        throw new Error(
          `replaceAllBounded diverged for ${JSON.stringify(s)}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(want)}`,
        );
      }
    }
  });

  it("throws on a non-global regular expression", () => {
    // Without "g", exec restarts at index 0 forever, so the caller gets a
    // TypeError instead of a scan that never ends. A digit-free input keeps the
    // call short even if the guard were missing.
    expect(() => replaceAllBounded("no digits", /\b\d+\b/, "<N>")).toThrow(TypeError);
  });

  it("throws on a regular expression that can match the empty string", { timeout: 4000 }, () => {
    // exec does not move lastIndex past a zero-length match, so the next exec
    // repeats it forever. An empty match at index 0 would also be lost.
    expect(() => replaceAllBounded("abc", /x*/g, "<N>")).toThrow(TypeError);
    expect(() => replaceAllBounded("a\u{1F600}xb", /x*/gu, "<N>")).toThrow(TypeError);
  });

  it("ignores a stale lastIndex at entry", () => {
    const re = /\b\d+\b/g;
    const s = "a 12 b 34 c";
    re.lastIndex = 5;
    expect(replaceAllBounded(s, re, "<N>")).toBe(expected(s));
    re.lastIndex = s.length;
    expect(replaceAllBounded(s, re, "<N>")).toBe(expected(s));
  });

  it("equals normalizeMessage's number step on the edge cases", () => {
    // End-to-end guard: a string with no path-like token reduces to its number
    // step, so normalizeMessage's trim equals the raw number replacement here.
    for (const s of edgeCases) {
      expect(normalizeMessage(s)).toBe(expected(s).trim());
    }
  });
});

describe("normalizeMessage with millions of numbers", () => {
  it("keeps working under a 256 MB heap on a 10 MB number flood and a 10 MB digit run", () => {
    // A per-match result chain (what a plain String.replace builds) aborts the
    // whole process with a heap OOM that no try/catch sees, so the check runs in
    // a child process with a small heap and asserts a clean exit. normalizeMessage
    // runs twice per ingest of an error entry (computeFingerprint and the issue
    // title), so the flood is normalised twice.
    const moduleUrl = new URL("../../src/services/ingestion/fingerprint.ts", import.meta.url).href;
    const code = `
      const { normalizeMessage } = await import(${JSON.stringify(moduleUrl)});
      const MB = 10 * 1024 * 1024;
      const digits = "1 ".repeat(Math.ceil(MB / 2));
      const a = normalizeMessage(digits);
      const b = normalizeMessage(digits);
      console.log(JSON.stringify(["digits", a.length, a === b]));
      const run = "9".repeat(MB - 1) + "x";
      const c = normalizeMessage(run);
      console.log(JSON.stringify(["run", c.length, c === run]));
    `;
    const stdout = execFileSync(
      process.execPath,
      ["--max-old-space-size=256", "--import", "tsx", "--input-type=module", "-e", code],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", timeout: 120_000 },
    );
    const lines = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as [string, number, boolean]);
    expect(lines.map(([name]) => name)).toEqual(["digits", "run"]);
    // Each "1 " becomes "<N> " (four characters) and one trailing space is trimmed.
    expect(lines[0]![1]).toBe(5 * 1024 * 1024 * 4 - 1);
    expect(lines[0]![2]).toBe(true);
    // A single digit run followed by a letter carries no `\b` boundary, so it is
    // returned untouched.
    expect(lines[1]![1]).toBe(10 * 1024 * 1024);
    expect(lines[1]![2]).toBe(true);
  }, 150_000);
});
