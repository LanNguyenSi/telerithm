# API

The OpenAPI 3 spec (`backend/src/api/openapi.ts`, served at `GET /openapi.json` and rendered at `GET /docs`) covers the health, auth, team, source, ingest, log search, saved-view, NLQ, alert-rule and incident-list, dashboard and streaming routes. Subscriptions, issues, maintenance windows, incident actions and the incident timeline, rule mute and unmute, invites, admin routes, `GET /auth/settings`, `POST /ingest/:sourceId/raw` and `GET /logs/:id` are not in the spec yet; this page lists them. It also covers rate limiting.

## Endpoints

All API endpoints live under `/api/v1`; the app also serves `GET /metrics`, `GET /docs` (Swagger UI) and `GET /openapi.json` at the root. Bearer-token auth applies except `/health`, `/auth/register`, `/auth/login`, `/auth/settings` (no auth) and `/ingest/*` (API key); `/stream/logs` also accepts a one-time `?ticket=` from `POST /stream/ticket` in place of the header (see Live tail below); the session token itself is not accepted in the URL.

| Method | Path                              | Description                       |
| ------ | --------------------------------- | --------------------------------- |
| `POST` | `/auth/register`, `/auth/login`   | Account creation, sign in         |
| `POST` | `/auth/logout`                    | Sign out: deletes the session of the presented token and answers `204`, other sessions of the user stay. Bearer auth; a missing, expired or unknown token gets `401` |
| `GET`  | `/auth/settings`                  | Registration mode (no auth)       |
| `GET`  | `/auth/me`                        | The caller as the database has them: `{ "user": { id, email, name, role, status } }` with `Cache-Control: no-store`. The frontend reads the instance role from here for its admin pages; a missing, expired or unknown token, or a user who is not `ACTIVE`, gets `401` |
| `GET`, `POST` | `/teams`                   | Teams (list, create)              |
| `POST`, `GET` | `/teams/:id/invites`       | Create and list team invites. The create answers `201 { invite }` with `Cache-Control: no-store`, and `invite.token` (`inv_` and 24 hex digits) is in that response only: Postgres keeps the SHA-256 of the token, so the token cannot be shown again. The list answers `{ invites }` with neither the token nor its hash. An invite works only while its creator may still manage invites: the creator must still be an `ACTIVE` OWNER or ADMIN of that team. While `MULTI_TENANT=false` (the default) the create answers `400 {"error":"Invites are disabled in single-tenant mode"}` (see [configuration.md](configuration.md#tenancy-modes)) |
| `POST` | `/invites/:token/accept`          | Accept an invite (logged-in user); the invite is found by the SHA-256 of `:token`, so only the token from the create response works, and an unknown token (the stored hash included) answers `400 {"error":"Invalid invite token"}`. An invite whose creator is no longer a member of the team, is a member below ADMIN, or is not `ACTIVE` answers `400 {"error":"Invite is no longer valid"}`: no membership is created and the invite stays unused |
| `DELETE` | `/invites/:id`                  | Revoke an invite (OWNER, ADMIN). Any other caller, a non-member or a member without the manage role, gets the same 404 as for an unknown id |
| `GET`, `POST` | `/sources`                 | Ingestion sources (list, create); the list carries a masked `keyHint` (for example `lf_****a7c1`) only for OWNER and ADMIN and never the full `apiKey`, the create response shows the full key once to the creator, with `Cache-Control: no-store`; Postgres keeps only the key's SHA-256 and the hint, so the key cannot be shown again |
| `PUT`  | `/sources/:id`                    | Rename a source (OWNER, ADMIN, MEMBER; VIEWER gets 403). The response carries `keyHint` for OWNER and ADMIN, never `apiKey` |
| `DELETE` | `/sources/:id`                  | Delete a source (OWNER, ADMIN; others get 403). Removes the row and invalidates its key at once; stored logs stay until the 30-day retention expires |
| `POST` | `/sources/:id/rotate-key`         | Replace a source's ingest key (OWNER, ADMIN; others get 403). The old key is rejected at once, no grace window; the response carries the new `apiKey` once, with `Cache-Control: no-store`; a lost key is replaced by another rotation |
| `POST` | `/ingest/:sourceId`, `/ingest/:sourceId/raw` | Ingest logs (API key; the backend hashes the presented `X-API-Key` and accepts it only when that hash belongs to `:sourceId`) |
| `POST` | `/logs/search`                    | Search logs (also `GET /logs`)    |
| `GET`  | `/logs/:id`                       | One log entry                     |
| `POST` | `/logs/context`                   | Surrounding log lines             |
| `POST` | `/logs/facets`, `/logs/histogram`, `/logs/patterns` | Faceted search, timelines, pattern clustering. A request that sets `"async": true`, or that runs past `MAX_SYNC_RUNTIME_MS`, becomes an async job and answers `202`; any request answers `429` at the query cap (see Async query job cap below) |
| `GET`  | `/query/jobs/:id`                 | Result of an async facet, histogram or pattern job. Polling is not capped |
| `GET`, `POST`, `PUT`, `DELETE` | `/logs/views`, `/logs/views/:id` | Saved views (list, create, update, delete); update and delete of a teammate's private view get the same 404 as an unknown id |
| `POST` | `/logs/views/:id/duplicate`       | Duplicate a saved view; a teammate's private view gets the same 404 as an unknown id |
| `POST` | `/query/natural`                  | Translate NL to query plan        |
| `POST` | `/stream/ticket`                  | One-time ticket for `/stream/logs`; body `{ "teamId" }`, any team role may ask, answer `201` `{ "ticket", "expiresInSeconds": 60 }` with `Cache-Control: no-store` (see Live tail below) |
| `GET`  | `/stream/logs`                    | SSE live tail; authenticated by the `Authorization` header or a one-time `?ticket=`; closed by the server within 15 seconds once the user is no longer `ACTIVE` or no longer a member of the team; at most `MAX_STREAMS_PER_USER` (default 5) open streams per user and backend process, the next one answers `429` (see Live tail below) |
| `GET`, `POST` | `/alerts/rules`            | Alert rules (list; create, capped per team, see Alert rule create limit below) |
| `PUT`, `DELETE` | `/alerts/rules/:id`      | Update (partial), delete an alert rule |
| `POST` | `/alerts/rules/:id/mute`, `/alerts/rules/:id/unmute` | Mute and unmute a rule |
| `GET`  | `/alerts/incidents`               | Alert incidents (list)            |
| `POST` | `/alerts/incidents/:id/acknowledge`, `/resolve`, `/reopen` | Incident workflow |
| `GET`  | `/alerts/incidents/:id/timeline`  | Incident event timeline (paginated, see Incident timeline pagination below) |
| `GET`  | `/dashboards/overview`            | Overview dashboard                |
| `GET`  | `/issues`, `/issues/:id`          | Grouped errors                    |
| `PUT`  | `/issues/:id`                     | Update an issue (status, assignment) |
| `GET`, `POST` | `/subscriptions`           | Notification subscriptions (list; create, capped per user and team, see Subscription create limit below) |
| `PUT`, `DELETE` | `/subscriptions/:id`     | Update, delete a subscription     |
| `POST` | `/subscriptions/:id/test`         | Send a test notification          |
| `GET`, `POST` | `/maintenance-windows`     | Maintenance windows (list, create) |
| `DELETE` | `/maintenance-windows/:id`      | Delete a maintenance window       |
| `GET`  | `/admin/users`, `/admin/teams`, `/admin/teams/:id/members`, `/admin/stats` | Admin listings |
| `PUT`, `POST`, `DELETE` | `/admin/users/:id`, `/admin/users/:id/approve`, `/admin/users/:id/add-to-team`, `/admin/users/:id/remove-from-team/:teamId`, `/admin/teams/:id/members/:userId` | Admin user and membership changes. `PUT /admin/users/:id` that leaves the user not `ACTIVE` (disabled, or set to `PENDING`) deletes all of that user's sessions and their unused invites in every team; both member-removal routes also delete the removed member's subscriptions of that team and their unused invites of that team; `POST /admin/users/:id/add-to-team` that changes an existing membership to `MEMBER` or `VIEWER` also deletes that user's unused invites of that team. Used invites are never deleted |
| `GET`  | `/health`                         | Health check. The three dependency pings (Postgres, ClickHouse, Redis) run at most once per 5 seconds per backend process, so an answer may be up to 5 seconds old (see Health check freshness below) |

The `/admin/*` routes need the instance admin (global `ADMIN` user role, given to the `ADMIN_EMAIL` account at signup; team roles do not apply).

There are two role systems: the instance role (`USER` or `ADMIN`) gates `/admin/*`, and the team role (`OWNER`, `ADMIN`, `MEMBER`, `VIEWER`) gates team-scoped routes.

### Ingest request bodies

`POST /ingest/:sourceId` takes `Content-Type: application/json` and answers `202` with `{ accepted, rejected, errors, batchId }`. The body is `{ "logs": [...] }`; a bare JSON array of the same entries is accepted too, because forwarders such as Fluentd and Vector can only post an array. An empty `logs` array, or one entry that fails validation (for example an unknown `level`), answers `400` for the whole batch. The cap is on the parsed entry count: the `logs` array holds at most `1000` elements (`MAX_INGEST_BATCH`, `backend/src/validation/schemas.ts`) and a larger array answers `400` like any other validation failure, while a request whose entries expand past `1000` when parsed (a raw string entry is parsed as JSON when it starts with `[` or `{`, and a JSON array expands to one entry per element) answers `413` with `{ "error": "..." }` naming the limit and nothing is inserted.

`POST /ingest/:sourceId/raw` takes `Content-Type: text/plain` (any `text/*` type, with or without a `charset`). Each line of the body is one log line: `\n` and `\r\n` both end a line, blank lines are skipped, and every line is parsed like a string entry in `logs` (the format is auto-detected). It answers `202` with the same body as above, `400 Empty body` when no line is left, `413` (same body as above) when the body holds more than `1000` lines, the same limit applied one entry per line (the body limit itself is 10 MB), and `415` for any other content type, JSON included. `curl -d` sends `application/x-www-form-urlencoded` by default, so pass `-H "Content-Type: text/plain"` and `--data-binary`:

```bash
curl -X POST http://localhost:4000/api/v1/ingest/$SOURCE_ID/raw \
  --config <(printf 'header = "X-API-Key: %s"\n' "$API_KEY") \
  -H "Content-Type: text/plain" \
  --data-binary $'first line\nsecond line'
```

`$SOURCE_ID` and `$API_KEY` are the source's id and ingest key in the shell environment; the key goes to curl through a config on a file descriptor (bash: `printf` is a builtin) rather than a `-H` argument, because a command line is readable by every local process through `ps` or `/proc/<pid>/cmdline` (the same rule as in [scripts/README.md](../scripts/README.md#configuration-options)).

Both routes answer `401` without an `X-API-Key` header and `403` for a wrong key or a key that belongs to another source.

### Incident actions

An incident is `OPEN`, `ACKNOWLEDGED` or `RESOLVED`. The actions only apply from these states:

| Action | Allowed from | Result |
| ------ | ------------ | ------ |
| `acknowledge` | `OPEN` | `ACKNOWLEDGED` |
| `resolve` | `OPEN`, `ACKNOWLEDGED` | `RESOLVED` |
| `reopen` | `RESOLVED`, `ACKNOWLEDGED` | `OPEN` |

Any other combination answers `409` with a message such as `Cannot acknowledge an incident that is RESOLVED; acknowledge applies to OPEN incidents`, and writes nothing (no status change, no timeline event). `409` is also the answer when another request changed the status between the check and the write. An unknown id answers `404`, and so does an incident of a team the caller does not belong to (same body), so the answer does not reveal whether an id exists. A member of the incident's team without write access (`VIEWER`) gets `403`.

The by-id read routes follow the same rule: `GET /issues/:id`, `GET /alerts/incidents/:id/timeline` and `GET /query/jobs/:id` answer a caller who is not a member of the owning team with the `404` and the body they give for an unknown id (`Issue not found`, `Incident not found`, `Job not found`), and so does `DELETE /invites/:id` (`Invite not found`). A member of the invite's team who may not manage invites gets the same `404` and body (`Invite not found`), so the status does not reveal inside a team either whether an invite exists. If the membership lookup itself fails, the route answers `500`, never `403` or `404`.

### Alert rule create limit

`POST /alerts/rules` enforces a per-team cap on the number of alert rules: a team may own at most `ALERT_RULES_MAX_PER_TEAM` rules (default 100; see [configuration.md](configuration.md)). The count covers every rule of the team, enabled or disabled, so disabling rules does not open room for new ones. At the cap the route answers `409` with `{ "error": "Team already has 100 alert rules and the per-team limit is 100; delete a rule first" }` and creates nothing; below the cap the answer is the unchanged `201`. The check counts and then creates in two steps (not one transaction), so concurrent creates can overshoot the cap by at most the requests in flight. Teams that already have more rules than the cap keep them and stay listed; only new creates are refused until they delete. `GET /alerts/rules` stays unpaginated: the cap bounds what a team can own, so the list is bounded too.

### Incident timeline pagination

`GET /alerts/incidents/:id/timeline` answers one page of the incident's events, ordered by `createdAt` then `id` ascending, as `{ "events": [...], "nextCursor": "..." }`. `limit` (query parameter) is 1 to `MAX_PAGE_SIZE` (default 100); above it the answer is `400 {"error":"limit exceeds maximum of 500"}` (the same message shape as the search limits) and a non-integer or non-positive `limit` answers `400 {"error":"limit must be a positive integer"}`. `nextCursor` is an opaque string (base64url of `<incidentId>:<createdAt>:<eventId>`), `null` on the last page; send it back as `?cursor=` to get the events after the last row of the page. A `cursor` answers `400 {"error":"Invalid cursor"}` before any query when it does not decode, when its incident id is not the requested incident (a cursor from another incident is refused, not a foreign keyset position), when its event id is empty, or when its timestamp is not the exact round-tripping UTC ISO form the server writes or lies outside the years 1970 to 9999 (an extended-year timestamp would reach the database and throw). Authz is unchanged: any member of the incident's team may read it (a `VIEWER` included), and a non-member gets the same `404` as for an unknown id.

### Sessions

`POST /auth/login` and `POST /auth/register` (when it signs the user in) return a `sess_` token that is valid for 7 days. Postgres stores only the SHA-256 of it, so the stored value does not authenticate: a request carrying the hash as its bearer token gets `401`. Every authenticated request checks on each call that the token exists, has not expired and that its user is `ACTIVE`; otherwise the answer is `401`. So disabling a user locks out their tokens on the next request. A `/stream/logs` connection that is already open is checked again on each 15-second heartbeat (the session, which a ticket-opened stream keeps by its id, the user status and membership of the stream's team) and is closed by the server at the first heartbeat after the check fails, so it can keep delivering for up to 15 seconds after the user is disabled or removed from the team; a heartbeat check that fails because of a database error does not close it. Re-enabling the user does not revive them (the rows are deleted when the user is disabled): the user logs in again. `POST /auth/logout` ends one session; the frontend calls it before it clears its cookies and clears them even when the call fails.

### Live tail

`EventSource`, which a browser uses for server-sent events, cannot send an `Authorization` header, and the session token must not travel in a URL (proxy and access logs, browser history). So a browser asks for a ticket first and opens the stream with it:

1. `POST /stream/ticket` with the bearer header and `{ "teamId": "..." }` (a member of any role; a non-member gets `403`) answers `201` `{ "ticket": "...", "expiresInSeconds": 60 }`.
2. `GET /stream/logs?teamId=...&ticket=...` opens the stream. The ticket is 32 random bytes, valid for 60 seconds and consumed by its first use, whether or not the stream opens, so the second use (or a use after 60 seconds, a ticket for another team than `teamId`, or an unknown ticket) answers `401 {"error":"Unauthorized"}` with the same body for all of them. Ask for a new ticket before every connection, reconnects included: an `EventSource` reconnects on its own with the old URL, which the server then refuses, so the frontend closes the source on an error and fetches a new ticket.

A ticket is bound to the session it was issued for, that session's user and one team; it opens that team's stream and no other. The server stores only the SHA-256 hash of the ticket, in Redis with a 60-second expiry (so every backend instance accepts a ticket another one issued; if Redis evicts or loses the entry, the stream answers `401` and the client asks again). The heartbeat re-check applies to a ticket-opened stream as well: it ends at the first heartbeat after the session is deleted, the user stops being `ACTIVE` or the user leaves the team.

Clients that can set headers (curl, a server-side consumer) keep sending `Authorization: Bearer <token>` to `/stream/logs`; when both a header and a ticket are present, the header decides and the ticket is not consumed. The earlier `?token=<session token>` query parameter is no longer accepted: no client in this repository used it (the frontend was the only one), and keeping it would keep the token in URLs. Both `ticket` and `token` query values are replaced by `REDACTED` in the backend access log.

### Live tail stream cap

One user may hold at most `MAX_STREAMS_PER_USER` open `/stream/logs` streams at once (default 5; see [configuration.md](configuration.md)), whether they were opened with the header or with a ticket and whichever team they follow. The next request answers `429 {"error":"Too many open live tail streams"}` as JSON, with no stream headers, and opens nothing. The check comes after the credentials and the team membership, so a request that answers `401` or `403` does not count. A stream gives its slot back when the server sees the connection end: at once for a clean disconnect, a failed connection and a stream the server ends at a failed heartbeat check. A client that is lost silently sends no disconnect, so the server sees the end only when the TCP timeout of the server or of a proxy in front of it expires; until then the stream counts against the cap. That timeout depends on the host and the proxy, so no fixed time can be promised. A client that leaves while the server is still checking its credentials never takes one. The counter is per backend process and in memory: with several backend replicas the effective cap per user is `MAX_STREAMS_PER_USER` times the number of replicas, and a restart resets it. The frontend does not show the `429` separately: like any stream error it closes the source and reconnects with a backoff of 1 to 30 seconds.

### Live tail slow readers

The backend holds at most 4 MiB of unsent data for one open `/stream/logs` connection (a fixed limit, not a setting), plus the one event that crosses it. While a connection is above the limit, further log events for it are dropped and counted; they are not sent later. As soon as the reader has taken enough to be back at or below the limit, it receives one event in place of the gap, and delivery goes on:

```
event: dropped
data: {"count":12}
```

`count` is the number of log events dropped since the previous such event. A connection that is above the limit at two consecutive 15-second heartbeats and took nothing in between is destroyed by the server (the connection is cut, without a clean end of the response), which frees its slot under the stream cap. A slow reader stays connected as long as the backend sees progress. Progress is what the backend can observe: the operating system accepting the next slice of about 64 KiB, also within one large event. A reader so slow that no slice is accepted between two heartbeats is therefore cut although it still reads (one large event at 20 KiB/s in a measurement on macOS). A heartbeat whose session re-check fails ends the stream; while the connection still holds unsent data it is destroyed in the same way. The frontend does not listen for `dropped`, so an `EventSource` there ignores it.

### Async query job cap

`POST /logs/facets`, `/logs/histogram` and `/logs/patterns` run ClickHouse queries, and every such query counts against one cap from the moment it starts: a request that sets `"async": true` starts a job, and any other request holds a slot while its query runs inside `MAX_SYNC_RUNTIME_MS` and, when the query outlives that budget, turns the slot into an async job (answering `202`). A slot is in use while the job is `pending` or the plain query is running; completed, failed and expired jobs (a job record expires 5 minutes after it was created or last settled) do not count. One team may use at most `ASYNC_JOBS_MAX_INFLIGHT_PER_TEAM` slots (default 20) and the backend process at most `ASYNC_JOBS_MAX_INFLIGHT` (default 100); see [configuration.md](configuration.md). A request that finds either limit reached starts no query at all and answers `429` with `{ "error": "...", "retryAfter": 5 }`, the same body shape as the other `429` answers, and a `Retry-After: 5` header (a fixed 5 seconds; the server does not predict when a slot frees). The team message is `Too many query jobs in flight for this team, try again shortly` and the process message is `The server is busy with query jobs, try again shortly`; when both limits are reached the team message wins. The three routes share one count per team, and one team's slots never count against another team's limit, only against the process limit. A plain request that finishes inside the sync budget answers `200` and gives its slot back; a request that falls back to a job uses one slot, not two, and the job adopts the query that is already running instead of running it a second time.

A search screen load can start up to 3 queries at once (facets, histogram, patterns), so a per-team value below 3 can fail a single screen load; the frontend shows a `429` through its ordinary error state. Polling `GET /query/jobs/:id` is not capped. The check and the slot are taken in one step, so within one backend process the limits are exact: no number of concurrent requests gets past them. The counters are per backend process and in memory: with several replicas the effective limits are the values times the replicas, and a restart resets them.

### Subscription channels

`channel` is `WEBHOOK`, `SLACK` or `MSTEAMS`. `POST /subscriptions` and `PUT /subscriptions/:id` answer `400` for `EMAIL` (`EMAIL subscriptions are not supported yet because no email transport is configured; ...`) because the backend has no mail transport. Existing `EMAIL` subscriptions are not migrated: they stay listed and can be updated (leave `channel` out of the body), tested and deleted, and delivery for them only writes a log line.

A `ruleId` in the `POST /subscriptions` body must be a rule of the body's `teamId`. A rule of another team and a nonexistent rule give the same `404` `Alert rule not found`, so the answer does not reveal whether an id exists. A caller who is not a member of `teamId` gets `403` first, before any rule lookup and before the webhook URL check. `PUT /subscriptions/:id` answers `404` for an id the caller does not own before validating the URL, and checks a changed `config` or `channel` against the channel and config that will be stored. The write is conditional on the row as the request read it: a `PUT` whose row was changed by another request in between answers `409` `{ "error": "Subscription was changed by another request; reload it and try again" }` and writes nothing, so the client should reload the subscription and send its change again. A row deleted in between answers `404`. `GET /subscriptions` returns `rule: null` for a subscription whose rule belongs to another team (such rows predate this check and are not migrated); the row stays listed and can be deleted.

### Subscription create limit

`POST /subscriptions` enforces a per-user and per-team cap on the number of subscriptions: one user may own at most `SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM` subscriptions in a team (default 20; see [configuration.md](configuration.md)). The count is that user's rows in that team, enabled or disabled, so disabling a subscription does not open room for a new one, and another user's or another team's rows never count. At the cap the route answers `409` with `{ "error": "This user already has 20 subscriptions in this team and the per-user limit is 20; delete one first" }` and creates nothing; below the cap the answer is the unchanged `201`. The check counts and then creates in two steps (not one transaction), so concurrent creates can overshoot the cap by at most the requests in flight. A user who already has more subscriptions than the cap keeps them: they stay listed, are still delivered and can still be enabled and disabled; only new creates are refused until they delete.

### Subscription config shape

The `config` object of a write carries only the keys its channel reads, each as a string: `WEBHOOK` `url` and optional `secret`, `SLACK` and `MSTEAMS` `webhook_url`, `EMAIL` `email`. A URL (`url`, `webhook_url`) is at most 2048 characters and a `secret` at most 256. Any other key, any value that is not a string and any longer value answer `400` with a plain string `error` naming the key (for example `{ "error": "Unknown subscription config key \"note\" for channel WEBHOOK; allowed keys: url, secret" }`), unlike the other field errors of these routes, which answer the `{ "error": { "fieldErrors": ... } }` object; an unknown `channel` still answers that object. The empty object stays accepted. The `PUT` check runs on the channel and config that will be stored: the body's `config` when the body carries one, the stored config when the body only changes the `channel`; a body that does neither checks nothing, so a row stored before this rule (with a key its channel does not read, or with its user above the cap) is still delivered, still listed and can still be enabled and disabled. The shape check runs before the webhook URL check, so a config that is refused never resolves a host name.

Incident delivery holds at most 10 notification requests of one team in flight at a time (per backend process, in memory): every subscriber of the team is still served, one team's slow targets do not delay another team, and a slot is free while a retry is waiting. `POST /subscriptions/:id/test` is not part of that budget (it has its own per-user limiter, see below), so a test send is never queued behind an incident's deliveries.

### Log search page size

`limit` on the search requests is 1 to 500 (default 100). `MAX_PAGE_SIZE` can lower that maximum (50 to 500) but not raise it (a larger value is clamped to 500 with a startup warning); see [configuration.md](configuration.md).

### Log search result window

Paging through a search is bounded by a result window: `offset` plus `limit` is at most `10000` (`SEARCH_RESULT_WINDOW`, `backend/src/constants/search.ts`), and a request past it answers `400 {"error":"offset exceeds the result window of 10000 rows; narrow the time range or the query"}`. The check covers both ways of asking for a page: the numeric `offset` and a `pageToken` that decodes to such an offset (a crafted token is refused too, not a page at its offset). It applies to every route that runs it: `POST /logs/search` and `GET /logs` take both `offset` and `pageToken`; the facets, histogram and patterns routes run the same check on the same value, and while their schemas carry no `offset` and a `limit` capped far below the window they keep `pageToken`, so a crafted token past the window answers `400` there too. The reason: each page past the first makes ClickHouse read and discard `offset` filtered rows before returning its own rows. 10000 rows is 20 pages of 500, and past that a person narrows the time range or the query rather than paging. Paging stops at the window on its own: `nextPageToken` is returned only while `offset + limit` is below `min(total, 10000)`, so the paged UI never asks for a page the API would refuse. The last page that ends exactly at the window (`offset + limit == 10000`) is served unchanged.

### Log search input limits

The search inputs are bounded (the maxima are named constants in `backend/src/constants/search.ts`, and a request over any of them answers `400`):

| Input | Maximum | Applies to |
| ----- | ------- | ---------- |
| `query` | 2000 characters | `POST /logs/search`, `GET /logs`, `POST /logs/facets`, `/logs/histogram`, `/logs/patterns`, `POST /query/natural` |
| `filters` | 100 entries | the same search routes |
| filter `field` | 200 characters | every filter |
| filter `value` (string) | 2000 characters | every filter (the number branch is not length-limited) |
| distinct search tokens in `query` | 64 | the five log-search routes, when `queryType` is `sql` (the default); not applied to `queryType: "natural"` and not to `POST /query/natural`, whose `query` is only length-capped |

The token maximum is checked per distinct token, because every token becomes its own `ILIKE` group in the generated SQL: the query is split on whitespace, lowercased, every character outside `[a-z0-9_-]` is removed, tokens shorter than 2 characters are dropped and repeats count once. Exceeding it answers `400` with `{ "error": "query is limited to 64 search terms" }` instead of truncating.

Saved-view definitions are checked against what replaying them as a search sends, so a saved view can never hold more than a search accepts: `text` is at most 2000 characters and at most 64 distinct search tokens (counted as above), `filters`, `facets` and `exclusions` are each at most 100 entries with the field and value length caps above, and `facets` plus `exclusions` plus the level (`eq`), service (`contains`) and host (`contains`) filters of `filters` that the replay turns into form filters (the first matching entry of each, when its value is non-empty; other `filters` entries are not replayed) may total at most 100. A definition over any of these answers `400` with the usual validation-error shape.

### Health check freshness

`GET /api/v1/health` runs its three dependency pings (Postgres, ClickHouse, Redis) at most once per 5 seconds per backend process: the result of one run is kept in process memory and every request inside the window is answered from it, and concurrent requests share one run. So an answer may be up to 5 seconds old: a dependency that went down (or came back) shows up in `status` and in the token-gated `checks` object one poll later at most, and the 200/503 status code follows the cached result. Nothing needs to be configured: 5 s stays below every consumer's own interval (the compose healthchecks poll every 10 s / 30 s, the relay deploy check and `scripts/clickhouse-config-guard.sh` poll and read only the status code), so each probe still sees a fresh run. The cache is per process and in memory, never in Redis (Redis health must not depend on Redis); the status code and body contract are unchanged, and a caller holding `METRICS_TOKEN` gets its `checks` from the same cached run.

## Rate limiting

Every request passes through a global limiter first, then (for a few route groups) a second, more specific one. All limiters are per-process, in-memory counters (`express-rate-limit`'s default `MemoryStore`); see [architecture.md#rate-limiting](architecture.md#rate-limiting) for what that means for a multi-instance deployment.

| Route group                                     | Key              | Window (default) | Limit (default) | Env vars                                                          | Defined in |
| ------------------------------------------------ | ---------------- | ----------------- | ---------------- | ------------------------------------------------------------------ | ---------- |
| All routes (global)                               | Client IP        | 1 minute           | 200               | not configurable (hardcoded)                                       | `backend/src/app.ts` |
| `POST /api/v1/auth/register`, `POST /api/v1/auth/login` | Client IP  | 15 minutes         | 20                | not configurable (hardcoded)                                       | `backend/src/api/rest/router.ts` |
| `POST /api/v1/ingest/:sourceId`, `POST /api/v1/ingest/:sourceId/raw` | Client IP | 1 minute | 500 | not configurable (hardcoded)                                       | `backend/src/api/rest/router.ts` |
| `POST /api/v1/subscriptions/:id/test`             | Caller (resolved user id; unauthenticated requests get 401 before the limiter runs, so they never consume a bucket) | 5 minutes | 5 | `NOTIFICATION_TEST_RATE_LIMIT_WINDOW_MS`, `NOTIFICATION_TEST_RATE_LIMIT_MAX` | `backend/src/api/rest/router.ts` |
| `POST /api/v1/stream/ticket`                      | Caller (resolved user id; unauthenticated requests get 401 before the limiter runs, so they never consume a bucket; all of a user's sessions share the bucket) | 1 minute | 30 | `STREAM_TICKET_RATE_LIMIT_WINDOW_MS`, `STREAM_TICKET_RATE_LIMIT_MAX` | `backend/src/api/rest/router.ts` |
| `POST /api/v1/query/natural`, and `POST /api/v1/logs/search` / `GET /api/v1/logs` when `queryType` is `natural` | Caller (resolved user id; the three paths share one bucket; unauthenticated requests get 401 and never create a bucket; `queryType` absent or `sql` is never counted) | 1 minute | 20 | `NATURAL_QUERY_RATE_LIMIT_WINDOW_MS`, `NATURAL_QUERY_RATE_LIMIT_MAX` | `backend/src/api/rest/router.ts` |
| Everything else (search, facets, teams, alerts, dashboards, `GET /api/v1/health`, `GET /metrics`, `GET /docs`, `GET /openapi.json`, ...) | Client IP (global limiter only) | 1 minute | 200 | not configurable (hardcoded) | `backend/src/app.ts` |

The global limiter (`app.use(rateLimit(...))` in `backend/src/app.ts`, mounted before routing) applies to every request the process handles, including `GET /metrics`, `GET /api/v1/health`, and `GET /openapi.json`: nothing is exempt from it. A route in one of the other rows sits behind both the global limiter and its own, stricter one; whichever trips first returns the 429.

"Client IP" in the table is `req.ip`. By default (`TRUST_PROXY` unset) that is the address of the socket peer, and an `X-Forwarded-For` header sent by a client is ignored, so it cannot change which bucket a request lands in. Behind a reverse proxy (the Traefik deployment) the peer is the proxy, so every client would share one bucket; set `TRUST_PROXY` to the number of proxy hops in front of the backend so `req.ip` becomes the real client address. See [Behind a reverse proxy](#behind-a-reverse-proxy-trust_proxy) below.

Browser calls other than the live tail stream reach the backend through the frontend's `/bff` proxy, so their socket peer is the frontend container. The proxy forwards exactly one `X-Forwarded-For` value, the rightmost entry of the header it received (the one Traefik appended), and none when the header is absent or that entry is not an IP address; with `TRUST_PROXY=1` (one hop, the frontend or Traefik) `req.ip` is that client address. Server-side calls of the frontend send no such header and share the frontend container's bucket. This relies on the frontend being reachable only through Traefik: a caller that reaches the frontend directly sets the header itself and so chooses its rate-limit key. Outside that setup the consequence differs: with `TRUST_PROXY` unset (the standalone `docker-compose.prod.yml`, which publishes ports 3000 and 4000 on the loopback interface only and sets no `TRUST_PROXY`) the backend ignores the forwarded value, so every browser API call except the live tail stream lands in the frontend container's one bucket of 200 per minute; setting `TRUST_PROXY=1` there instead lets a caller on the host itself, or one behind a proxy on the host that forwards the client's `X-Forwarded-For` on unchanged, choose its own key, because nothing in front of the frontend replaces the header.

A request over the limit gets `429 Too Many Requests` with:

- A `Retry-After` header (integer seconds until the window resets).
- A JSON body `{ "error": "<message>" }`. Only `POST /api/v1/subscriptions/:id/test`, `POST /api/v1/stream/ticket` and the natural-query routes (`POST /api/v1/query/natural` and the `queryType: "natural"` paths below) add `"retryAfter": <integer seconds>`; on every other route, read the `Retry-After` header.

### Why `/subscriptions/:id/test` gets its own limiter

`POST /api/v1/subscriptions/:id/test` dispatches a real notification through `NotificationDispatcher` on every call (see [architecture.md#alerting](architecture.md#alerting)) and is scoped to the caller's own subscriptions. Before this limiter, the route had no per-caller limit: the global limiter's 200/minute is shared across every request from an IP (all callers behind it, all routes), not a per-user budget for this one write path, so a single authenticated caller could still flood their own notification channel well within the global budget. The limiter is:

- **Keyed per user, not per session or IP.** The route requires auth already; a `requireAuthMiddleware` step resolves the caller's session to a user id and runs *before* the limiter, so:
  - an unauthenticated or invalid request gets `401` from that step and never reaches the limiter, so it never creates a bucket (closes an otherwise-unbounded key space: without auth resolved first, any caller-supplied bearer string would get its own budget for free);
  - two sessions of the same user (e.g. two logged-in devices) share one budget, since logging in again is cheap and must not multiply the budget;
  - one flooding user cannot exhaust a shared office IP's budget for other users, and a user cannot dodge their own limit by rotating IP.
- **Strict by default** (5 requests / 5 minutes): this is a "verify the channel is wired up" action, not a normal write path.
- **Configurable via env**, per the design constraint that a too-strict limit here should never require a code change to loosen: set `NOTIFICATION_TEST_RATE_LIMIT_WINDOW_MS` (milliseconds) and `NOTIFICATION_TEST_RATE_LIMIT_MAX` (requests per window) in the backend environment. Defaults live in `backend/src/config/index.ts` and are documented in [configuration.md](configuration.md).
- **Not part of the delivery budget.** Incident delivery of one team holds at most 10 notification requests in flight at once (see [Subscription config shape](#subscription-config-shape)); this route's send does not use those slots, so a caller's test send is never queued behind an incident's deliveries. Its only per-caller bound is this limiter.

### Why natural-language queries get their own limiter

The three routes that can call the LLM share one per-user bucket: `POST /api/v1/query/natural`, and `POST /api/v1/logs/search` / `GET /api/v1/logs` when the request asks for `queryType: "natural"` (the query service only calls the model for that query type, and every model call is bounded by its own retries but not by a request budget). Translation is far more expensive per request than a SQL search, and the global IP-keyed limiter neither distinguishes the caller from the rest of their network nor caps this one expensive path, so a single authenticated user could run the shared model hard well within the global budget. The limiter is:

- **One bucket per user across all three paths.** One `express-rate-limit` instance keyed by the resolved user id; rotating between the paths does not multiply the budget, and SQL search (absent or `"sql"` query type) never enters the bucket and is never limited by it.
- **Counted only for authenticated callers.** The gate resolves the session before counting, so an unauthenticated or invalid request gets its usual `401` and never creates a bucket; the caller id, not the session or the IP, keys the bucket.
- **Counted on arrival, before schema validation.** A request that asks for `queryType: "natural"` consumes a slot even if the handler then rejects its body with `400`; otherwise rejecting bodies would be a free warm-up of the exact route the limit protects.
- **Configurable via env**: `NATURAL_QUERY_RATE_LIMIT_WINDOW_MS` (milliseconds, default `60000`) and `NATURAL_QUERY_RATE_LIMIT_MAX` (requests per window, default `20`). Defaults live in `backend/src/config/index.ts` and are documented in [configuration.md](configuration.md).

Over the limit the routes answer `429 {"error": "Too many natural-language queries, try again later", "retryAfter": <seconds>}` with the `Retry-After` header, like the test-notification limiter. Pinned in `backend/tests/integration/natural-query-limit.test.ts`.

### Why stream tickets get their own limiter

`POST /api/v1/stream/ticket` writes one short-lived entry to Redis per call, and the live tail asks for a new ticket before every connection, reconnects included. Only the global IP-keyed limiter bounded it, which neither separates a user from the rest of their network nor stops one user with several sessions or tabs from issuing tickets without a per-user budget. The limiter is keyed by the resolved user id and mounted behind the same authentication step as the test-notification limiter, so an unauthenticated or invalid request gets `401` and never creates a bucket, and all sessions of one user share one budget. The default (30 per minute) is far above what one live tail needs (the client backs off from 1 s up to 30 s between reconnects, and an edit of a live tail filter reconnects the stream, so it takes one ticket too, after a 250 ms debounce in `frontend/src/components/logs/live-tail.tsx`) and is configurable with `STREAM_TICKET_RATE_LIMIT_WINDOW_MS` and `STREAM_TICKET_RATE_LIMIT_MAX`. Over the limit the route answers `429 {"error": "Too many stream tickets, try again later", "retryAfter": <seconds>}` with the `Retry-After` header; the live tail treats a failed ticket request as a failed connection and retries with its backoff. The cap on open streams per user (`MAX_STREAMS_PER_USER`) is separate: it bounds concurrent connections, not ticket requests. Pinned in `backend/tests/integration/stream-ticket-limit.test.ts`.

### Global, ingest, and auth limiters (pre-existing)

The global, ingest, and auth limiters already existed before the per-user limiters above were added; this page documents their current, unchanged behavior rather than introducing them. All three are keyed by client IP (`express-rate-limit`'s default `keyGenerator`) and their limits are hardcoded, not env-configurable. Widening that to match the notification-test limiter's env-configurability is a reasonable follow-up but is out of scope here.

### Behind a reverse proxy (`TRUST_PROXY`)

The global, ingest, and auth limiters (and the notification-test limiter's unauthenticated fallback) key on `req.ip`. `TRUST_PROXY` is the opt-in setting that tells the backend which proxies to believe when it derives that address from `X-Forwarded-For`:

- **Unset (default): no proxy is trusted.** `req.ip` is the socket peer. A request carrying a forged `X-Forwarded-For` is keyed on the peer, not on the header. Behind a proxy this puts all clients in one bucket, and `express-rate-limit` logs `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` when it sees the header.
- **A hop count** (`1`, `2`, ... up to `10`): trust that many proxies counted from the backend. `req.ip` is the address the outermost trusted proxy saw. `1` fits Traefik alone in front of the backend, which is the production setup (no CDN or other proxy in front of Traefik). Use `2` only if a CDN or another proxy sits in front of Traefik and Traefik is configured to trust it (its entrypoint `forwardedHeaders.trustedIPs`); a count larger than the real number of hops lets a client choose its own key. `10` is the upper bound: no deployment has more proxies than that, and a larger number would only be a way to trust every hop. Non-integers, negative numbers and counts above `10` fail startup.
- **`loopback`**, or a **comma-separated list of proxy IPs/CIDRs**: trust only those peers. Ranges must be narrow: an IPv4 prefix shorter than `/8` and an IPv6 prefix shorter than `/32` are rejected, and so is any IPv6 range that contains the IPv4-mapped block `::ffff:0:0/96` (for example `::/32` or `::ffff:0:0/96`), because Express compares an IPv4 peer against IPv6 ranges in that form and would trust every IPv4 address. A mapped range such as `::ffff:10.0.0.0/104` is read as the IPv4 range of prefix length minus 96 and follows the `/8` bound. A list that is not narrow enough to be a set of proxies is an operator choice this check cannot judge; keep it to the proxy addresses.
- **`true` is rejected at startup**: it trusts every `X-Forwarded-For` entry, so any client could pick its own rate-limit key. The values with the same effect that the bounds catch are rejected too: a hop count above `10`, and any entry broader than the bounds or containing the IPv4-mapped block (`0.0.0.0/0`, `::/0`, each entry of `0.0.0.0/1,128.0.0.0/1`, `::ffff:0:0/96`). A list of narrow ranges that together cover everything, and a hop count above the real number of proxies, are not caught (see the bounds above). The error names the rejected value and the rule. A value that is not one of the forms above, including an IPv6 spelling Express cannot parse (such as `::1.2.3.4`), also fails startup with an `Invalid configuration` error.

`docker-compose.traefik.yml` sets `TRUST_PROXY` to `1` (override with the `TRUST_PROXY` variable in the compose env file). Two limits of that default:

- The compose line is `${TRUST_PROXY:-1}`, so an empty `TRUST_PROXY=` in the env file still falls back to `1`. To turn trust off in that compose file, set `TRUST_PROXY=0` (a hop count of zero trusts nothing).
- Other containers on the shared external `traefik` network can reach the backend directly, and with a hop count they could choose their own key by sending `X-Forwarded-For`. Trusting the Traefik network as a CIDR list (the subnet that `docker network inspect traefik` reports) only narrows this to peers on that network, which is exactly the set in question, so it does not close it. Closing it means trusting Traefik's own address only: give Traefik a static `ipv4_address` on the `traefik` network and list that one IP, or put the backend on a network it shares with Traefik alone. Such a list must also contain the frontend container's address on every network it shares with the backend (`traefik` and `telerithm-internal`; Docker DNS may resolve `backend` on either, so confirm the peer in the backend's request log): the `/bff` proxy is the socket peer of every browser API call except the live tail stream, and without it in the list the backend ignores the forwarded value and all `/bff` traffic shares the frontend's one bucket. The hop count is the default because it needs no knowledge of the Docker network.

`GET /api/v1/health` is deliberately not exempt from the global limiter. The Docker healthcheck polls the backend directly on `localhost` with no `X-Forwarded-For`, so with `TRUST_PROXY` set it is keyed on the loopback address and a client exhausting its own bucket cannot starve it. The three dependency pings behind it run at most once per 5 seconds per backend process (Health check freshness above), so a caller hammering the endpoint no longer multiplies the pings, but it still spends request handling: exempting the route would let any caller do that without bound.
