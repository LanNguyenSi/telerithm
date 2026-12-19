import pino from "pino";
import { config } from "./config/index.js";
import { describeUnhandledError } from "./utils/error-log.js";

// The logger is the one place that reduces an error object handed to it to the
// allowlist of the central error handler: whatever key a top-level error is
// logged under (`err`, `error` or any other), at any level, in the root logger
// or a child, and whether it is a field or the first argument with a message,
// it is written only as the fields describeUnhandledError returns (error class,
// code, message cut at its first `://`, call frames). `formatters.log` is the
// pino hook that sees every top-level key of every line, including in child
// loggers and for an error passed as the first argument, so a serializer for
// `err` alone would not do: under another key pino's default serializer writes
// an error's own fields (status, headers, request id, response body).
//
// A field whose value is not an error is left untouched: app.ts logs already
// cut text under `err` and repositories/redis.ts a message string, and those
// lines keep their shape. describeUnhandledError never throws (its own catch),
// so an error whose fields throw on access cannot fail the log call.
//
// Limits (not solved here, stated for the reader): an error nested deeper than
// one level, a message a caller builds itself before the call, and an error
// logged with no message (pino then uses the raw error text as the line's
// message) are not reduced. The rules and their own limits are in error-log.ts.
function isErrorValue(value: unknown): boolean {
  try {
    return value instanceof Error;
  } catch {
    return false;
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
