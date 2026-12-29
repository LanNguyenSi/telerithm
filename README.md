# Telerithm

**AI-powered log analytics for self-hosted teams.**

[![CI](https://github.com/LanNguyenSi/telerithm/actions/workflows/ci.yml/badge.svg)](https://github.com/LanNguyenSi/telerithm/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Telerithm turns plain-language questions into structured queries over your logs. Instead of grepping millions of lines or hand-writing SQL, you ask _"show me payment errors from the last hour"_ and the AI translates it into filters, a time range, and a search plan you can review and edit. Self-hosted, single-tenant by default, OpenAI-compatible (cloud or local LLM). Backend is Node.js/Express with Prisma over PostgreSQL and ClickHouse for log storage; frontend is Next.js. See [docs/architecture.md](docs/architecture.md) for how the pieces fit together.

![The Telerithm Logs view: a natural-language log query ('Show me payment failures from the last hour') with level, service, and host filters plus an execution summary.](docs/img/logs.png)

## Key features

- Natural-language search with an editable AI-generated filter plan
- Real-time SSE log streaming, Today view, log detail with surrounding context
- Saved views, faceted search, histograms, automatic pattern clustering
- Log ingestion over HTTP: structured JSON entries or raw JSON, syslog (RFC 5424/3164) and plain-text lines, with reference shippers for Docker container logs
- Alert incidents (acknowledge, resolve, reopen and the timeline are reachable through the API only, no web control), alert rules (create, edit, enable or disable and delete in the web interface; mute and unmute through the API only), log source creation in Settings, maintenance windows (through the API only, no web control), and notification channels for Webhook, Slack and Microsoft Teams
- Error grouping with fingerprinting, and an assignment workflow that is reachable through the API only (the web interface neither shows nor sets an assignee)
- Team management with RBAC (Owner, Admin, Member, Viewer), invites, and an admin API; single-tenant by default, optional multi-tenant via config flag
- Prometheus metrics endpoint (`/metrics`) covering HTTP, ingest, alert, SSE, and NLQ stats, behind the `METRICS_TOKEN` bearer token (unset: endpoint disabled)

**Planned:** email delivery (new Email subscriptions are rejected until a mail transport exists), escalation policies (schema exists, evaluation not yet wired), AI root-cause analysis, anomaly detection, custom dashboards, SSO/OIDC, per-source retention (logs currently expire after a fixed 30 days), `telerithm` CLI.

## Quick start

**Live demo (no install):** [demo.telerithm.cloud](https://demo.telerithm.cloud)

**Self-host:**

Prerequisites: Docker Engine 20.10+, Docker Compose v2, and make. To run the backend or frontend outside Docker (`make setup`, `npm run dev`) you also need Node.js 22.9 or newer. The local stack needs no Traefik; [DEPLOYMENT.md](DEPLOYMENT.md) covers production.

```bash
git clone https://github.com/LanNguyenSi/telerithm.git
cd telerithm
make init
```

That builds the stack and starts everything on Docker:

| Service  | URL                         |
| -------- | ---------------------------- |
| Frontend | http://localhost:3000        |
| Backend  | http://localhost:4000        |
| API docs | http://localhost:4000/docs   |

The local stack is for your own machine only: every port it publishes (the backend and frontend above, plus Postgres, ClickHouse and Redis with default or no credentials) is bound to the loopback interface, so nothing is reachable from the rest of your network; to reach the stack from another machine, use an SSH tunnel (`ssh -L 3000:localhost:3000 -L 4000:localhost:4000 <host>`).

The stack starts empty (no demo data), and sources are created through the API. The steps below use `jq` and bash. No step puts a token, a key or a password in curl's arguments: any local process reads a command line through `ps` or `/proc/<pid>/cmdline`, so the secrets reach curl through a curl config on a file descriptor (`--config <(printf ...)`, which is how `scripts/collect-docker-logs.sh` and `scripts/setup-sources.sh` send them too; `printf` is a shell builtin, so the value never enters any process's argv) or on stdin (`--data-binary @-`), and the password and the ingest key are typed into `read -rs`, which neither echoes them nor writes them to the shell history. See [scripts/README.md](scripts/README.md#configuration-options) for the same rule in the scripts.

1. Create an account and keep its session token. The local stack allows open signup, and the address `admin@telerithm.local` becomes the instance admin (signing up at http://localhost:3000/register and then calling `POST /api/v1/auth/login` also works):

   ```bash
   # read -rs asks for the password without echoing it (bash and zsh), and the
   # terminal echoes again also when the prompt is left with Ctrl-C.
   printf 'Password (at least 6 characters): '; IFS= read -rs PW; echo
   ```

   Then, once the password is entered:

   ```bash
   # jq -j builds the body with no trailing newline (the same bytes the -d form
   # sent), and --data-binary @- hands that body to curl on stdin.
   TOKEN=$(jq -jnc --arg email 'admin@telerithm.local' --arg pw "$PW" --arg name 'Admin' \
     '{email: $email, password: $pw, name: $name}' \
     | curl -s -X POST http://localhost:4000/api/v1/auth/register \
         -H "Content-Type: application/json" --data-binary @- | jq -r .token)
   unset PW
   ```

2. Look up your team:

   ```bash
   TEAM_ID=$(curl -s \
     --config <(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN") \
     http://localhost:4000/api/v1/teams | jq -r '.teams[0].id')
   ```

3. Create a source. Use `.source.id` and `.source.apiKey` from the response in the next step:

   ```bash
   curl -s -X POST http://localhost:4000/api/v1/sources \
     --config <(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN") \
     -H "Content-Type: application/json" \
     -d "{\"teamId\":\"$TEAM_ID\",\"name\":\"demo\",\"type\":\"HTTP\"}"
   ```

4. Send a log. Put `.source.id` into the first line; the key (`.source.apiKey`) is typed at the prompt, so it stays out of the shell history:

   ```bash
   export SOURCE_ID='<source id from the response above>'
   printf 'Ingest API key: '; IFS= read -rs API_KEY; echo
   ```

   Then, once the key is entered:

   ```bash
   curl -X POST "http://localhost:4000/api/v1/ingest/$SOURCE_ID" \
     --config <(printf 'header = "X-API-Key: %s"\n' "$API_KEY") \
     -H "Content-Type: application/json" \
     -d '{"logs":[{"level":"error","service":"payment","message":"Payment authorization failed for order 4721","fields":{"status_code":502,"amount":189.50}}]}'
   ```

5. Ask a question:

   ```bash
   curl -s -X POST http://localhost:4000/api/v1/query/natural \
     --config <(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN") \
     -H "Content-Type: application/json" \
     -d "{\"teamId\":\"$TEAM_ID\",\"query\":\"payment errors in the last hour\"}"
   ```

## Usage

`POST /api/v1/query/natural` with `Authorization: Bearer <token>` and `{"teamId":"...", "query":"payment errors in the last hour"}` returns the AI's structured plan:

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

The frontend renders this as editable filter chips plus a timeline view, so you can refine the AI's interpretation before running the search. If `OPENAI_API_KEY` is unset, Telerithm falls back to a deterministic heuristic translator (no LLM call, no cloud dependency). All API endpoints live under `/api/v1`; the app also serves `GET /metrics`, `GET /docs` (Swagger UI) and `GET /openapi.json` at the root. See [docs/api.md](docs/api.md) for the route groups and the routes the OpenAPI spec does not cover yet, and `GET /openapi.json` for the machine-readable spec of the rest.

## Documentation

| If you want to...                                            | Read                                         |
| ------------------------------------------------------------- | --------------------------------------------- |
| Read the pitch and roadmap                                    | [telerithm.cloud](https://telerithm.cloud)    |
| Understand the ingestion + AI pipeline                        | [docs/architecture.md](docs/architecture.md)  |
| Configure env vars, ingestion sources, LLM provider           | [docs/configuration.md](docs/configuration.md) |
| Write better natural-language queries, see prompt patterns    | [docs/queries.md](docs/queries.md)            |
| See the REST API route groups and rate limits per route group | [docs/api.md](docs/api.md)                  |
| Run on a VPS with Traefik + SSL                                | [DEPLOYMENT.md](DEPLOYMENT.md)                |
| Run a local LLM (llama.cpp, Ollama) instead of cloud            | [LOCAL_LLM.md](LOCAL_LLM.md)                  |
| Use the JavaScript/TypeScript client SDK                      | [packages/sdk-js/README.md](packages/sdk-js/README.md) |
| Find cross-file invariants (authz, tenant scoping, compose drift, ClickHouse limits) | [docs/okf/index.md](docs/okf/index.md) |

## Development and contributing

```bash
cd backend && npm test              # vitest unit and integration tests
cd backend && npx tsc --noEmit      # type check
cd backend && npm run lint && npm run format:check
cd frontend && npm run lint && npx tsc --noEmit && npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow. Release notes live in [CHANGELOG.md](CHANGELOG.md) (app) and [packages/sdk-js/CHANGELOG.md](packages/sdk-js/CHANGELOG.md) (SDK, versioned independently).

## License

[MIT](LICENSE)
