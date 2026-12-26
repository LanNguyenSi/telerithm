# Architecture

Telerithm is a log analytics backend (Express + TypeScript) plus a Next.js 15 frontend. Logs are parsed at the edge, stored in ClickHouse for query speed, and surfaced through a REST API. Natural-language queries are translated to a structured plan by an OpenAI-compatible LLM, with a deterministic heuristic fallback when no key is configured.

## Repo layout

```
frontend/                 Next.js 15, server components, Tailwind CSS
backend/
  src/
    api/
      openapi.ts          OpenAPI 3 spec served at /openapi.json
      rest/router.ts      REST endpoints
    ingestion/            Single ingestion service, multi-format parser
    parser/               Format detection (JSON, syslog, plain), normalization
    services/
      ai/ai-service.ts    NLQ to filter plan (LLM + heuristic)
      query/              Query plan execution, pattern normalization
      alert/              Alert rules, incident lifecycle, alert-evaluation-worker.ts
      issue/              Error grouping
      ingestion/          Error fingerprinting (fingerprint.ts)
      streaming/          SSE live tail
      team/               Tenancy, sources, invites, RBAC
      notification/       Channels: webhook, msteams, email (log only); Slack lives in notification-dispatcher.ts
      subscription/       Notification subscriptions
      dashboard/          Overview dashboard
      log-view/           Saved views
    cache/                Redis dashboard cache
    config/               Environment variable parsing (Zod)
    metrics/              Prometheus registry
    validation/           Zod request schemas
    repositories/         ClickHouse + Prisma data access
  clickhouse/             logs table DDL (init.sql) and ClickHouse server config
  prisma/                 Postgres schema, its migrations (prisma/migrations) and demo seed
  scripts/migrate.sh      Applies the migrations at container start (prisma migrate deploy)
  tests/                  Vitest unit and integration tests
packages/sdk-js/          @telerithm/sdk client SDK
packages/cli/             stdin-to-ingest shipping script (logforge-pipe.sh)
deploy/                   Optional fluentd / vector ingestion sidecars
```

## Data flow

Two independent paths write and read the stores: the ingest path, triggered by each request, and the alert path, driven by a timer. In both diagrams, dashed edges are fire-and-forget calls or channels that send nothing.

The ingest path looks up the source in Postgres (the API key in `authenticateApiKey`, then the source id in `IngestionService.ingest`) and waits for it, writes each batch to ClickHouse and then triggers its side effects:

```mermaid
flowchart TD
  SRC["HTTP clients, SDK, shippers"] -->|"POST /api/v1/ingest/:sourceId[/raw] (X-API-Key)"| ING[IngestionService.ingest]
  ING -->|"resolve source (awaited)"| PG[(Postgres)]
  ING -->|raw strings only| PARSE[LogParser.parseRaw]
  ING -->|LogRepository.insert| CH[("ClickHouse logs")]
  ING -->|invalidate dashboard cache| REDIS[(Redis)]
  ING -->|"emit log:new"| STREAM[StreamingService]
  STREAM -->|"GET /api/v1/stream/logs"| SSE[SSE client]
  ING -.->|"error or fatal: trackErrors"| ISSUE[IssueService]
  ISSUE -->|"record issues (grouped, capped per team)"| PG
```

The alert path runs on its own timer and reads what the ingest path stored:

```mermaid
flowchart TD
  TIMER["AlertEvaluationWorker, every 60 s"] -->|"rules, windows, open incidents"| PG[(Postgres)]
  TIMER -->|count matching logs| CH[("ClickHouse logs")]
  TIMER -->|create OPEN incident| PG
  TIMER -.->|dispatch| DISP[NotificationDispatcher]
  DISP -->|subscriptions| PG
  DISP --> WH[Webhook]
  DISP --> SL[Slack]
  DISP --> MT[Microsoft Teams]
  DISP -.->|log only| EM[Email]
```

The Email branch only serves subscriptions that already exist: creating or switching to an `EMAIL` subscription is rejected until a mail transport exists. Alerting does not run on ingest: `AlertEvaluationWorker` polls every 60 seconds. Postgres also holds teams, users, sources, saved views and the other tenancy state; Redis is one of the three dependencies the `/api/v1/health` check pings, and the check keeps its cached result in process memory, not in Redis (see [docs/api.md](api.md), "Health check freshness").

## Ingestion pipeline

