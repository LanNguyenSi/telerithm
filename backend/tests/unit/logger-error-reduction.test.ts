// New file: no existing suite exercises the real logger (every other suite
// mocks ../../src/logger.js), so nothing else could notice that the logger now
// reduces a top-level error object to the central handler's allowlist. This
// keeps the production logger options and swaps only pino's destination for an
// in-memory stream, then drives the public entry a production caller uses
// (logger.error / a child logger's error, and the Prisma error event).
import { beforeEach, describe, expect, it, vi } from "vitest";
import vm from "node:vm";
import type { DestinationStream, Logger, LoggerOptions } from "pino";

const { destination, lines, prismaHandlers } = vi.hoisted(() => {
  const lines: string[] = [];
  return {
    lines,
    destination: {
      write: (msg: string): void => {
        lines.push(msg);
      },
    } satisfies DestinationStream,
    prismaHandlers: {} as Record<string, (event: unknown) => void>,
  };
});

// Keep the production options (level, formatters) and replace only the stream.
vi.mock("pino", async (importOriginal) => {
  const actual = (await importOriginal()) as { default: typeof import("pino") };
  const realPino = actual.default;
  const factory = (options?: LoggerOptions): Logger =>
    realPino({ ...(options ?? {}), transport: undefined }, destination);
  return { default: factory };
});

vi.mock("../../src/config/index.js", () => ({
  config: {
    nodeEnv: "test",
    logLevel: "info",
    databaseUrl: "postgresql://test:test@localhost:5432/test",
  },
}));

// Capture the handler prisma.ts registers, without a real Prisma client.
vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    $on(event: string, handler: (event: unknown) => void): void {
      prismaHandlers[event] = handler;
    }
  },
}));

import { logger, createChildLogger } from "../../src/logger.js";
import { describeUnhandledError } from "../../src/utils/error-log.js";
import "../../src/repositories/prisma.js";

function parsed(): Record<string, unknown> {
  return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>;
}
function raw(): string {
  return lines[lines.length - 1] ?? "";
}
function reducedField(line: Record<string, unknown>, key: string): Record<string, unknown> {
  return line[key] as Record<string, unknown>;
}

function leakyError(nonce: string): Error {
  const err = new Error(`upstream https://host.example.com/${nonce}/p failed`);
  Object.assign(err, {
    status: 500,
    headers: { authorization: `Bearer tok${nonce}` },
    responseBody: { secret: `body${nonce}` },
    requestID: `req_${nonce}`,
  });
  void err.stack;
  return err;
}

function leakyMessage(nonce: string): string {
  return `upstream https://host.example.com/${nonce}/p failed`;
}

// An Error of another realm (vm, a worker, structuredClone): instanceof Error
// is false here, only the message/stack shape tells it from a plain object.
function otherRealmError(nonce: string): unknown {
  const err = vm.runInNewContext("new Error(msg)", { msg: leakyMessage(nonce) }) as Error;
  Object.assign(err, { headers: { authorization: `Bearer tok${nonce}` } });
  void err.stack;
  return err;
}

// Only instanceof tells this one from a plain object: it has no string stack.
function errorWithoutStack(nonce: string): Error {
  return Object.assign(new Error(leakyMessage(nonce)), {
    stack: undefined,
    headers: { authorization: `Bearer tok${nonce}` },
  });
}

function errorLikePlainObject(nonce: string): Record<string, unknown> {
  return {
    message: leakyMessage(nonce),
    stack: "at fn (/app/a.js:1:1)",
    headers: { authorization: `Bearer tok${nonce}` },
  };
}

beforeEach(() => {
  lines.length = 0;
});

