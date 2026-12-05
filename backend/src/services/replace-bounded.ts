// Bounded replacement of every match of a global, constant-token regular
// expression. String.prototype.replace builds its result one match at a time,
// so a message with millions of short matches (a 10 MB message of "1 " carries
// 5 million `\b\d+\b` matches) makes the result a chain of one string node per
// match, which no garbage collector can shorten while the call is running and
// which aborts the process under a bounded heap. This loop appends the text
// between two matches and the replacement token to a piece array, joins the
// pieces into a chunk after a few thousand matches so only that many pieces are
// ever live at once, and joins the chunks at the end. The output is
// byte-identical to `text.replace(re, token)` for global regular expressions
// that cannot match the empty string, provided the token holds no "$" (a "$" is
// a replacement pattern in `String.replace`, and every caller here passes a
// plain token such as "<N>"). Both conditions on the expression are enforced: a
// non-global expression throws, because `exec` on one restarts at index 0
// forever, and a zero-length match throws, because `exec` leaves `lastIndex`
// there and a next match at the same position repeats forever (an empty match
// at index 0 would additionally be dropped by the no-match return below). Its
// lastIndex is reset before and after the scan.
const CHUNK_AT = 4096;

export function replaceAllBounded(text: string, re: RegExp, token: string): string {
  if (!re.global) {
    throw new TypeError("replaceAllBounded needs a global regular expression");
  }
  re.lastIndex = 0;
  const chunks: string[] = [];
  let pieces: string[] = [];
  let copied = 0;
  let sinceFlush = 0;
  let match = re.exec(text);
  while (match !== null) {
    if (match[0].length === 0) {
      throw new TypeError("replaceAllBounded needs a regular expression that cannot match the empty string");
    }
    pieces.push(text.slice(copied, match.index), token);
    copied = match.index + match[0].length;
    if (++sinceFlush >= CHUNK_AT) {
      chunks.push(pieces.join(""));
      pieces = [];
      sinceFlush = 0;
    }
    match = re.exec(text);
  }
  if (chunks.length === 0 && copied === 0) return text;
  pieces.push(text.slice(copied));
  chunks.push(pieces.join(""));
  re.lastIndex = 0;
  return chunks.join("");
}
