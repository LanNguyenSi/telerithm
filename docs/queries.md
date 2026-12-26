# Queries

Telerithm has two query surfaces: a structured `POST /api/v1/logs/search` for filter-based searches, and `POST /api/v1/query/natural` for plain-language questions translated to a structured plan by the AI service.

This page focuses on the natural-language path: how queries are translated, what the plan looks like, and which patterns work well in practice.

## How translation works

The NLQ pipeline (see [architecture.md](architecture.md#nlq-pipeline)) takes a free-text query and produces a `NLQTranslation`. When a log search runs with `queryType: "natural"`, the known service, host and level values of the current scope are passed along as facet hints; `POST /api/v1/query/natural` translates without them, so the facet-hint matching described below applies only to that search path:

```ts
type NLQTranslation = {
  explanation: string;
  filtersApplied: Array<{
    field: string;                                      // level, service, host, message, sourceId, env, region, status_code, route
    operator: "eq" | "neq" | "gt" | "lt" | "contains";
    value: string | number;
  }>;
  inferredTimeRange?: { startTime: string; endTime: string };  // ISO 8601; the model's raw proposal, bounded only when a search runs (see below)
  textTerms?: string[];
  warnings?: string[];
};
```

Two bounds apply when a `queryType: "natural"` search uses the plan. The prompt the model sees lists each facet's known values as a JSON array limited to values of at most 64 characters made of letters, digits, space and `. _ : / @ -`, the first 20 of them, named as data collected from log rows rather than instructions (`(none)` when no value is left); a name outside that rule is never offered to the model, so look for it in a structured search with a service or host filter (a natural search uses the model's filters, not the ones of the request). The check of AI-generated filters keeps using all known values, not this prompt view. And the time range the search runs at (the AI proposal or the request range) must parse at both ends with start not after end and a year within 0000 to 9999, otherwise the request's own range is used; it spans at most `MAX_LOOKBACK_MS`. A longer range is shortened: when its end is after the current time and its start is not, the end becomes the current time first, and a range still longer than the cap then starts `MAX_LOOKBACK_MS` before that end; a range inside the cap is never changed. The answer keeps `inferredTimeRange` as the model proposed it: only the log search is bounded, on the planned search and the relaxed retry alike. See [configuration.md](configuration.md).

The frontend renders this as editable chips: you see what the AI inferred, and you can drop, edit, or add filters before running the search.

## Calling the endpoint

`$TOKEN` below is the `sess_` session token from `POST /api/v1/auth/login`. It goes to curl through a config on a file descriptor (bash: `printf` is a builtin) instead of a `-H` argument, so it never sits in curl's argv, which any local process can read through `ps` or `/proc/<pid>/cmdline` (the same rule as in [scripts/README.md](../scripts/README.md#configuration-options)).

```bash
curl -X POST http://localhost:4000/api/v1/query/natural \
  --config <(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN") \
  -H "Content-Type: application/json" \
  -d '{"teamId":"team_abc","query":"payment errors in the last hour"}'
```

Response:

```json
{
  "explanation": "Filtered to service=payment and level=error over the last hour.",
  "filtersApplied": [
    { "field": "level",   "operator": "eq",       "value": "error"   },
    { "field": "service", "operator": "contains", "value": "payment" }
  ],
  "inferredTimeRange": {
    "startTime": "2026-04-28T09:14:00Z",
    "endTime":   "2026-04-28T10:14:00Z"
  },
  "textTerms": ["payment", "errors"],
  "warnings": []
}
```

## Example queries

These all translate cleanly with the LLM path. The heuristic fallback handles the simpler cases (level + service intent, basic field matches) but loses nuance on multi-clause queries; only the LLM path emits `inferredTimeRange`.

### By level

```
show me errors from the last hour
warnings only, today
critical incidents in the last 15 minutes
```

The translator emits `{ field: "level", operator: "eq", value: "error" }` and an `inferredTimeRange`.

### By service

```
billing service errors
auth-gateway warnings overnight
all logs from the payment service
```

Service intent maps to `{ field: "service", operator: "contains", value: "<name>" }`. If the candidate service isn't in the facet hints, it falls into `textTerms` instead of becoming a bogus filter.

### By field value

```
status_code 502 in checkout
route /api/orders with status above 499
host appserver-3 errors today
```

Numeric thresholds map to `gt` / `lt` operators (`status_code > 499` becomes `{ field: "status_code", operator: "gt", value: 499 }`).

### By full-text content

```
payment authorization failed
connection reset by peer
out of memory
```

Plain phrases become `textTerms` searched against the `message` field. The translator also expands common variants (fail / failed / failure / failures / failing).

### Combined

```
payment service errors with status_code 502 in the last hour
auth-gateway warnings about token expiration today
billing critical incidents from us-east-1 in the last 15 minutes
```

The AI plans a multi-filter query plus inferred time range plus residual text terms.

## Prompt patterns that work

Treat the system prompt as a contract; the user query is everything you'd write into a search box. The translator is tuned for:

- **Time anchors.** "last hour", "today", "yesterday", "in the last 15 minutes", "overnight" produce an `inferredTimeRange` on the LLM path. The heuristic fallback ignores time anchors. Whatever range a natural search finally runs at is clamped to `MAX_LOOKBACK_MS` first (see "How translation works").
- **Level keywords.** "error", "errors", "warn", "warning", "critical" map to `level` filters.
- **Service intent.** "from <name>", "<name> service", or a bare service name match to the facet hints produce a `service` `contains` filter.
- **Field comparisons.** "status_code 502", "above 499", "below 100" produce numeric `eq` / `gt` / `lt` filters.
- **Free text.** Anything not classified above lands in `textTerms` for full-text search against `message`.

## Patterns that don't work (yet)

- **Aggregations.** "count errors by service" is not part of the structured plan, the NLQ endpoint is a search planner, not a SQL generator. Use `/logs/search` and the histogram view for counts.
- **Multi-source joins.** "errors in service A that correlate with warnings in service B" returns a single filter set, no temporal correlation.
- **Pagination intent.** "show me the next 100" doesn't carry over from a previous call, the endpoint is stateless per call.

## Heuristic fallback

When `OPENAI_API_KEY` is unset, or when the LLM call fails (immediately for auth, request and response-validation errors; after up to three attempts for timeouts, 429 and 5xx), `AIService.translateQueryHeuristicPublic` runs instead. It uses regex-based level and service detection plus stop-word-filtered text terms, and the response always includes:

```json
{ "warnings": ["AI fallback mode active: heuristic interpretation was used."] }
```

The UI uses this flag to badge the result so users know they're not seeing the LLM's interpretation.

## Async query jobs

Facet, histogram and pattern requests (`POST /api/v1/logs/facets`, `/logs/histogram`, `/logs/patterns`) that exceed `MAX_SYNC_RUNTIME_MS` (default 1500 ms, see [configuration.md](configuration.md)), or that set `"async": true`, return `202` with `{ "requestId": "...", "partial": true, "cached": false, "status": "pending" }`. Log search itself always answers synchronously. Poll for the result:

```bash
curl "http://localhost:4000/api/v1/query/jobs/<requestId>" \
  --config <(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN")
```

The response is `{ requestId, status, data, error }`. `status` is `pending`, `completed` or `failed`; once completed, the result is in `data`. Jobs live in the backend process memory and are lost on restart. The number of facet, histogram and pattern queries in flight, pending jobs and plain requests still inside the sync budget, is capped per team and per process (`ASYNC_JOBS_MAX_INFLIGHT_PER_TEAM`, `ASYNC_JOBS_MAX_INFLIGHT`): a request beyond the cap starts no query and answers `429` with a `Retry-After` header, see [api.md](api.md#async-query-job-cap).

## Domain stop words

The translator strips common log-domain noise words (e.g. "log", "logs", "show", "me", "all", "the") before extracting text terms, so they don't pollute the search. The base list is `DOMAIN_STOPWORDS` in `backend/src/constants/nlq.ts`; the heuristic fallback adds a handful more, temporal and structural words ("from", "last", "hour", "hours", "service", "count", "with"), in `AIService.translateQueryHeuristicPublic` (`backend/src/services/ai/ai-service.ts`), so on that path the words actually stripped are the union of the two.

## Tuning

For a self-hosted install with low query volume, a hosted model such as the default `openai/gpt-oss-120b` on Groq or `gpt-4o-mini` on OpenAI, or a 4B-7B local model, produces good plans. Larger models help on multi-clause queries with implicit time anchors. The `OPENAI_MODEL` env var picks the model, see [configuration.md](configuration.md#ai-provider-configuration).