describe("the logger reduces a top-level error to the allowlist (AC1)", () => {
  const nonce = "abcd1234";

  it.each([
    ["err", "err"],
    ["error", "error"],
    ["someOtherKey", "someOtherKey"],
  ])("reduces an Error logged as a top-level field under %s to only the allowlist fields", (_label, key) => {
    logger.error({ [key]: leakyError(nonce), requestId: "req-9" }, "request failed");
    const line = parsed();
    const field = reducedField(line, key);
    expect(field.errorClass).toBe("Error");
    expect(field.err).toBe("upstream https://[cut]");
    expect(typeof field.stack).toBe("string");
    expect(Object.keys(field).sort()).toEqual(["err", "errorClass", "stack"]);
    // The other top-level field of the line is untouched.
    expect(line.requestId).toBe("req-9");
    // None of the error's own fields or the message past :// reach the line.
    for (const leak of [nonce, "Bearer", `body${nonce}`, "host.example.com", '"status":500', "authorization"]) {
      expect(raw()).not.toContain(leak);
    }
  });

  it.each([
    ["an error from another realm", otherRealmError, ["err", "errorClass", "stack"]],
    ["an error-like plain object", errorLikePlainObject, ["err", "errorClass", "stack"]],
    ["an Error instance without a string stack", errorWithoutStack, ["err", "errorClass"]],
  ] as [string, (nonce: string) => unknown, string[]][])(
    "reduces %s to only the allowlist fields",
    (_label, make, fields) => {
      logger.error({ err: make(nonce) }, "unusual error value");
      const field = reducedField(parsed(), "err");
      expect(field.err).toBe("upstream https://[cut]");
      expect(Object.keys(field).sort()).toEqual(fields);
      for (const leak of [nonce, "Bearer", "host.example.com", "authorization"]) {
        expect(raw()).not.toContain(leak);
      }
    },
  );

  it("reduces an Error passed as the first argument with a message, and keeps the message", () => {
    logger.error(leakyError(nonce), "boom");
    const line = parsed();
    expect(line.msg).toBe("boom");
    expect(Object.keys(reducedField(line, "err")).sort()).toEqual(["err", "errorClass", "stack"]);
    expect(reducedField(line, "err").err).toBe("upstream https://[cut]");
    expect(raw()).not.toContain(nonce);
  });

  it("reduces an Error on a child logger and keeps the module binding", () => {
    createChildLogger("worker").error({ err: leakyError(nonce) }, "child boom");
    const line = parsed();
    expect(line.module).toBe("worker");
    expect(Object.keys(reducedField(line, "err")).sort()).toEqual(["err", "errorClass", "stack"]);
    expect(raw()).not.toContain(nonce);
  });
});

describe("the logger applies the central handler's message rules (AC2)", () => {
  it("logs no message for a PrismaClientValidationError", () => {
    const e = new Error(`invalid input: { url: "https://secret.example/pv" }`);
    e.name = "PrismaClientValidationError";
    logger.error({ err: e }, "prisma");
    const field = reducedField(parsed(), "err");
    expect(field.errorClass).toBe("PrismaClientValidationError");
    expect(field).not.toHaveProperty("err");
  });

  it("logs no message for a URIError", () => {
    logger.error({ err: new URIError("Failed to decode: https://secret.example/pct%") }, "uri");
    const field = reducedField(parsed(), "err");
    expect(field.errorClass).toBe("URIError");
    expect(field).not.toHaveProperty("err");
  });

  it("keeps the same rules as describeUnhandledError for an ordinary error", () => {
    const e = new Error("plain text, no url");
    logger.error({ err: e }, "ordinary");
    expect(reducedField(parsed(), "err")).toEqual(describeUnhandledError(e));
  });
});

