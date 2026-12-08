/**
 * Upper bound of the `limit` a log search request may ask for. The request
 * schema enforces it for every caller, and the `MAX_PAGE_SIZE` setting can lower
 * the effective maximum but never raise it above this value.
 */
export const SEARCH_LIMIT_CEILING = 500;

/**
 * Upper bound of the log search result window: `offset` (or the offset a
 * `pageToken` decodes to) plus `limit` may not exceed this. The search UI
 * pages through results with `nextPageToken` at most 500 rows per page, so
 * 10000 rows is 20 full pages; past that a person narrows the time range or
 * the query rather than paging, and every further page would make ClickHouse
 * read and discard `offset` filtered rows just to answer it. The same order
 * as the common search-engine default result window. The repository emits no
 * `nextPageToken` past the window, so the paged UI never asks for a page the
 * API refuses; a hand-built `offset` or `pageToken` past it answers 400.
 */
export const SEARCH_RESULT_WINDOW = 10000;

/**
 * Upper bound, in characters, of the free-text search input: the `query` of a
 * log search (and of the scope schemas that extend it) and the `query` of a
 * natural-language request. It is a free-text box typed by a person; the alert
 * rule `query`, the closest authored-input comparison, stops at 1000.
 */
export const SEARCH_QUERY_MAX_LENGTH = 2000;

/**
 * Upper bound of the `filters` array of a search request or of the equivalent
 * filter-shaped lists of a saved-view definition. The UI sends up to three form
 * filters plus one row per clicked facet or exclusion.
 */
export const SEARCH_FILTERS_MAX = 100;

/** Upper bound, in characters, of a filter `field` (a facet field or attribute key). */
export const SEARCH_FILTER_FIELD_MAX_LENGTH = 200;

/**
 * Upper bound, in characters, of the string branch of a filter `value` (a facet
 * value or typed text). The number branch is not length-limited.
 */
export const SEARCH_FILTER_VALUE_MAX_LENGTH = 2000;

/**
 * Upper bound of the distinct search tokens one query may contribute to the
 * tokenized text condition. Every token expands to one or more ILIKE variant
 * groups, so this bounds the number of query parameters and OR'ed conditions of
 * the generated ClickHouse SQL whatever the request's total length is.
 */
export const SEARCH_QUERY_MAX_TOKENS = 64;

/**
 * The token list a search `query` expands into: split on whitespace, lowercased,
 * stripped to `[a-z0-9_-]`, tokens of one character or less dropped, duplicates
 * collapsed in first-occurrence order. Both the route-level cap (which answers
 * 400 past SEARCH_QUERY_MAX_TOKENS) and the repository's condition builder use
 * this one tokenizer, so the count the route rejects is exactly the count the
 * repository would execute.
 */
export function searchQueryTokens(query: string): string[] {
  const tokens = new Set<string>();
  for (const raw of query.split(/\s+/)) {
    const token = raw
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")
      .trim();
    if (token.length > 1) {
      tokens.add(token);
    }
  }
  return [...tokens];
}

/**
 * The offset a log search runs at: a valid `pageToken` (base64url JSON with a
 * non-negative numeric `offset`) wins over the numeric `offset`, and a token
 * that does not decode falls back to it. One home for the rule: the
 * repository runs the query at this offset, and the route-level
 * result-window check (`enforceSearchLimits` in `api/rest/router.ts`) is
 * applied to the same value, so a crafted `pageToken` cannot skip the cap.
 */
export function resolveSearchOffset(query: { offset?: number; pageToken?: string }): number {
  if (!query.pageToken) {
    return query.offset ?? 0;
  }
  try {
    const parsed = JSON.parse(Buffer.from(query.pageToken, "base64url").toString("utf8")) as {
      offset?: number;
    };
    if (typeof parsed.offset === "number" && parsed.offset >= 0) {
      return parsed.offset;
    }
  } catch {
    /* ignore invalid token and fallback */
  }
  return query.offset ?? 0;
}
