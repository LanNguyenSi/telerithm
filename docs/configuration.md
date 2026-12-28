# Configuration

All configuration is environment-driven. The backend validates its env vars on startup with Zod (`backend/src/config/index.ts`); a missing or malformed value crashes the process with a precise error. `SEED_DEMO_DATA`, `SEED_DEMO_PASSWORD`, `WEBHOOK_HOST_ALLOWLIST` and `WEBHOOK_NAT64_ADDITIONAL_PREFIXES` are the exceptions: they are read directly where they are used and are not checked at startup.

## Backend env vars

| Variable             | Default                       | Description                                                                         |
| -------------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| `PORT`               | `4000`                        | API server port                                                                     |
| `HOST`               | `127.0.0.1`                   | API bind host                                                                       |
| `NODE_ENV`           | `development`                 | `development`, `production`, `test`                                                 |
| `DATABASE_URL`       | _required_                    | PostgreSQL connection string                                                        |
| `CLICKHOUSE_URL`     | _required_                    | ClickHouse HTTP endpoint                                                            |
| `REDIS_URL`          | `redis://localhost:6379`      | Redis connection string                                                             |
| `LOG_LEVEL`          | `info`                        | `fatal`, `error`, `warn`, `info`, `debug`, `trace`                                  |
| `CORS_ORIGINS`       | `http://localhost:3000`       | Comma-separated allowed origins. Ignored when `NODE_ENV=development`: the backend then accepts any origin with credentials |
| `MULTI_TENANT`       | `false`                       | `true`: users create teams. `false`: single-team mode                               |
| `REGISTRATION_MODE`  | `approval`                    | `open`, `invite-only`, `approval`                                                   |
| `ADMIN_EMAIL`        | unset                         | Email of the instance admin. The account registered with this address becomes active and gets the global `ADMIN` role even under `approval` or `invite-only`; without it, nobody can approve accounts in those modes. Addresses are not verified, so register this account yourself right after the first start |
| `OPENAI_API_KEY`     | unset                         | Enables LLM-backed NLQ. If unset, heuristic fallback is used                        |
| `OPENAI_BASE_URL`    | unset                         | OpenAI-compatible endpoint (Ollama, llama.cpp, vLLM). Defaults to OpenAI cloud. `docker-compose.traefik.yml` hardcodes it to Groq |
| `OPENAI_MODEL`       | `openai/gpt-oss-120b`         | Model name passed to the chat completions API                                       |
| `OPENAI_TIMEOUT_MS`  | `10000`                       | Per-call timeout in ms                                                              |
| `MAX_LOOKBACK_MS`    | `604800000` (7 days)          | Hard cap on query time range. A `queryType: "natural"` search applies it to the range finally used, whatever proposed it (the AI proposal or the request itself). A longer range is shortened: when its end is after the current time and its start is not, the end becomes the current time first, and a range still longer than the cap then starts `MAX_LOOKBACK_MS` before that end; a range inside the cap is never changed, even one ending in the future. A range whose ends do not parse, whose year is outside 0000 to 9999 or whose start is after its end falls back to the request's own range, bounded the same way. See [queries.md](queries.md) |
| `MAX_PAGE_SIZE`      | `500`                         | Max page size for log search. Accepted range 50 to 500: the request schema caps `limit` at 500, so this setting can only lower the maximum. A value above 500 is clamped to 500 and logged as one startup warning; a non-numeric value or one below 50 fails startup |
| `MAX_SYNC_RUNTIME_MS`| `1500`                        | Max wall time for facet, histogram and pattern requests before they return 202 and continue as a job |
| `ASYNC_JOBS_MAX_INFLIGHT_PER_TEAM` | `20`                | Max facet, histogram and pattern queries in flight per team (pending async jobs plus plain requests still inside `MAX_SYNC_RUNTIME_MS`), counted in each backend process separately. At the limit a request answers `429` with `Retry-After: 5` before it starts a query. Keep it above 3, the queries one search screen load starts. A value below 1 or a non-numeric value fails startup, an empty value included |
| `ASYNC_JOBS_MAX_INFLIGHT` | `100`                       | Max facet, histogram and pattern queries in flight across all teams in one backend process. At the limit the same `429` answers. A value below 1 or a non-numeric value fails startup, an empty value included. At the defaults five teams each at the per-team cap fill the process cap. See [api.md](api.md) ("Async query job cap") |
| `MAX_STREAMS_PER_USER` | `5`                          | Max open live tail streams (`GET /stream/logs`) per user, counted in each backend process separately: with several backend replicas the effective cap is this value times the replicas. The next stream answers `429`. A value below 1 or a non-numeric value fails startup, an empty value included |
| `SEED_DEMO_DATA`     | unset                         | Set to `true` to create the demo data (demo admin user, team, source); unset or any other value skips it, in every environment. The compose files in this repository pass neither this nor `SEED_DEMO_PASSWORD` to the backend, so opting in needs an explicit `environment` entry on the backend service |
| `SEED_DEMO_PASSWORD` | unset (a random password is generated) | Password of the demo admin `demo@telerithm.dev`, read only when `SEED_DEMO_DATA=true`. Unset or empty: the seed generates a random password (144 bits) and prints it once, in one line, when it creates the user, so it appears in the backend container log: treat that log accordingly. The seed never replaces a generated password and the product has no password change, so choose the password by setting this variable before the first start; to get rid of the account, unset `SEED_DEMO_DATA` and disable the user with an administrator's bearer token (`PUT /api/v1/admin/users/:id` with `{"disabled": true}`); the web interface has no control for it. A value is refused (the seed fails and the container stops) when it has fewer than 6 characters (the login minimum) or more than 72 bytes (bcrypt would cut it), and when it is the old public password `demo123`; the value itself is never printed. An existing demo user whose password is still the old public `demo123` gets a warning and no change without this variable (the warning appears only when `SEED_DEMO_DATA=true`, so check other installations for the user yourself); with it the password is replaced once and the user's sessions are deleted. An existing demo user with any other password is never touched |
| `NOTIFICATION_TEST_RATE_LIMIT_WINDOW_MS` | `300000` (5 minutes) | Rate-limit window for `POST /subscriptions/:id/test`, see [api.md](api.md) |
| `NOTIFICATION_TEST_RATE_LIMIT_MAX`       | `5`                  | Max `POST /subscriptions/:id/test` requests per window, per caller               |
| `STREAM_TICKET_RATE_LIMIT_WINDOW_MS`     | `60000` (1 minute)   | Rate-limit window for `POST /stream/ticket` (one bucket per user), see [api.md](api.md) |
| `STREAM_TICKET_RATE_LIMIT_MAX`           | `30`                 | Max `POST /stream/ticket` requests per window, per caller; each live tail connection, reconnects included, uses one |
| `NATURAL_QUERY_RATE_LIMIT_WINDOW_MS`     | `60000` (1 minute)   | Rate-limit window for natural-language queries (`POST /query/natural` and the `queryType: "natural"` paths of `POST /logs/search` and `GET /logs`, one shared bucket per user), see [api.md](api.md) |
| `NATURAL_QUERY_RATE_LIMIT_MAX`           | `20`                 | Max natural-language queries per window, per caller; SQL search is not counted   |
| `ALERT_RULES_MAX_PER_TEAM` | `100`                  | Max alert rules one team may own (enabled and disabled count). `POST /alerts/rules` answers `409` at the cap; teams already above it keep their rules and cannot create until they delete. See [api.md](api.md#alert-rule-create-limit). A value below 1 or a non-numeric value fails startup |
| `SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM` | `20`         | Max alert subscriptions one user may own in one team (enabled and disabled count). `POST /subscriptions` answers `409` at the cap; users already above it keep their subscriptions (they are still delivered and can still be switched) and cannot create until they delete. See [api.md](api.md#subscription-create-limit). A value below 1 or a non-numeric value fails startup, an empty value included |
| `ALERT_EVAL_MAX_RULES_PER_TICK` | `1000`            | Max alert rules the evaluation worker evaluates in one tick. A keyset cursor rotates the enabled rules across ticks, so every rule is still evaluated once per pass of exactly `ceil(rules / this value)` ticks (each page fetches one row more than it may evaluate to know whether the list continues) and no team starves; a pass longer than one tick logs one warning and is exported as `telerithm_alert_eval_pass_ticks`. Bound per backend process. A value below 1 or a non-numeric value fails startup, an empty value included |
| `ISSUES_MAX_PER_TEAM` | `10000`                  | Max issues one team may own. At the cap an error with a new fingerprint creates no issue (the log entry is still stored); a fingerprint that already has an issue is still counted and updated whatever the count, and the occurrences of one message in one batch are counted together. The count and the create are two steps (not one transaction), so concurrent batches can exceed the cap only by the batches in flight. One warning per batch carries the team id and the count of error events that were not recorded, never their messages. See [api.md](api.md#issue-volume-limit-and-expiry). Issues not seen for 30 days that are neither assigned nor `IGNORED` are deleted automatically 60 seconds after each start and then every hour; assigned and `IGNORED` issues never expire, so a team full of them records no new issue once at the cap until this value is raised (same section). A value below 1 or a non-numeric value fails startup, an empty value included |
| `WEBHOOK_HOST_ALLOWLIST` | unset                     | Comma-separated hostnames. When set, webhook, Slack and Teams notifications are only delivered to these exact hosts (case-insensitive). Read at delivery time, not validated at startup |
| `WEBHOOK_NAT64_ADDITIONAL_PREFIXES` | unset          | Comma-separated /96-aligned NAT64 prefixes in canonical form ending in `::` (for example `64:ff9b:1::`). The SSRF guard also checks the IPv4 address embedded under these prefixes, in addition to `64:ff9b::/96`. Entries not ending in `::` are ignored |
| `METRICS_TOKEN`      | unset (off)                   | Bearer token for `GET /metrics` and for the per-dependency `checks` detail of `GET /api/v1/health`. Unset or empty: `/metrics` answers 404 (disabled) and health answers `{ status }` only. At least 32 characters when set |
| `TRUST_PROXY`        | unset (off)                   | Reverse-proxy trust for the IP-keyed rate limiters. Unset = trust no proxy. Accepts a non-negative integer hop count up to `10` (`1` = one proxy such as Traefik), `loopback`, or a comma-separated list of proxy IPs/CIDRs (IPv4 prefix `/8` or longer, IPv6 `/32` or longer). `true`, a hop count above `10`, any entry broader than these bounds (`0.0.0.0/0`, `::/0`) or containing the IPv4-mapped block (`::ffff:0:0/96`), and an IPv6 spelling Express cannot parse are rejected at startup; a hop count above the real number of proxies and a list of narrow ranges covering everything are not caught (exact rules in api.md). See [api.md](api.md#behind-a-reverse-proxy-trust_proxy) |

A starter file lives at `backend/.env.example`. Copy and edit:

```bash
cp backend/.env.example backend/.env
```

`npm run dev` (in `backend/`) loads `backend/.env` through Node's `--env-file-if-exists` flag, which needs Node 22.9 or newer (CI uses Node 22); variables already set in your shell take precedence over the file, and a missing file is skipped. The file is read once at start: `tsx watch` does not restart on `.env` edits, so restart the dev server after changing it. The server reads the file only in this dev mode: `npm start` (the built server) and the Docker images do not load it, so set the variables in the environment there (compose passes them in). Prisma CLI commands run from `backend/`, such as `npx prisma migrate dev` or `npm run db:migrate`, load `backend/.env` on their own.

## Frontend env vars

| Variable                   | Default                          | Description                |
| -------------------------- | -------------------------------- | -------------------------- |
| `NEXT_PUBLIC_API_BASE_URL` | `http://localhost:4000/api/v1`   | Backend API base URL the browser uses for the live tail stream (`/stream/logs`) only; every other browser call goes through the frontend's `/bff` proxy. Read at build time: in the Docker images, pass it as a build argument |
| `INTERNAL_API_BASE_URL`    | unset, falls back to `NEXT_PUBLIC_API_BASE_URL` | Backend API base used by the Next.js server: server components, server actions, and the `/bff` proxy that carries all other browser API traffic (it attaches the session token from the httpOnly cookie). For example `http://backend:4000/api/v1` inside compose |

Copy from `frontend/.env.local.example`.

## AI provider configuration

The `AIService` uses the official `openai` SDK against any OpenAI-compatible endpoint.

### Traefik deployment (Groq)

`docker-compose.traefik.yml` hardcodes `OPENAI_BASE_URL=https://api.groq.com/openai/v1` for the backend and passes `OPENAI_MODEL` from the host environment, defaulting to `openai/gpt-oss-120b`. `OPENAI_API_KEY` must be a Groq key. When Groq retires the model, set `OPENAI_MODEL` in the deploy environment. To switch provider, edit the `OPENAI_BASE_URL` line in that file and set `OPENAI_MODEL` to a model of that provider.

### OpenAI cloud (default outside the Traefik compose)

```bash
OPENAI_API_KEY=sk-proj-...
# OPENAI_BASE_URL unset
OPENAI_MODEL=gpt-4o-mini   # required: the built-in default is a Groq model name
```

### Local LLM

Point the SDK at a local server. Any OpenAI-compatible server works (llama.cpp's `llama-server`, Ollama, vLLM, LM Studio). See [../LOCAL_LLM.md](../LOCAL_LLM.md) for the full walkthrough.

```bash
OPENAI_API_KEY=sk-anything-the-server-doesnt-check
OPENAI_BASE_URL=http://localhost:8000/v1
OPENAI_MODEL=qwen3.5-4b
OPENAI_TIMEOUT_MS=30000
```

Local models are typically slower per call, so bump `OPENAI_TIMEOUT_MS` accordingly.

### No LLM (heuristic only)

Leave `OPENAI_API_KEY` unset. The NLQ endpoint still works; it falls back to `translateQueryHeuristicPublic`, which uses regex patterns for level / service detection and returns a `warnings: ["AI fallback mode active: heuristic interpretation was used."]` flag so the UI can surface that the AI path was skipped.

## Ingestion sources

All logs arrive over HTTP at `POST /api/v1/ingest/:sourceId` with the source's `X-API-Key`. The body is `{ "logs": [...] }` or the bare array; each entry is an object (`timestamp`, `level`, `service`, `host`, `message`, `fields`) or a raw string. `POST /api/v1/ingest/:sourceId/raw` takes a `text/plain` body with one log line per line ([api.md](api.md#ingest-request-bodies)). Raw strings in RFC 5424 or RFC 3164 syslog, JSON or plain text are parsed, using the optional `format` field or auto-detection (`backend/src/validation/schemas.ts`, `backend/src/parser/log-parser.ts`).

An entry whose timestamp lies more than 24 hours in the future or more than 30 days in the past at the moment it arrives is stored at that moment and keeps its own timestamp in `fields.original_timestamp`; it still counts as accepted, so the sender is told nothing. This is what a sender with a wrong clock and a backfill of logs older than the 30-day retention both run into: their logs are searchable, counted in alert windows and expiring from the time they arrive, not from the time they were written. An RFC 3164 line names no year: it is read with the current UTC year, with the previous year when that reading would come more than 24 hours in the future, or with the next year when the reading with the next year still lies at most 24 hours ahead ([api.md](api.md#ingest-request-bodies) states the window in full).

A source's type (`HTTP`, `SYSLOG_UDP`, `SYSLOG_TCP`, `FILEBEAT`, `DOCKER`, `CLOUDWATCH`, from `backend/src/types/domain.ts`) is a label stored on the source. It does not change how logs arrive; the backend listens only on HTTP.

Senders that ship with the repository:

- `packages/sdk-js`, the JavaScript/TypeScript client SDK
- `packages/cli/logforge-pipe.sh`, which ships lines from stdin (run with bash 3.2 or bash 5; other shells are not supported). It posts each batch as `text/plain` to the raw ingest route, so the server needs that route, and hands it to curl on stdin, so no log content is in curl's arguments or in a file. The script sends each line as it was read, whatever bytes it holds, except that it removes NUL bytes and leaves out blank lines (empty or only ASCII white space); a batch of blank lines sends nothing. What the server does with a line is not always to store it as sent: a line of only white space, non-ASCII white space such as U+00A0, U+2028 or U+FEFF included, is not stored, and one carriage return at the line end is dropped. A line that starts with `[` or `{` and is not valid JSON is stored as one plain line holding the whole line, its level taken from the line's own words, so such a line is kept rather than refused, and a line whose words name an error is recorded as an error like any other plain line (see [api.md](api.md#ingest-request-bodies)). As for delivery, a batch the endpoint refuses or that never reaches it is named on stderr and dropped, because delivery is at-most-once and the pipe never retries and never blocks the app whose output it ships. Reports are limited per kind of failure (HTTP status or curl exit code): the first of a kind prints at once, then at most one line of that kind per `FAILURE_REPORT_INTERVAL` seconds (default 60, 0 reports every failed batch), also when kinds alternate, and the exit adds a summary line per kind for what was dropped and not yet reported. A stderr that stays open while nobody reads it does not stop the pipe: it waits about a second for a report at most, starts no further one while that write is still waiting (the batches stay in the count), and at the exit gives a waiting write a few more seconds before ending it, so what nobody read is lost
- `scripts/collect-docker-logs.sh` (both this script and `logforge-pipe.sh` switch shell tracing off when they start, so `bash -x` or `SHELLOPTS=xtrace` never prints the API key)
- `deploy/fluentd/` and `deploy/vector/`, reference forwarder configs that collect Docker container logs only. Both post a bare JSON array of events to the ingest endpoint, which accepts it. They are references for local or single-host use, not production-ready: the Fluentd forward input binds `127.0.0.1` without authentication (for other hosts, bind a private address, firewall it and enable the commented `<security>` shared-key block in `fluent.conf`; in a container publish the port as `127.0.0.1:24224:24224` only), and Vector's `docker_logs` source needs the Docker socket (see the next entry)
- `deploy/docker-compose.logging.yml` to bring up the Vector sidecar alongside the main stack (it waits for the backend's health check, which `docker-compose.yml` defines). The service has a bounded `json-file` log, memory and cpu limits like the prod services, and a healthcheck on Vector's API, which listens on the container loopback (`127.0.0.1:8686`) and publishes no port. The service mounts `/var/run/docker.sock`, which is full control of the Docker host even with `:ro`, so it sits behind the `docker-socket` profile and starts only with `docker compose -f docker-compose.yml -f deploy/docker-compose.logging.yml --profile docker-socket up`. Do not copy the socket mount to a production server; ship logs through the Fluentd log driver, a file source on the json-file logs, or a filtering socket proxy instead

Syslog, Filebeat and CloudWatch need a forwarder you configure yourself that posts batches in the `logs` envelope or as a bare array.

A forwarder must post at most 1000 entries per request (`MAX_INGEST_BATCH`): the ingest endpoint rejects a request with more than 1000 parsed entries (413, or 400 when the `logs` array itself holds more, see [api.md](api.md#ingest-request-bodies)), so bound your batch or buffer size accordingly, as the reference configs do (`chunk_limit_records 500` in `deploy/fluentd/fluent.conf`, `max_events = 100` in `deploy/vector/vector.toml`).

Sources are created per team via the API (`POST /api/v1/sources` with `teamId`, `name` and an uppercase `type`; the response is `{ "source": { "id", "apiKey", ... } }`) or with `scripts/setup-sources.sh`, which calls it for this stack's own application containers by default (`telerithm-backend telerithm-frontend`; the space-separated `TELERITHM_SOURCES` variable replaces that list). Each source gets a UUID and an API key; the key authenticates the `POST /ingest/:sourceId` calls. The Settings page lists the sources and lets members with write access create one (the new key is shown once). The list (`GET /api/v1/sources`) and a rename response carry only a masked `keyHint` such as `lf_****a7c1`, and only for `OWNER` and `ADMIN`; they never return the full `apiKey`. Postgres stores only the key's SHA-256 and that hint, so the key is shown once, in the create or rotate response, and cannot be shown again (there is no reveal route and the Settings page has no Reveal or Copy for a listed key): save it when it is shown, or rotate the key to get a new one. A backup taken before the migration `20261219160000_hash_log_source_keys` still holds the clear keys, which stay valid until they are rotated (see [DEPLOYMENT.md](../DEPLOYMENT.md#database-migrations)). `OWNER` and `ADMIN` can also rename a source, rotate its key and delete it there or through `PUT /api/v1/sources/:id`, `POST /api/v1/sources/:id/rotate-key` and `DELETE /api/v1/sources/:id`. Rotating replaces the key at once with no grace window, so update the sender first or expect its requests to fail with 403. Deleting a source stops its key from authenticating at once but does not delete the logs already stored for it; they expire with the table-wide 30-day retention.

## Tenancy modes

- `MULTI_TENANT=false` (default): a single `default` team is created when the first account joins it. An account joins when it signs up active or is approved through `POST /admin/users/:id/approve`; activating an account with `PUT /admin/users/:id` does not add it to the team. Suitable for self-hosted single-team installs.
- `MULTI_TENANT=true`: each user can create teams, invite members, manage RBAC. Suitable for shared hosting.

`REGISTRATION_MODE` orthogonally controls signup: `open` activates every new account, `approval` queues new accounts for admin approval, and `invite-only` blocks every signup except the `ADMIN_EMAIL` address. Invites (multi-tenant mode only) add an existing, logged-in account to a team; they do not create accounts, and no admin route creates accounts either.

## Notification channels

Users subscribe to alert incidents through `/api/v1/subscriptions`. A subscription belongs to one user and team and only notifies while that user is an `ACTIVE` member of the team: removing a member (through either admin route) deletes their subscriptions of that team, and incident delivery skips a subscription whose user is no longer a member or is not `ACTIVE` (a disabled user keeps the rows, but they notify again only after the user is re-enabled). A subscription can be limited to one rule (`ruleId`) and to a set of severities, and names a channel and its `config`. The Subscriptions page (`/alerts/subscriptions`, linked from Alerts) does the same without the API: a form for rule, channel, URL (and, for a webhook, a signing secret) and severities, an Enabled switch, Send test (not shown for `EMAIL` subscriptions, which send nothing) and Delete with a confirmation. The API lets every team member, `VIEWER` included, manage their own subscriptions, so the page hides no control by role; a refusal from the API is shown as it is worded. Channels and `config`:

| Channel   | `config` keys                                   | Delivery |
| --------- | ----------------------------------------------- | -------- |
| `WEBHOOK` | `url`, optional `secret`                        | JSON `POST` to `url` |
| `SLACK`   | `webhook_url`                                   | Slack incoming webhook |
| `MSTEAMS` | `webhook_url`                                   | Microsoft Teams incoming webhook |
| `EMAIL`   | optional `email` (defaults to the user's address) | Not available: creating or updating a subscription to `EMAIL` answers 400 because no SMTP transport exists. Subscriptions that already exist stay in place; for them the backend only writes a log line and sends nothing |

A write may only carry the keys of its channel, each as a string: a URL (`url`, `webhook_url`) of at most 2048 characters, a `secret` of at most 256 and an `email` of at most 320 characters (the other email fields of the API are not length-capped). Any other key, any other value type and any longer string answer `400` with a message naming the key; the empty object stays accepted (then `WEBHOOK` and `SLACK`/`MSTEAMS` deliver nothing until a URL is set, and `EMAIL` falls back to the user's address). The rule covers writes: a subscription stored before it keeps its keys and is still delivered, and it can still be enabled and disabled (`backend/src/validation/schemas.ts` checks the body of `POST /subscriptions` and, on `PUT`, the config and channel that will be stored). One user may own at most `SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM` subscriptions per team (default 20); see [api.md](api.md#subscription-create-limit).

The webhook body carries `incidentId`, `ruleId`, `severity`, `status`, `message` and `createdAt`. When the subscription has a `secret`, each request carries `X-Telerithm-Signature: sha256=<hex>`, the hex HMAC-SHA256 of the raw request body keyed with the secret; compute the same value over the body you received and compare.

`message` contains the query of the alert rule, text that a user typed. The generic webhook hands it over raw: a receiver that renders Markdown, HTML or a chat markup has to escape it itself. Slack and Teams show it literally: the Slack payload carries it only in a `plain_text` object, and the Teams card only in a `TextRun` of a `RichTextBlock`, neither of which reads Markdown or mentions. A section of a Slack message holds at most 3000 characters, so a longer message is cut there and ends in `… [truncated]`.

The webhook, Slack and Teams URLs pass an SSRF guard (`backend/src/services/notification/url-guard.ts`) before each send (subscription create also checks them). It rejects schemes other than `http` and `https`, and hosts that resolve to private, loopback, link-local, unique-local, unspecified or cloud-metadata addresses. Redirects are not followed. `WEBHOOK_HOST_ALLOWLIST` and `WEBHOOK_NAT64_ADDITIONAL_PREFIXES` (see [Backend env vars](#backend-env-vars)) tighten or extend the guard.

Delivery makes up to three attempts per subscription, waiting 1 second and then 2 seconds between them. One team has at most 10 notification requests in flight at a time, across its incidents and subscriptions (bound per backend process, in memory, `backend/src/services/notification/team-send-limiter.ts`): a subscriber beyond that waits for a free slot and is still served, a slot is given back the moment an attempt ends (so it is free during the wait before a retry), and one team's slow targets never delay another team's deliveries. A freed slot goes to the waiting send whose user of that team holds the fewest slots, earliest arrival among equals, so one member's hanging targets do not push a teammate's alerts behind that member's whole queue (there is no separate limit per user). The delay to expect: a target that never answers holds its slot until the request's own timeout ends it (10 seconds), these waits add up over a user's own queue (many minutes with many dead targets and many incidents at once), and the queue is in memory only, so a backend restart loses the sends that were still waiting for a slot. `POST /api/v1/subscriptions/:id/test` sends a test notification through the same path and the same channel guards, but not through that budget: it is only bounded by its own per-user rate limit (see [api.md](api.md#why-subscriptionsidtest-gets-its-own-limiter)), so a caller never queues behind an incident's deliveries.

## Production deploy

For production with Traefik + Let's Encrypt, see [../DEPLOYMENT.md](../DEPLOYMENT.md). The short version:

```bash
cp .env.production.example .env.production
# edit .env.production
docker compose -f docker-compose.traefik.yml --env-file .env.production up -d --build
```

The backend container applies the committed database migrations before it starts the server; a database from a release before migrations is recorded as migrated when it matches the schema, and the start stops otherwise. [../DEPLOYMENT.md](../DEPLOYMENT.md), "Database migrations", describes the step, its messages and the recovery.

Only the variables referenced in the backend `environment:` block of `docker-compose.traefik.yml` reach the container: `POSTGRES_PASSWORD`, `TRUST_PROXY`, `LOG_LEVEL`, `REGISTRATION_MODE`, `ADMIN_EMAIL`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `ISSUES_MAX_PER_TEAM` and `METRICS_TOKEN`. To set any other backend variable from this page (for example `MULTI_TENANT` or `WEBHOOK_HOST_ALLOWLIST`), add a line for it to that block.

The compose file sets `TRUST_PROXY=1` for the backend (Traefik is the only hop between the internet and the backend on the production host, per the architecture in [../DEPLOYMENT.md](../DEPLOYMENT.md)). Set `TRUST_PROXY` in `.env.production` to override it, for example `2` when a CDN or another proxy sits in front of Traefik. Leaving it unset on a deployment that is behind a proxy puts every client in one rate-limit bucket. An empty value in `.env.production` still falls back to `1`; write `TRUST_PROXY=0` to disable it.
