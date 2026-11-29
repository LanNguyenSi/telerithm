const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/g;
const QUOTED_RE = /"[^"]*"|'[^']*'/g;
const HEX_RE = /\b0x[0-9a-f]+\b/gi;
// Linear replacement for the old /\b[a-zA-Z_][a-zA-Z0-9_-]*\d+[a-zA-Z0-9_-]*\b/g.
// The run regex never backtracks (nothing follows the starred class), so every
// character is consumed once, and the replacer is a linear scan, so the whole
// step is linear on any input (the old regex was quadratic: after each "-" the
// next letter was a \b start, and each start's greedy runs reached the end of
// the class run and backtracked to place \d+, failing when the run had none).
// The output is identical to the old regex: a match of the old regex can only
// start where this one starts (the same \b and first character class), and
// inside one run of class characters it either matches from the first start to
// the run's last word character - exactly what the replacer collapses to
// "<ID>" - or fails at every start of a digit-less run, which the replacer
// leaves as-is. A trailing "-" is not a word character: it ended the old match
// and starts nothing new, so the replacer keeps the run's trailing dashes
// outside the "<ID>" (a loop, not /-+$/, which backtracks quadratically on
// long dash runs).
const ID_RUN_RE = /\b[a-zA-Z_][a-zA-Z0-9_-]*/g;
const NUMBER_RE = /\b\d+\b/g;
const SPACE_RE = /\s+/g;

function replaceIdRun(match: string): string {
  if (!/\d/.test(match)) return match;
  let end = match.length;
  while (end > 0 && match.charCodeAt(end - 1) === 45) end--;
  return "<ID>" + match.slice(end);
}

export function normalizePatternMessage(message: string): string {
  return message
    .replace(UUID_RE, "<UUID>")
    .replace(TIMESTAMP_RE, "<TS>")
    .replace(QUOTED_RE, "<QUOTED>")
    .replace(HEX_RE, "<HEX>")
    .replace(ID_RUN_RE, replaceIdRun)
    .replace(NUMBER_RE, "<N>")
    .replace(SPACE_RE, " ")
    .trim()
    .toLowerCase();
}

export function patternSignatureSqlExpression(column = "message"): string {
  return [
    `replaceRegexpAll(`,
    `replaceRegexpAll(`,
    `replaceRegexpAll(`,
    `replaceRegexpAll(`,
    `replaceRegexpAll(`,
    `replaceRegexpAll(`,
    `lowerUTF8(${column}),`,
    `'(?i)\\\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\\\b',`,
    `'<uuid>'),`,
    `'\\\\b\\\\d{4}-\\\\d{2}-\\\\d{2}[t ]\\\\d{2}:\\\\d{2}:\\\\d{2}(?:[.,]\\\\d+)?(?:z|[+-]\\\\d{2}:\\\\d{2})?\\\\b',`,
    `'<ts>'),`,
    `'"[^"]*"|''[^'']*''',`,
    `'<quoted>'),`,
    `'(?i)\\\\b0x[0-9a-f]+\\\\b',`,
    `'<hex>'),`,
    `'\\\\b[a-zA-Z_][a-zA-Z0-9_-]*\\\\d+[a-zA-Z0-9_-]*\\\\b',`,
    `'<id>'),`,
    `'\\\\b\\\\d+\\\\b',`,
    `'<n>')`,
  ].join("");
}
