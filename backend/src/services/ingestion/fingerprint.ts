import { createHash } from "node:crypto";
import { replaceAllBounded } from "../replace-bounded.js";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX_RE = /\b0x[0-9a-f]+\b/gi;
const NUMBER_RE = /\b\d+\b/g;
const IP_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;
const TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[.\dZ+:-]*/g;
// Linear-time file:line matcher. The greedy run `[\w./-]+` stops at the first
// character outside its class, and `(?::\d+)?` then either matches there or
// matches empty, so a match attempt never fails and never backtracks into the
// run, and the global scan resumes after the run: each character is consumed
// by at most one attempt. The earlier form `[/\\][\w./-]+:\d+` failed and
// backtracked from every `/` inside a long run with no `:\d` after it, which
// is quadratic. The output is identical: `:` is not in the run class, so
// `:\d+` can only follow the end of the run, every start inside a run reaches
// that same end, and a match contains `:` exactly when the line number
// matched. Matches without a line number are the starts the old form
// rejected, so they are left in place. The loop copies text only for a match
// that carries a line number: a replacer callback or a capture group would
// allocate a record per path-like token, which costs over a gigabyte on a 10 MB
// message of short tokens such as `/a `.
function replaceFileLines(message: string): string {
  const re = /[/\\][\w./-]+(?::\d+)?/g;
  let out = "";
  let copied = 0;
  let match = re.exec(message);
  while (match !== null) {
    if (match[0].includes(":")) {
      out += message.slice(copied, match.index) + "<PATH>";
      copied = match.index + match[0].length;
    }
    match = re.exec(message);
  }
  return copied === 0 ? message : out + message.slice(copied);
}

// The number step is run through replaceAllBounded rather than a plain
// String.replace: a 10 MB message of "1 " carries 5 million `\b\d+\b` matches,
// and the per-match result chain a plain replace builds aborts the process under
// a bounded heap. The output is byte-identical, so every fingerprint and issue
// title is unchanged.
function replaceNumbers(message: string): string {
  return replaceAllBounded(message, NUMBER_RE, "<N>");
}

export function normalizeMessage(message: string): string {
  const beforePaths = message
    .replace(UUID_RE, "<UUID>")
    .replace(TIMESTAMP_RE, "<TS>")
    .replace(IP_RE, "<IP>")
    .replace(HEX_RE, "<HEX>");
  return replaceNumbers(replaceFileLines(beforePaths)).trim();
}

export function computeFingerprint(level: string, service: string, message: string): string {
  const normalized = normalizeMessage(message);
  const input = `${level}|${service}|${normalized}`;
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}