`POST /api/v1/ingest/:sourceId` is the main ingest entrypoint; `POST /api/v1/ingest/:sourceId/raw` takes a `text/plain` body, splits it into lines and passes them to the same `IngestionService.ingest` as raw strings (other content types get 415). The main route's body is a JSON object whose `logs` field holds an array, or the bare array itself, which is what Fluentd and Vector post ([api.md](api.md#ingest-request-bodies) has the details). Each entry is either:

- A structured `LogEntry` object (`timestamp`, `level`, `service`, `host`, `message`, `fields`).
- A raw string, parsed by `LogParser` based on `payload.format` or auto-detection.

The `IngestionService` (`backend/src/ingestion/ingestion-service.ts`) resolves the source by ID, looks up its team, normalises each entry (default timestamp, default level, default host), and writes the batch to ClickHouse via `LogRepository`. Between the batch cap and the write it applies the ingest time window in one pass over the accepted entries: an entry whose timestamp lies more than 24 hours ahead of or more than 30 days behind the batch's receive time is stored at that receive time (one value, read once for the whole batch, before anything is parsed) and keeps the instant it came with in `fields.original_timestamp` as an ISO string; a `fields.original_timestamp` the sender sent is kept as sent, and the caller's `fields` object is never written to. The pass runs before the insert, the `log:new` events and the issue tracking, so no batch reaches storage with a date ClickHouse cannot read or hold and one batch spans at most 31 days of partitions. `LogParser` feeds it with only valid instants, so the window never re-reads a rejected stamp: an RFC 3164 line names no year, so it is read as UTC with the receive time's current UTC year, with the previous year when that reading would come more than 24 hours in the future, or with the next year when the reading with the next year still lies at most 24 hours ahead; and a JSON string, RFC 5424 or RFC 3164 timestamp that is no date is read as that same receive time, with the raw text kept (cut to 100 characters, then made free of any lone surrogate left by the cut) in `fields.original_timestamp` rather than handed on as the entry's timestamp. After the insert, it invalidates the team's cached dashboard overview (started without awaiting it, its failure only logged) and makes one detached `IssueService.trackErrors` call for the batch's error and fatal entries, without waiting for it; `IssueService` groups the batch by fingerprint and bounds the database work per batch (one read of the known fingerprints and one bounded count for a team already at the cap), counting repeats of one message together and creating a row only for a new fingerprint while the team is under `ISSUES_MAX_PER_TEAM`. The same per-entry pass that bounds the time window also cuts each accepted entry's `service` and `host` to 200 characters (never between the halves of a surrogate pair) before the entry is stored, emitted or tracked, and the issue title is cut by the same rule, so an entry whose `service` was longer groups as a new fingerprint from the cut onwards. A team owns at most `ISSUES_MAX_PER_TEAM` issues (default 10000, see [configuration.md](configuration.md)): the occurrence of a known fingerprint is always counted and updated (the issue becomes `ONGOING` again unless it is `IGNORED`, which keeps its status and only gains count and last occurrence), while at the cap a new fingerprint creates nothing and the batch logs one warning carrying the team id and that count only; counting and creating are two steps, so concurrent batches can exceed the cap by the batches in flight. `IssueService.deleteStale` deletes issues whose `lastSeen` is older than 30 days and that are neither assigned nor `IGNORED` (both exceptions are conditions of the one delete's `where`); the `IssueExpiryWorker` (`backend/src/services/issue/issue-expiry-worker.ts`, built and started by `server.ts`) runs it 60 seconds after the start and then every hour and is stopped on shutdown, so a failing run only costs that run. Both ingest routes share one error answer with four outcomes: `413` over the batch cap, `404` for a source id that resolves to no row, `400` (no `Retry-After`) when ClickHouse rejects the batch content, which must not be resent unchanged, and `503` for every other failure: a temporary storage failure (Postgres or ClickHouse or their drivers, on the API-key lookup or during the ingest) answered with a `Retry-After` header and a fixed text, the real error logged server-side only, so a shipper such as Fluentd sends the batch again (see [api.md](api.md#ingest-request-bodies)). A cache-invalidation failure after the insert never fails the request: the rows are already stored, so failing there would make the shipper resend logs it already has.

Source types are defined in `backend/src/types/domain.ts`:

```ts
export type SourceType =
  | "HTTP"
  | "SYSLOG_UDP"
  | "SYSLOG_TCP"
  | "FILEBEAT"
  | "DOCKER"
  | "CLOUDWATCH";
```

The source type is a label stored on the source; it does not change how logs arrive. `deploy/fluentd` and `deploy/vector` ship reference forwarder configs (plus `deploy/docker-compose.logging.yml` to run the sidecar) that collect Docker container logs and post them to the HTTP endpoint. Syslog, Filebeat and CloudWatch need a forwarder you configure yourself that posts batches in the `logs` envelope or as a bare array; see [configuration.md](configuration.md#ingestion-sources).

## NLQ pipeline

The natural-language query path is the central AI integration. `POST /api/v1/query/natural` forwards to `QueryService.explainNaturalQuery`, which delegates to `AIService.translateQuery` (`backend/src/services/ai/ai-service.ts`).

```
NL query ──► AIService.translateQuery
                │
                ├─ if OPENAI_API_KEY set:
                │     OpenAI SDK ──► chat.completions.create
                │       (json_object response_format,
                │        temperature 0.1, retry 2x with backoff)
                │     ──► Zod-validated structured plan
                │
                └─ else:
                      heuristic translator
                      (regex level/service detection,
                       stopword-filtered text terms)

returns NLQTranslation:
  { explanation, filtersApplied[], inferredTimeRange?, textTerms[], warnings[] }
```

Key design choices:

- **OpenAI SDK, not OpenAI cloud.** `OPENAI_BASE_URL` lets you point at any OpenAI-compatible server (Ollama, llama.cpp, vLLM). See [LOCAL_LLM.md](../LOCAL_LLM.md).
- **No SQL generation.** The LLM produces a structured filter plan, not SQL. The query layer compiles it. This keeps the LLM blast radius small (no injection, no schema leakage) and lets the frontend show editable filter chips.
- **Facet hints, not free text.** When a log search runs with `queryType: "natural"`, known service, host and level values from the current scope are passed to the LLM as ground truth, and unknown values go into `textTerms` instead of becoming bogus filters. In the prompt itself these values are bounded data: per facet, only values of at most 64 characters made of letters, digits, space and `. _ : / @ -` are shown, the first 20 of them as one JSON array labeled as data collected from log rows rather than instructions (`(none)` when nothing is left); a name outside that rule is not offered to the model at all, so look for it in a structured search with a service or host filter. The check of generated filters keeps using all values. `POST /query/natural` translates without these hints.
- **Bounded time ranges.** Before a natural search runs, the time range it uses (the AI proposal or the request range) must parse at both ends with the start not after the end and a year within 0000 to 9999, otherwise the request's own range is used, and it spans at most `MAX_LOOKBACK_MS`: when its end is after the current time and its start is not, the end becomes the current time first, and only a range still longer than the cap then starts `MAX_LOOKBACK_MS` before its end, so a range inside the cap (a "today" until midnight) is never changed and a range starting in the future keeps its end. The rule applies to the relaxed retry too, so a range proposed by the language model can never widen a search past the configured lookback.
- **Retry + fallback.** Transient errors (timeout, 429, 5xx) retry with exponential backoff. After exhaustion, or immediately for any other LLM error, the heuristic translator runs so the UI still gets a usable plan.
- **Schema-validated.** The LLM response is validated with Zod (`nlqResponseSchema`). Validation failures count as parse errors and trigger fallback.

## Storage

- **ClickHouse** holds log rows. Append-only, columnar, partitioned by day. Search and histogram queries hit ClickHouse directly. Log rows expire after 30 days through the table TTL in `backend/clickhouse/init.sql`. That file only runs on an empty ClickHouse data directory; change the TTL on a running instance with `ALTER TABLE logs MODIFY TTL toDateTime(timestamp) + INTERVAL <n> DAY`. The per-source `retentionDays` value is stored but not enforced.
- **Postgres** holds tenancy state: teams, users, sources, alert rules, incidents, saved views, invites, escalation policies (schema only, see Alerting). Managed by Prisma.
- **Redis** caches dashboard-overview summaries (`CacheService`, invalidated on ingest) and is one of the three dependencies the `/api/v1/health` check pings; the check keeps its cached result in process memory, not in Redis (Redis health must not depend on Redis; see [docs/api.md](api.md), "Health check freshness"). It does not hold SSE subscriber state: `StreamingService` is an in-process `EventEmitter`, so subscriber state does not survive past a single backend process.

## Alerting

`AlertEvaluationWorker` runs inside the backend process: once at startup, then every 60 seconds (one evaluation loop per backend process). It loads the enabled rules, counts matching log rows in ClickHouse for each, and on threshold breach creates an `Incident` and dispatches notifications via `NotificationDispatcher`. Rules are read from Postgres; the API can list, create, edit, delete, mute and unmute them, and the Alerts page offers create, edit, an enabled toggle and delete for roles that may write (a VIEWER sees the list only). `condition` is one of `GREATER_THAN`, `LESS_THAN`, `EQUALS` or `CHANGES_BY`, and `query` is the substring that is counted; `ANOMALY_DETECTED` is rejected with 400, and so is a `queryType` other than the default on create; an update ignores `queryType`. The demo seed still inserts one example rule. Maintenance windows suppress rule evaluation entirely (no incidents, no notifications). `POST /api/v1/subscriptions/:id/test` is the exception: it dispatches a synthetic test notification straight through `NotificationDispatcher` without checking maintenance windows at all, so an operator can verify a channel is wired up even while a window is active. Escalation policies are planned: the `EscalationPolicy`/`EscalationStep` schema ships, but nothing evaluates or advances the steps yet; the worker fires notifications once per incident.

How a rule is evaluated:

- The rule `query` is not a query language: it is a case-insensitive substring match on the log message (`message ILIKE '%<query>%'`) within the rule window (`windowMinutes`). The rule's `queryType` is ignored.
- Evaluated conditions are `GREATER_THAN`, `LESS_THAN`, `EQUALS`, and `CHANGES_BY` (the absolute difference to the previous window of the same length). `ANOMALY_DETECTED` is a reserved value in the schema with no detector behind it: the worker skips such a rule before it counts anything and logs one warning per rule and process, so it never fires.
- Muted rules (`muteUntil` in the future) and teams inside an active maintenance window are skipped.
- Deduplication checks only for an `OPEN` incident of the rule. A rule that is still breached after its incident was acknowledged or resolved opens a new incident on the next run.
- New incidents always get severity `MEDIUM`.

Incidents move between three states. The acknowledge, resolve and reopen actions (`POST /api/v1/alerts/incidents/:id/acknowledge`, `/resolve`, `/reopen`) check the current state first: acknowledge applies to `OPEN`, resolve to `OPEN` or `ACKNOWLEDGED`, reopen to `RESOLVED` or `ACKNOWLEDGED`. Any other combination answers 409 and writes nothing; an accepted action writes an `IncidentEvent` to the timeline. The state diagram shows the transitions.

```mermaid
stateDiagram-v2
  [*] --> OPEN: rule breached and no OPEN incident for the rule
  OPEN --> ACKNOWLEDGED: acknowledge
  OPEN --> RESOLVED: resolve
  ACKNOWLEDGED --> RESOLVED: resolve
  ACKNOWLEDGED --> OPEN: reopen
  RESOLVED --> OPEN: reopen
  note right of ACKNOWLEDGED
    Every other action is rejected with 409.
    The worker deduplicates only against OPEN incidents,
    so a rule still breached after acknowledge or resolve
    opens a new incident.
  end note
```

## Rate limiting

Every request first passes through a global limiter mounted in `backend/src/app.ts` (200 requests / minute per client IP, before routing), then, for a few route groups, a second and stricter one defined in `backend/src/api/rest/router.ts`. Nothing is exempt from the global limiter: it also covers `GET /metrics`, `GET /api/v1/health` (including the Docker healthcheck's poll of that route every 30s, see `docker-compose.prod.yml`), and `GET /openapi.json`. See [docs/api.md](api.md) for the full limit table and env vars.

Every limiter is an in-memory, per-process counter (`express-rate-limit`'s default `MemoryStore`), not Redis-backed, even though `ioredis` is a dependency and connects at startup (see Storage above): `rate-limit-redis` is not a dependency, the pre-existing global/ingest/auth limiters were already in-memory, and this deployment runs a single backend replica, so a shared store would add a dependency without changing behavior today. That's correct for the current single-instance deployment, but each instance would track its own counters if the backend were ever run behind a load balancer with more than one replica, effectively multiplying the limit by the instance count.

## Streaming

`/api/v1/stream/logs` is an SSE endpoint. The `IngestionService` emits events on accepted batches; `StreamingService` filters per subscriber by team, the `sourceId`, `service`, `host` and `level` query parameters (exact match), plus `query`, a case-insensitive substring match on message, service and host, then writes server-sent events to the connected client. Every 15 seconds it sends a `ping` event, and before each one it re-checks the caller's session (by token for a header-authenticated stream, by session id for one opened with a one-time `?ticket=` from `POST /stream/ticket`), user status and team membership; it closes the stream instead when the check fails (a database error during the check does not close it). One connection holds at most 4 MiB of unsent data plus one event: further events are dropped and reported with a `dropped` event, and a reader that takes nothing for a full heartbeat interval while above the limit is disconnected (see "Live tail slow readers" in [api.md](api.md)).
