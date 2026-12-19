// What the backend may put into the log line of an error. The invariant: no log
// line carries an own field of a top-level error object (headers, request data,
// a response body), nor argument values of a Prisma call, nor anything that
// follows a literal `://` in a message.
//
// The logger in logger.ts is the enforcing place: its `formatters.log` runs
// describeUnhandledError over every top-level error field of every line, in the
// root logger and in children, so every present and future log call gets it
// without editing each one. The central handler in app.ts uses the same helper
// for its "Unhandled error" line, and repositories/prisma.ts uses it for the
// Prisma error event (a plain object the logger cannot tell from an error).
// Limits of the logger's reach, not of this helper: an error nested deeper than
// one level, a message a caller builds itself before the call, and an error
// logged with no message (pino then uses the raw error text as the line's
// message) are not reduced here.
//
// Why a message is not enough to scrub: a PrismaClientValidationError prints
// the complete call arguments (a subscription's webhook URL with its path and
// query, and every other value of the same call) into `message`, and V8 puts
// that message at the start of `stack` again. So for that class no message is
// logged at all and the stack is cut down to its call frames. Express puts the
// raw path parameter (an invite token, say) into the message of a URIError, so
// that class logs no message either.
//
// Every other text (message, thrown string, code, class name) is cut at its
// first `://`: the scheme stays and a fixed marker follows, no host, no port,
// nothing after it. Where a URL ends or what a host is cannot be told from
// text, so nothing is looked at. The cap on the length comes after the cut, so
// it cannot hide a `://` from it, and both steps are linear. A call frame that
// holds a `://` other than as `file://` is dropped whole.
//
// Limits: a URL that is escaped (`https:\/\/`) or percent-encoded, or has a
// single slash, is not recognised and passes unchanged. A `file://` frame is
// logged as it is. The header skip counts the lines of the current message, so
// a stack whose header has another line count (a message changed after the
// stack was read, a line break in the class name, a message that is not a
// string) can bring an indented `at ...` line of the header back as a frame,
// or lose real frames. With an empty name the header is the message alone, and
// a first line that looks like a frame turns the skip off.

const NO_MESSAGE_CLASSES = new Set(["PrismaClientValidationError", "URIError"]);

const MAX_TEXT_LENGTH = 2000;
const CUT_MARKER = "[cut]";
// A V8 call frame: indented "at ...".
const FRAME_LINE = /^\s+at\s/;
// A `file://` location, unless it is the tail of another scheme.
const FILE_URL = /(?<![A-Za-z0-9+.-])file:\/\//g;

export interface UnhandledErrorFields {
  errorClass: string;
  code?: string;
  err?: string;
  stack?: string;
}

function cutText(text: string): string {
  const sep = text.indexOf("://");
  const cut = sep < 0 ? text : `${text.slice(0, sep + 3)}${CUT_MARKER}`;
  return cut.length > MAX_TEXT_LENGTH ? cut.slice(0, MAX_TEXT_LENGTH) : cut;
}

// V8 starts `stack` with the header "<name>: <message>", which is as many
// lines as the message has. Skip those, so a message that contains lines
// looking like frames does not come back, and keep only the frame lines
// without a `://` other than `file://`.
function callFrames(stack: string, message: string): string {
  const lines = stack.split("\n");
  const skip = FRAME_LINE.test(lines[0] ?? "") ? 0 : message.split("\n").length;
  return lines
    .slice(skip)
    .filter((line) => FRAME_LINE.test(line) && !line.replace(FILE_URL, "").includes("://"))
    .join("\n");
}

export function describeUnhandledError(thrown: unknown): UnhandledErrorFields {
  try {
    if (typeof thrown === "string") {
      return { errorClass: "string", err: cutText(thrown) };
    }
    if (typeof thrown !== "object" || thrown === null) {
      return { errorClass: typeof thrown };
    }
    const { name, code, message, stack } = thrown as Record<string, unknown>;
    const errorClass = cutText(
      typeof name === "string" && name !== "" ? name : (thrown.constructor?.name ?? "object"),
    );
    const fields: UnhandledErrorFields = { errorClass };
    if (typeof code === "string" || typeof code === "number") fields.code = cutText(String(code));
    if (!NO_MESSAGE_CLASSES.has(errorClass) && typeof message === "string") {
      fields.err = cutText(message);
    }
    if (typeof stack === "string") {
      fields.stack = callFrames(stack, typeof message === "string" ? message : "");
    }
    return fields;
  } catch {
    // A getter or proxy of a thrown value must not turn the handler's answer
    // into a second failure.
    return { errorClass: "unknown" };
  }
}
