// What the central error handler may put into the log line of an unhandled
// error. The invariant: the line never carries argument values of a Prisma
// call, and never more of a URL than scheme and host. The handler in app.ts
// is the one place that enforces it, for every route.
//
// Why a message is not enough to scrub: a PrismaClientValidationError prints
// the complete call arguments (a subscription's webhook URL with its path and
// query, and every other value of the same call) into `message`, and V8 puts
// that message at the start of `stack` again. So for that class no message is
// logged at all, the stack is cut down to its call frames, and a URL pattern
// is only the second layer for every other error.

const PRISMA_VALIDATION_ERROR = "PrismaClientValidationError";

// An http or https URL up to the next whitespace, quote or bracket-like
// delimiter that cannot be part of one in a log message.
const URL_PATTERN = /https?:\/\/[^\s"'<>`]+/gi;
// Sentence punctuation that ends a message after a URL is not part of it.
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;
// A V8 call frame: indented "at ...".
const FRAME_LINE = /^\s+at\s/;
const NAME_MAX_LENGTH = 100;

export interface UnhandledErrorFields {
  errorClass: string;
  code?: string;
  err?: string;
  stack?: string;
}

// Scheme and host of every http(s) URL in `text`; user info, path, query and
// fragment are dropped. A URL that does not parse becomes a placeholder.
export function redactUrls(text: string): string {
  return text.replace(URL_PATTERN, (match) => {
    const trailing = TRAILING_PUNCTUATION.exec(match)?.[0] ?? "";
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    try {
      const url = new URL(candidate);
      return `${url.protocol}//${url.host}${trailing}`;
    } catch {
      return `[url]${trailing}`;
    }
  });
}

// V8 starts `stack` with the header "<name>: <message>", which is as many
// lines as the message has. Skip those, so a message that contains lines
// looking like frames does not come back, and keep only the frame lines.
function callFrames(stack: string, message: string): string {
  const lines = stack.split("\n");
  const skip = FRAME_LINE.test(lines[0] ?? "") ? 0 : message.split("\n").length;
  return lines
    .slice(skip)
    .filter((line) => FRAME_LINE.test(line))
    .map(redactUrls)
    .join("\n");
}

function shortText(value: string): string {
  return redactUrls(value).slice(0, NAME_MAX_LENGTH);
}

export function describeUnhandledError(thrown: unknown): UnhandledErrorFields {
  try {
    if (typeof thrown === "string") {
      return { errorClass: "string", err: redactUrls(thrown) };
    }
    if (typeof thrown !== "object" || thrown === null) {
      return { errorClass: typeof thrown };
    }
    const { name, code, message, stack } = thrown as Record<string, unknown>;
    const errorClass =
      typeof name === "string" && name !== "" ? shortText(name) : shortText(thrown.constructor?.name ?? "object");
    const fields: UnhandledErrorFields = { errorClass };
    if (typeof code === "string" || typeof code === "number") fields.code = shortText(String(code));
    const text = typeof message === "string" ? message : "";
    if (errorClass !== PRISMA_VALIDATION_ERROR && typeof message === "string") {
      fields.err = redactUrls(message);
    }
    if (typeof stack === "string") fields.stack = callFrames(stack, text);
    return fields;
  } catch {
    // A getter or proxy of a thrown value must not turn the handler's answer
    // into a second failure.
    return { errorClass: "unknown" };
  }
}
