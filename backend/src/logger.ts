import pino from "pino";
import { config } from "./config/index.js";
import { describeUnhandledError } from "./utils/error-log.js";

// The logger is the one place that reduces an error object handed to it to the
// allowlist of the central error handler: a value that is itself a top-level
// field of the object of a log call (`err`, `error` or any other key, at any
// level, in the root logger and in a child logger alike), or the error passed
// as first argument with a message, is written only as the fields
// describeUnhandledError returns (error class, code, message cut at its first
// `://`, call frames). `formatters.log` is the pino hook that sees every
// top-level key of every line, in child loggers too, so a serializer for `err`
// alone would not do: under another key pino's default serializer writes an
// error's own fields (status, headers, request id, response body).
//
// A value counts as an error when it is an `Error` instance or an object whose
// `message` and `stack` are both strings, so an error from another realm (`vm`,
// a worker, `structuredClone`) and an error-like plain object are reduced too.
// When the check itself throws (a getter or Proxy trap on `message` or `stack`,
// a throwing `[[GetPrototypeOf]]` behind `instanceof`), the value counts as an
// error, so it is reduced and never written raw. A field whose value is not an
// error is left untouched: app.ts logs already cut text under `err` and
// repositories/redis.ts a message string, and a plain object with a `message`
// but no `stack` keeps its shape. describeUnhandledError never throws (its own
// catch), so an error whose fields throw on access cannot fail the log call,
// and the reduction works on a copy, so the caller's own object keeps its
// original error.
//
// Limits, stated once here (error-log.ts points to this comment instead of
// repeating them): covered is only a value that is itself a top-level field of
// the log object or the error passed as first argument with a message. Not
// covered: an error inside an array or a nested object at any depth, the
// bindings given to `logger.child(...)` (pino serializes them when the child is
// created, not through `formatters.log`), printf-style arguments
// (`logger.error("failed %s", err)`), text a caller builds itself before the
// call, and an error logged with no message (pino then uses the raw error text
// as the line's message). The text rules and their own limits are in
// error-log.ts.
function isErrorValue(value: unknown): boolean {
  try {
    if (value instanceof Error) return true;
    if (typeof value !== "object" || value === null) return false;
    const { message, stack } = value as Record<string, unknown>;
    return typeof message === "string" && typeof stack === "string";
  } catch {
    // The value refused the check; reduce it, never write it raw.
    return true;
  }
}

function reduceTopLevelErrors(obj: Record<string, unknown>): Record<string, unknown> {
  let reduced: Record<string, unknown> | undefined;
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (isErrorValue(value)) {
      if (reduced === undefined) reduced = { ...obj };
      reduced[key] = describeUnhandledError(value);
    }
  }
  return reduced ?? obj;
}

export const logger = pino({
  level: config.logLevel,
  ...(config.nodeEnv === "development"
    ? { transport: { target: "pino-pretty", options: { colorize: true } } }
    : {}),
  formatters: {
    log(obj: Record<string, unknown>) {
      return reduceTopLevelErrors(obj);
    },
  },
});

export function createChildLogger(name: string) {
  return logger.child({ module: name });
}
