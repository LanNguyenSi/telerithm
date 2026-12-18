// What the central error handler may put into the log line of an unhandled
// error. The invariant: the line never carries argument values of a Prisma
// call, and of a URL written literally never more than its scheme and, when it
// is certain, its host. The handler in app.ts is the one place that enforces
// it, for every route.
//
// Why a message is not enough to scrub: a PrismaClientValidationError prints
// the complete call arguments (a subscription's webhook URL with its path and
// query, and every other value of the same call) into `message`, and V8 puts
// that message at the start of `stack` again. So for that class no message is
// logged at all, the stack is cut down to its call frames, and the URL cut is
// only the second layer for every other error.
//
// The URL cut does not try to find where a URL ends, because that cannot be
// told from text (an apostrophe, a quote or a space can be part of one). From
// the first `<scheme>://` on, nothing is logged but the scheme and the host,
// and the host only when it is certain; the rest of the text is dropped, so a
// message loses everything after its first URL. Limits: a URL that is escaped
// (`https:\/\/`) or percent-encoded is not recognised, and a message that was
// shortened after its stack was read can bring an old indented `at ...` line
// back as a frame (the header skip counts the lines of the current message).

// Classes whose message is never logged: a Prisma validation error prints the
// call arguments, and Express puts the raw path parameter (an invite token,
// say) into the message of a URIError.
const NO_MESSAGE_CLASSES = new Set(["PrismaClientValidationError", "URIError"]);

// Text longer than this is cut off before the URL cut looks at it, so the cost
// of a log line does not grow with a caller-chosen message or header.
const MAX_TEXT_LENGTH = 2000;

// A host is certain when it is dns-like or a bracketed IPv6 address, has an
// optional numeric port, and ends where a URL can only continue with a path,
// query, fragment or no more text (or where whitespace or a quote ends it).
const CERTAIN_HOST = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]+)?(?=$|[/?#\s"'`])/;
const NO_SCHEMES: ReadonlySet<string> = new Set();
// Call frames keep the location of file:// code.
const FRAME_SCHEMES: ReadonlySet<string> = new Set(["file"]);
// A V8 call frame: indented "at ...".
const FRAME_LINE = /^\s+at\s/;

export interface UnhandledErrorFields {
  errorClass: string;
  code?: string;
  err?: string;
  stack?: string;
}

function isSchemeChar(char: string): boolean {
  return /[A-Za-z0-9+.-]/.test(char);
}

// Index where the scheme in front of the "://" at `sep` starts, or -1 when no
// scheme (it begins with a letter) stands there. The walks of two separators
// never overlap, since ":" and "/" are not scheme characters.
function schemeStart(text: string, sep: number): number {
  let start = sep;
  while (start > 0 && isSchemeChar(text[start - 1])) start--;
  while (start < sep && !/[A-Za-z]/.test(text[start])) start++;
  return start < sep ? start : -1;
}

// Everything from the first `<scheme>://` on is replaced by the scheme and the
// host (or "[host]" when the host is not certain, or when a "@" later in the
// text could make it user info). Text before the scheme stays. Schemes in
// `keep` are left alone. Linear in the text, which is capped first.
function redactUrls(text: string, keep: ReadonlySet<string> = NO_SCHEMES): string {
  const capped = text.length > MAX_TEXT_LENGTH ? text.slice(0, MAX_TEXT_LENGTH) : text;
  let from = 0;
  for (;;) {
    const sep = capped.indexOf("://", from);
    if (sep < 0) return capped;
    from = sep + 3;
    const start = schemeStart(capped, sep);
    if (start < 0) continue;
    const scheme = capped.slice(start, sep);
    if (keep.has(scheme.toLowerCase())) continue;
    const rest = capped.slice(from);
    const host = rest.includes("@") ? undefined : CERTAIN_HOST.exec(rest)?.[0];
    return `${capped.slice(0, start)}${scheme}://${host ?? "[host]"}`;
  }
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
    .map((line) => redactUrls(line, FRAME_SCHEMES))
    .join("\n");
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
      typeof name === "string" && name !== ""
        ? redactUrls(name)
        : redactUrls(thrown.constructor?.name ?? "object");
    const fields: UnhandledErrorFields = { errorClass };
    if (typeof code === "string" || typeof code === "number") fields.code = redactUrls(String(code));
    const text = typeof message === "string" ? message : "";
    if (!NO_MESSAGE_CLASSES.has(errorClass) && typeof message === "string") {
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