describe("existing line shapes are preserved (AC4)", () => {
  it("keeps an already-cut string logged under err by app.ts unchanged", () => {
    logger.error(
      { requestId: "req-1", errorClass: "Error", err: "upstream https://[cut]", stack: "at fn (/app/a.js:1:1)" },
      "Unhandled error",
    );
    const line = parsed();
    expect(line.msg).toBe("Unhandled error");
    expect(line.level).toBe(50);
    expect(line.requestId).toBe("req-1");
    expect(line.err).toBe("upstream https://[cut]");
    expect(line.stack).toBe("at fn (/app/a.js:1:1)");
  });

  it("leaves a string under err or error unchanged on warn/info", () => {
    logger.warn({ err: "redis command failed" }, "redis down");
    expect(parsed().err).toBe("redis command failed");
    expect(parsed().level).toBe(40);
    logger.info({ error: "a message string", count: 2 }, "note");
    const line = parsed();
    expect(line.error).toBe("a message string");
    expect(line.count).toBe(2);
    expect(line.level).toBe(30);
  });

  it("leaves a plain object with a message but no stack untouched", () => {
    const notAnError = { message: "just a shape https://host.example.com/xyz", code: "NOPE" };
    logger.error({ detail: notAnError }, "shape");
    expect(parsed().detail).toEqual(notAnError);
  });

  it("writes the caller's own log object with the error still in it after the call", () => {
    const err = leakyError("own1234");
    const obj: Record<string, unknown> = { err, requestId: "req-9" };
    logger.error(obj, "request failed");
    expect(obj.err).toBe(err);
    expect(obj.requestId).toBe("req-9");
    expect(reducedField(parsed(), "err").errorClass).toBe("Error");
  });

  it("reduces only errors and leaves a plain object field and the message string beside it untouched", () => {
    const err = new Error(`upstream https://host.example.com/xyz/p failed`);
    logger.error({ err, payload: { url: "http://plain.example/keep", n: 1 } }, "mixed");
    const line = parsed();
    expect(reducedField(line, "err").errorClass).toBe("Error");
    expect(line.payload).toEqual({ url: "http://plain.example/keep", n: 1 });
    expect(line.msg).toBe("mixed");
  });

  it("leaves a line with no error field unchanged", () => {
    logger.error({ subscriptionId: "s1", channel: "webhook", attempts: 3 }, "Notification failed after retries");
    const line = parsed();
    expect(line).toMatchObject({ subscriptionId: "s1", channel: "webhook", attempts: 3 });
    expect(line.level).toBe(50);
    expect(line.module).toBeUndefined();
  });
});

describe("a field that throws on access cannot fail the log call (AC5)", () => {
  it("does not throw for an Error whose message getter throws", () => {
    const bad = new Error("safe");
    Object.defineProperty(bad, "message", {
      configurable: true,
      get(): string {
        throw new Error("boom");
      },
    });
    expect(() => logger.error({ err: bad }, "guard")).not.toThrow();
    expect(reducedField(parsed(), "err")).toEqual({ errorClass: "unknown" });
  });

  it("does not throw for an object whose [[GetPrototypeOf]] trap throws, and writes nothing of it raw", () => {
    const target = {
      message: `upstream https://host.example.com/prx1234/p failed`,
      stack: "at fn (/app/a.js:1:1)",
      headers: { authorization: "Bearer tokprx1234" },
    };
    const proxy = new Proxy(target, {
      getPrototypeOf(): object | null {
        throw new Error("boom");
      },
    });
    expect(() => logger.error({ err: proxy }, "guard")).not.toThrow();
    const field = reducedField(parsed(), "err");
    expect(field.err).toBe("upstream https://[cut]");
    expect(Object.keys(field).sort()).toEqual(["err", "errorClass", "stack"]);
    for (const leak of ["prx1234", "Bearer", "host.example.com"]) {
      expect(raw()).not.toContain(leak);
    }
  });

  it("does not throw for an Error whose stack getter throws", () => {
    const bad = new Error("safe");
    Object.defineProperty(bad, "stack", {
      configurable: true,
      get(): string {
        throw new Error("boom");
      },
    });
    expect(() => logger.warn({ error: bad }, "guard")).not.toThrow();
    expect(reducedField(parsed(), "error")).toEqual({ errorClass: "unknown" });
  });
});

describe("the Prisma error event is reduced where it is logged (AC3)", () => {
  it("reduces the whole event object and cuts its message at the first ://", () => {
    expect(prismaHandlers.error).toBeTypeOf("function");
    const event = {
      message: "Can't reach database server at postgresql://user:pw@db.internal:5432/app?ssl=true",
      target: "query_engine",
      timestamp: new Date(),
      attributes: { hidden: "leakmarker-value" },
    };
    expect(() => prismaHandlers.error(event)).not.toThrow();
    const line = parsed();
    expect(line.msg).toBe("Prisma error");
    expect(line.errorClass).toBe("Object");
    expect(line.err).toBe("Can't reach database server at postgresql://[cut]");
    expect(line).not.toHaveProperty("target");
    expect(line).not.toHaveProperty("timestamp");
    expect(line).not.toHaveProperty("attributes");
    for (const leak of ["leakmarker-value", "user:pw", "db.internal", "query_engine", "ssl=true"]) {
      expect(raw()).not.toContain(leak);
    }
  });
});
