# Deployment Guide

## Prerequisites

1. **VPS with Traefik already running**
   - Docker network `traefik` exists
   - Traefik configured with Let's Encrypt cert resolver named `letsencrypt`
   - Ports 80 and 443 handled by Traefik

2. **DNS configured**
   - Your domain → A record → VPS IP

3. **Docker & Docker Compose installed**
   - Docker Engine 20.10+
   - Docker Compose v2

## Initial Setup

### 1. Clone Repository

```bash
cd /root/git
git clone https://github.com/LanNguyenSi/telerithm.git
cd telerithm
```

### 2. Create Production Environment File

```bash
cp .env.production.example .env.production
nano .env.production
```

**Required variables:**

- `POSTGRES_PASSWORD`: Strong password for PostgreSQL. `.env.production.example` ships the line empty and compose refuses to start with it empty. Use letters and digits (for example the output of `openssl rand -hex 24`): the value is inserted unescaped into `DATABASE_URL`, so characters that are special in a URL break it. On a host whose database already exists, do not just edit this line, see [Rotating the PostgreSQL password](#rotating-the-postgresql-password).
- `ADMIN_EMAIL`: Email of the instance admin. With `REGISTRATION_MODE=approval` or `invite-only`, the account registered with this address is the only one that becomes active (and instance admin) without approval; with the line empty, nobody becomes admin: no account can be approved and nobody can log in. `.env.production.example` ships the line empty (`ADMIN_EMAIL=`), so open the file and set your own address before the first start. Addresses are not verified, so register that account right after the first start, before the instance is reachable by others.

**Optional:**

- `OPENAI_API_KEY`: Enables LLM-backed natural-language search; leave the line in `.env.production` but empty (`OPENAI_API_KEY=`) for the heuristic fallback. The line must exist: `docker-compose.traefik.yml` interpolates `${OPENAI_API_KEY}` bare, so a missing line makes `make deploy` refuse (an empty value passes). `docker-compose.traefik.yml` hardcodes `OPENAI_BASE_URL` to Groq (`https://api.groq.com/openai/v1`) and `OPENAI_MODEL` defaults to `openai/gpt-oss-120b`, so the key must be a Groq key. `OPENAI_MODEL` in the deploy environment overrides the model. To use another provider, edit the `OPENAI_BASE_URL` line in the backend service and set `OPENAI_MODEL` to a model of that provider. For a local LLM, see [LOCAL_LLM.md](LOCAL_LLM.md)

**Registration defaults:**

- `REGISTRATION_MODE=approval` is the recommended production default
- Use `invite-only` to disable public signup entirely
- Use `open` only for demos or trusted internal environments

Only the variables referenced in the backend `environment:` block of `docker-compose.traefik.yml` reach the container: `POSTGRES_PASSWORD`, `TRUST_PROXY`, `LOG_LEVEL`, `REGISTRATION_MODE`, `ADMIN_EMAIL`, `OPENAI_API_KEY`, `OPENAI_MODEL` and `METRICS_TOKEN`. `.env.production` is only used to fill in those references. To set any other backend variable from [docs/configuration.md](docs/configuration.md) (for example `MULTI_TENANT` or `WEBHOOK_HOST_ALLOWLIST`), add a line for it to that block.

### 3. Configure Domain

Update `docker-compose.traefik.yml`, replacing every occurrence of the default domain (`demo.telerithm.cloud`) with yours:

```bash
sed -i 's/demo.telerithm.cloud/yourdomain.example/g' docker-compose.traefik.yml
```

The backend `CORS_ORIGINS` value also lists a secondary `play.telerithm.cloud` origin; edit it to match your domain(s).

This edit changes a tracked file, and `make deploy`, `make deploy-backend` and `make deploy-frontend` refuse to run while a tracked file has local changes (they never stash or discard them). Commit the edit on the server checkout (`git commit -am "Set production domain"`); the deploy targets then run `git pull --rebase origin master`, which replays that commit on top of the new upstream commits. If the rebase hits a conflict in the lines you edited, it stops and the deploy does not continue: resolve it with git, then deploy again.

The deploy targets run on `master` only: each one runs `git pull --rebase origin master` and builds that tree, so the server checkout has to be on the `master` branch (`git switch master`) before you deploy. A run from any other branch is refused before anything is pulled, and the match is exact, so a branch like `master-fix` is refused and a tag named `master` is not what is checked. Keep the server checkout on `master` and make the domain edit as a commit there. Local commits you made on another branch (a domain edit you already committed there, for example) have to be carried over to `master` first (`git switch master`, then `git cherry-pick <commit>`): the deploy builds `master`, so a commit left on the other branch is not deployed and the server ships the repository's defaults.

`docker-compose.prod.yml` is the non-Traefik reference variant and is not what `make deploy` or the steps below use. It has its own Compose project name (`telerithm-standalone`), so running it from the production checkout does not touch the production containers or volumes; it also does not carry the production-only settings (Traefik labels, `OPENAI_*`, `TRUST_PROXY`). Its published ports are bound to the loopback interface only (backend `127.0.0.1:4000:4000`, frontend `127.0.0.1:3000:3000`), so this variant serves plain HTTP reachable only from the host itself, never from the rest of the network. To publish it you have to put a TLS-terminating reverse proxy on the same host in front of it; that proxy reaches the services over `127.0.0.1`. A reverse proxy running in its own container cannot reach the host's loopback ports, so it has to share a Docker network with these services and route to the container addresses (`backend:4000`, `frontend:3000`) instead. Without `TRUST_PROXY` the backend keys its rate limits on the socket peer, so every browser API call except the live tail stream goes through the frontend's `/bff` proxy and shares the frontend container's one bucket of 200 requests per minute; setting `TRUST_PROXY=1` there would let a caller on the host itself, or one behind a proxy on the host that forwards `X-Forwarded-For` on unchanged, choose its own key with that header (see [Rate limiting](docs/api.md#rate-limiting)). It takes its public URLs from two variables in `.env.production` instead of from edits to the file: `PUBLIC_API_URL` (the public API base, for example `https://telerithm.example.com/api/v1`, baked into the frontend image at build time, so rebuild the frontend after changing it) and `CORS_ORIGINS` (the browser origins the backend accepts, comma separated). Without them that file builds the frontend against `http://localhost:4000/api/v1` and accepts only `http://localhost:3000`. `docker-compose.traefik.yml` ignores both variables; it has the domain and origins written into the file, as described above.

`POSTGRES_PASSWORD` is not one of those defaulted variables: both compose files now refuse to start without it. In both files, both places that use it (the `postgres` service environment and the backend `DATABASE_URL`) interpolate it with the `:?` form, so `docker compose -f docker-compose.prod.yml --env-file .env.production up` and the same command on `docker-compose.traefik.yml` (the deployed variant, and the one used above) stop with `POSTGRES_PASSWORD must be set in .env.production` (prod.yml) or `POSTGRES_PASSWORD must be set (.env.production for make deploy, .env for relay deploys)` (traefik.yml) instead of going on with a password that is unset: `docker-compose.prod.yml` used to fall back to a password that is public with the repository, and `docker-compose.traefik.yml` used to interpolate the bare `${POSTGRES_PASSWORD}`, which only warned that the variable is not set and rendered an empty password (`POSTGRES_PASSWORD: ""` and `postgresql://telerithm:@postgres...`). `make deploy`, `make deploy-backend` and `make deploy-frontend` check this themselves, before pulling and again right after the pull (the pull can bring in a compose file that references a new variable), and always before building or recreating anything: they run `docker compose -f docker-compose.traefik.yml --env-file .env.production config --quiet` (the `deploy-preflight` target before the pull, and the same recipe text expanded inline in the deploy recipe after it, so the check that runs after the pull is the one the parent make parsed before it and a pulled Makefile cannot rename, empty or weaken it) and refuse, naming what is missing and without printing the rendered config, when `.env.production` does not exist, when that command fails, or when it reports a `variable is not set` warning for any other variable the file references. Before that check they refuse, without calling Docker, a `POSTGRES_PASSWORD` of `change-me` (also quoted), the placeholder that earlier versions of `.env.production.example` shipped, and point to [Rotating the PostgreSQL password](#rotating-the-postgresql-password). That check reads `.env.production` only (of several assignments the last one counts) and compares the text of that line, so a value that only becomes `change-me` through interpolation passes: a `POSTGRES_PASSWORD` set in the shell wins over the file in compose and is not looked at, and neither `scripts/backup.sh`, a `docker compose` command you type nor a relay deploy runs it. A relay deploy (plain `docker compose` on `.env`, see "Updating") gets the same refusal from the required interpolation itself, so the variable has to be in `.env` there too. `scripts/compose-required-password.test.sh` (a CI step) fails when a default or a bare use comes back into either line of either file; the `PUBLIC_API_URL` and `CORS_ORIGINS` fallbacks described in the paragraph above are unchanged.

Removing that fallback from `docker-compose.prod.yml` is not a password rotation. A `telerithm-standalone_pgdata` volume created while the fallback was still in the file has the role's password set to `telerithm` on disk, and `POSTGRES_PASSWORD` reaches Postgres only when the data directory is initialised (see "Rotating the PostgreSQL password"), so a newly chosen value leaves the role on the public password and the backend cannot sign in with it. Bring such a host up in two steps. First put `POSTGRES_PASSWORD=telerithm`, the password the existing volume accepts, in `.env.production`; that is unavoidable now anyway for the commands in this document, because Compose interpolates the file before them and so refuses them without the variable. That refusal is not every subcommand: measured with the variable unset, a host that gives the project name the way the project name note under "Verify Deployment" below allows (`COMPOSE_PROJECT_NAME` in the server shell or in the `--env-file`, or `-p <old prefix>` on the command line) gets past it in part: with `COMPOSE_PROJECT_NAME` set, `exec`, `ps` and `logs` work against a running stack, with `-p` only `exec` does, and `up` and `config` stop with the message above in every form. Then follow "Rotating the PostgreSQL password" with `-f docker-compose.prod.yml --env-file .env.production` in place of the `docker-compose.traefik.yml` form its commands use: all four steps transfer, step 1 included, which runs `psql` inside the container over the local socket the way that section already relies on, so it does not need the new value in the file yet.

### 4. Build & Start Services

```bash
docker compose -f docker-compose.traefik.yml --env-file .env.production up -d --build
```

This will:

- Create PostgreSQL, ClickHouse, Redis containers (internal network)
- Build backend & frontend with production configs
- Connect to Traefik for SSL/routing
- Initialize the ClickHouse schema from `backend/clickhouse/init.sql`, on the first start only (see [Updating](#updating))

### 5. Initialize Database

The backend container applies the committed Prisma migrations (`backend/prisma/migrations`) on every start, before it starts the server (`backend/entrypoint.sh` runs `backend/scripts/migrate.sh`). On a new installation the empty database gets the whole schema from them, so no manual step is required; [Database migrations](#database-migrations) describes what the step does with an existing database. The demo seed the entrypoint also invokes creates the demo data (demo admin user, team, source) only when `SEED_DEMO_DATA=true` is set; unset or any other value skips it, in every environment. The compose files in this repository pass neither `SEED_DEMO_DATA` nor `SEED_DEMO_PASSWORD` to the backend, so opting in needs an explicit `environment` entry on the backend service. The demo admin gets the password from `SEED_DEMO_PASSWORD` (at least 6 characters, at most 72 bytes, and not the old public `demo123`, which the seed refuses); unset or empty, the seed generates a random one and prints it once, when it creates the user, in the backend container log (`docker compose logs backend`), so treat that log as sensitive. There is no password change function and the seed never replaces a generated password, so to choose the password set `SEED_DEMO_PASSWORD` before the first start; to get rid of the account, unset `SEED_DEMO_DATA` and have an administrator disable the user (`PUT /api/v1/admin/users/:id` with `{"disabled": true}` and an administrator's bearer token, which also ends its sessions). If the demo user is the only administrator, register the address set in `ADMIN_EMAIL` first (it becomes an administrator), or sign in as the demo user and disable it that way. Do not delete the row by hand: team and other records reference it. A demo user that an older release seeded still has the public password `demo123`. The seed warns about it at every start only when `SEED_DEMO_DATA=true` is set, which no compose file in this repository does; on every other installation check for `demo@telerithm.dev` yourself (for example in the admin user list). Starting the backend once with `SEED_DEMO_DATA=true` and `SEED_DEMO_PASSWORD` set replaces that password and deletes the user's sessions (a demo user with any other password is never touched); with `SEED_DEMO_DATA=true` still set and the user deleted, the next start would create a new ADMIN demo user and then fail on the existing team slug, so unset the variable and disable the user instead of deleting it. Check that services are healthy:

```bash
# Wait for services to be healthy (30-60 seconds)
docker compose -f docker-compose.traefik.yml --env-file .env.production ps

# The migration step logs its decisions with the prefix "migrate:"
docker compose -f docker-compose.traefik.yml --env-file .env.production logs backend | grep 'migrate:'
```

### 6. Verify Deployment

```bash
# Check service health
docker compose -f docker-compose.traefik.yml --env-file .env.production ps

# Test endpoints
curl https://yourdomain.example/api/v1/health
curl https://yourdomain.example
```

Compose project names are fixed in the files: `docker-compose.traefik.yml` sets `name: telerithm`, which is the name the stack already had when it was cloned into a directory called `telerithm` as in step 1, so the containers, the `telerithm_telerithm-internal` network and the `telerithm_pgdata`, `telerithm_chdata` and `telerithm_redisdata` volumes keep their names. If your checkout directory has another name, your volumes carry that prefix instead; run `docker volume ls` before the first deploy of a version that sets the name, and move the data or keep the old name by adding `COMPOSE_PROJECT_NAME=<old prefix>` (for example `COMPOSE_PROJECT_NAME=myapp` for volumes called `myapp_pgdata`) to `.env.production`. Compose reads that variable from the `--env-file` and it overrides `name:` in the file; `make deploy` and `scripts/backup.sh` both pass `.env.production`, so they pick it up, while a compose command you type without `--env-file .env.production` does not and would use `telerithm`. With such an override, add `--env-file .env.production` (or `-p <old prefix>`) to every `docker compose` command in this document, or export `COMPOSE_PROJECT_NAME` in the server shell. The local `docker-compose.yml` uses `name: telerithm-dev`, so it can run on the same machine without replacing the production containers.

## Architecture

Traefik routes requests under `/api` to the backend and everything else to the frontend. The browser reaches the backend in two ways: the live tail opens its event stream on `/api/v1/stream/logs` directly (with a one-time ticket it fetched through `/bff`), and every other API call goes to the frontend's `/bff` proxy (outside `/api` on purpose, so Traefik sends it to the frontend), which forwards it to `INTERNAL_API_BASE_URL` with the session token from the httpOnly cookie. Backend and frontend join both the external `traefik` network and `telerithm-internal`; the datastores join only `telerithm-internal`, and only the backend uses them. The diagram shows these connections.

```mermaid
flowchart TD
  NET[Internet] --> TRAEFIK["Traefik (ports 80/443, Let's Encrypt)"]
  subgraph internal ["telerithm-internal network"]
    BE["backend:4000"]
    FE["frontend:3000"]
    PG[("postgres:5432")]
    CH[("clickhouse:8123")]
    RD[("redis:6379")]
  end
  TRAEFIK -->|"yourdomain/api<br/>(browser: live tail stream only)"| BE
  TRAEFIK -->|"yourdomain/ (pages and the /bff API proxy)"| FE
  FE -->|"server side and /bff: INTERNAL_API_BASE_URL<br/>http://backend:4000/api/v1"| BE
  BE --> PG
  BE --> CH
  BE --> RD
```

**Security:**

- PostgreSQL, ClickHouse, Redis are NOT exposed to the internet
- Only backend/frontend are connected to the Traefik network
- All services communicate via internal Docker network

### Security model

- **Credentials.** Users authenticate with opaque session tokens (`sess_...`), valid for 7 days; the frontend keeps the token in an httpOnly cookie. Postgres stores only the SHA-256 (hex) of a session token and of a team invite token (`inv_...`), never the token itself, so a query on the database or a `pg_dump` backup made after the migration `20261219150000_hash_session_and_invite_tokens` yields no usable session or invite (a file-level copy can still hold old values, see "The deliberate exceptions" under [Database migrations](#database-migrations)). Both tokens are 90 random bits, so an unsalted hash is enough and the lookup stays a plain index read. An invite token is visible once, in the response that creates it; the invite list shows neither the token nor its hash. Each log source has one API key, which is accepted only for ingest into that source (`X-API-Key` on `/api/v1/ingest/:sourceId`). Postgres stores only the SHA-256 (hex) of that key and a masked display hint such as `lf_****a7c1` (the migration `20261219160000_hash_log_source_keys`), never the key, and the backend hashes the presented key before the lookup, so the stored hash is not a working key. A key is visible once, in the response that creates the source or rotates its key; no route and no page shows it again, the Settings list shows the hint only (to OWNER and ADMIN), and a key that was not saved is replaced by a rotation (`POST /sources/:id/rotate-key`). A generated key is 24 hex digits of a v4 UUID (90 random bits, 74 once the last four digits of the hint are known), so an unsalted hash is enough; no route accepts a key chosen by the user, but a key someone wrote into the table by hand before the migration is hashed as it is and may be weak, so rotate such a source.
- **Browser API proxy.** Client components never receive the session token. They call `/bff/<api path>` on the frontend, and that route handler (`frontend/src/app/bff/[...path]/route.ts`) reads the httpOnly cookie, attaches `Authorization: Bearer` and forwards to `INTERNAL_API_BASE_URL`. It answers 401 without the cookie and 403 without the `x-telerithm-proxy: 1` header (a cross-site page cannot send that header, since the proxy answers the CORS preflight with 405), and refuses path segments that could leave the API path and bodies over 1 MiB. There is no exception: the live tail on the logs page asks `POST /bff/stream/ticket` for a one-time ticket (32 random bytes, 60 seconds, consumed by its first use, kept hashed in Redis) and opens its `EventSource` on the backend with `?ticket=`, so the session token appears in no page, no URL and no log. The backend no longer accepts `?token=`.
- **Response headers.** Every response of the frontend (pages, `/_next/static` assets and `/bff` answers) carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`, set in `frontend/next.config.mjs`, so the app cannot be framed by another site; the policy deliberately holds no `script-src`, because the page runs an inline theme script.
- **Client address behind the proxy.** The proxy forwards one `X-Forwarded-For` value to the backend, the rightmost entry of the header it received (the one Traefik appended), and nothing when the header is missing or that entry is not an IP address; with `TRUST_PROXY=1` the backend keys its rate limits on it. This assumes the frontend is reachable only through Traefik: a caller that reaches port 3000 directly can set the header and so choose its own rate-limit key. A `TRUST_PROXY` given as a list of proxy addresses must include the frontend container's address on every network it shares with the backend (`traefik` and `telerithm-internal`; Docker DNS may resolve `backend` on either, so confirm the peer in the backend's request log), otherwise the backend ignores the forwarded value and all `/bff` traffic shares one bucket; the standalone `docker-compose.prod.yml` sets no `TRUST_PROXY` and so has that one shared bucket.
- **Roles.** The instance role (`USER` or `ADMIN`) gates the `/api/v1/admin/*` routes; only the `ADMIN_EMAIL` account gets `ADMIN` at signup, and an existing admin can grant it through `PUT /api/v1/admin/users/:id`. Team roles (`OWNER`, `ADMIN`, `MEMBER`, `VIEWER`) gate team-scoped routes and do not grant access to `/admin/*`. The frontend decides who sees the admin pages (and the Admin link) from `GET /api/v1/auth/me`, which reads the role from the database; the readable `telerithm_user` cookie only feeds the name and email in the UI and is never used for authorization, so editing it in the browser changes nothing.
- **Stored secrets.** Neither source API keys nor session and invite tokens are stored in clear text any more, but a database backup still holds every user's data and password hashes, so treat it as a secret. A backup taken before the migrations `20261219150000_hash_session_and_invite_tokens` and `20261219160000_hash_log_source_keys` still holds usable clear tokens and clear source keys: a source key does not expire, it is valid until the source's key is rotated or the source is deleted.
- **CORS.** `CORS_ORIGINS` applies only when `NODE_ENV` is not `development`; in development the backend accepts any origin with credentials.
- **Unauthenticated endpoints.** `/docs` and `/openapi.json` need no authentication. `GET /metrics` does: it answers `404` when `METRICS_TOKEN` is unset or empty (the default, endpoint disabled) and `401` unless the request carries `Authorization: Bearer <METRICS_TOKEN>`. `GET /api/v1/health` stays unauthenticated for its 200/503 answer, but unauthenticated it returns `{ "status": "ok" | "degraded" }` only; the per-dependency `checks` object is returned only with that same bearer token. Traefik does not route any of them (only `/api` reaches the backend), but in this setup any container on the shared `traefik` network can reach them on the backend container's port 4000.
- **Container privileges.** The runtime stage of both app images ends with `USER node` (uid 1000, the user the `node:22-alpine` base image ships), so the Node process is never root, and the `backend` and `frontend` services of all three compose files set `security_opt: ["no-new-privileges:true"]` and `cap_drop: [ALL]`: no capability is left to the container, and nothing the process execs can gain one back. Nothing here needs one: ports 3000 and 4000 are above the privileged range, the backend writes nothing under `/app` (`scripts/migrate.sh` runs `node_modules/.bin/prisma`, never `npx`, and the Prisma engines stay read-only after the build's `prisma generate`), and the only path either process writes at runtime under `/app` is `.next` (Next's own cache), copied into the image owned by `node`; the other writes of a run (npm's `~/.npm/_logs` and the Prisma CLI's `~/.cache`) land in `/home/node`, the home directory the base image ships owned by `node`. `scripts/app-containers-non-root.test.sh` (a CI step) fails when the stage an image runs ends with a root `USER` or none (the last stage of the Dockerfile, since no compose file pins a `build.target`), when the frontend image copies `.next` without handing it to that user, or when an app service loses either key or regains root (`user:`, `privileged: true` or a `cap_add`); it checks the files, not a container, so after an image change confirm it live: `docker compose -f docker-compose.traefik.yml --env-file .env.production exec backend id -u` prints `1000`.
- **Local compose file.** `docker-compose.yml` is for local machines only: all ports it publishes (backend `4000`, frontend `3000`, Postgres, ClickHouse and Redis) are bound to the loopback interface (`127.0.0.1`), with default or no credentials on the datastores, so nothing on it is reachable from the rest of the network; reach it from another machine through an SSH tunnel (`ssh -L 3000:localhost:3000 -L 4000:localhost:4000 <host>`). Its project name (`telerithm-dev`) differs from the production stack's, so starting it on the server does not replace production containers, but do not run it on a host you do not trust with those ports.

## Resource Usage

Expected memory usage (8GB VPS):

| Service    | Memory           |
| ---------- | ---------------- |
| PostgreSQL | ~100MB           |
| ClickHouse | ~500MB-1GB       |
| Redis      | ~50MB            |
| Backend    | ~100MB           |
| Frontend   | ~50MB            |
| **Total**  | **~800MB-1.3GB** |

## Updating

`make deploy` does the whole update below in one command (pull, rebuild without cache on the [pinned base images](#base-image-versions), recreate the services whose image or compose definition changed), `make deploy-backend` and `make deploy-frontend` do it for one service. All three stop before doing anything if a tracked file has local changes, and none of them stashes or discards a change. All three also run on the `master` branch only: each runs `git pull --rebase origin master` and builds that tree, so a checkout on another branch is refused first, before anything is pulled. Switch the server checkout to `master` with `git switch master` before deploying.

A deploy through deploy-panel / agent-relay builds the pulled commit once, from the build cache (the old pre-pull `--no-cache` rebuild in `.relay.yml`'s `pre_update` built the previous commit and is gone). The cache therefore decides what a deploy contains: when you suspect a stale layer or want the packages installed during the build fetched again, run on the server after the deploy `docker compose -f docker-compose.traefik.yml --env-file .env.production build --pull --no-cache` then `docker compose -f docker-compose.traefik.yml --env-file .env.production up -d` (`--no-cache` runs every build step again; `--pull` asks the registry for the pinned digest and does not move the base image, see [Base image versions](#base-image-versions); `make deploy` runs the same build). That is a manual step, not part of the relay flow.

A relay deploy reads a different env file than the commands above. agent-relay runs plain `docker compose -f <compose_file> build` and `docker compose -f <compose_file> up -d` in the app directory, with no `--env-file`, and its app config has no env-file option (an `env_file:` key in `.relay.yml` is not an accepted key and is silently dropped). Docker Compose therefore reads the checkout's `.env` there and never looks at `.env.production`. `make deploy` and the manual commands in this file read `.env.production` via `--env-file` instead.

Both files feed the same containers, so they must hold the same values. On a relay-managed host, treat `.env` as the file that counts: relay deploys read it, and the deploy-panel env editor and its secret provisioning write it. Keep `.env.production` as an identical copy for `make deploy` and the manual commands, and copy `.env` over it after every change made through the panel. A `.env -> .env.production` symlink does not keep them together: the env editor and secret provisioning replace `.env` with a regular file (write to a temp file, then rename), so the link is gone after the first save.

On a rebuilt host, and after an env change, validate from the checkout with `docker compose -f docker-compose.traefik.yml config --quiet` and `cmp .env .env.production`: the first must exit 0 and print no `variable is not set` warning (it now stops outright when `POSTGRES_PASSWORD` is missing, because both of its uses require it with the `:?` form, and a checkout with only `.env.production` still warns on every other variable the compose file references, because this command and the relay deploys read only the `.env` next to the checkout), the second must report no difference. `make deploy` runs the same check itself, before the `git pull --rebase` and again right after it, and in any case before building or recreating anything (the `deploy-preflight` target, with `--env-file .env.production`; the copy that runs right after the pull is the recipe text the parent make parsed before the pull, so a pulled Makefile cannot rename, empty or weaken it): it refuses when that command fails, when its output holds a `variable is not set` warning, or when `.env.production` is missing. A relay deploy has no such preflight; there a missing `POSTGRES_PASSWORD` is caught by the required interpolation, which makes the relay's `docker compose build` and `up` stop with that message too.

By hand (the same steps; `make deploy` additionally builds with `--pull --no-cache`, so it runs every build step again on the [pinned base images](#base-image-versions); its `up -d` is the plain one used here and by relay deploys, so Compose recreates the services whose image or compose definition changed, which after that rebuild means the app images, and leaves unchanged Postgres, ClickHouse and Redis running):

```bash
cd /root/git/telerithm
git pull --rebase origin master

# Rebuild and restart
docker compose -f docker-compose.traefik.yml --env-file .env.production build
docker compose -f docker-compose.traefik.yml --env-file .env.production up -d
```

Applying a datastore change: a deploy leaves Postgres, ClickHouse and Redis running unless their own compose definition changed. A changed image tag or digest, environment or mount of one of them recreates just that container on the next `make deploy` (or relay deploy), once. A changed file under `backend/clickhouse/config.d` or `users.d` is not a compose change, so the deploy does not restart ClickHouse for it; it is applied as described under [ClickHouse configuration changes](#clickhouse-configuration-changes) (live, or `restart clickhouse` for `system-logs.xml`). To restart a datastore on purpose, run `docker compose -f docker-compose.traefik.yml --env-file .env.production restart <service>`. Relay deploys already worked this way; only `make deploy` used to recreate every container.

There is no separate schema step: the new backend container applies the pending migrations before it starts the server (see [Database migrations](#database-migrations)). Back up the database before a deploy that brings a migration (`./scripts/backup.sh /backups/telerithm`, see [Backup](#backup)).

`--rebase` matters once you have committed a local edit (for example the domain in `docker-compose.traefik.yml`): a plain `git pull` fails on the diverged history, `git pull --rebase` replays your commit on top of the new master. If the rebase stops on a conflict, resolve it and run `git rebase --continue` (or `git rebase --abort`) before deploying; the deploy targets refuse to run while a rebase or merge is in progress, on a detached HEAD, or on any branch other than `master`.

Two notes for a server that deployed with an older Makefile. Older `make deploy` runs stashed local changes and never restored them, so an edit that an earlier deploy dropped may still sit in `git stash list` on the server; `git stash show -p` shows it and `git stash pop` restores it. And `make` reads the Makefile before `git pull` runs, so the first `make deploy` after this update still runs the old recipe (stash, plain pull) for that one run: commit any local edit and run `git pull --rebase origin master` yourself before it, so the old recipe has nothing left to stash and its plain pull has nothing to merge.

### Base image versions

Every base image is pinned by tag and digest (`name:tag@sha256:<digest>`): the app images in `backend/Dockerfile` and `frontend/Dockerfile`, the datastores in the three compose files, and Vector in `deploy/docker-compose.logging.yml`. The tag says which release line a pin belongs to, the digest says which image runs, so a base image moves only with a commit that changes the digest. A deploy never moves one by itself.

| Image | Tag | Why this tag |
| --- | --- | --- |
| `clickhouse/clickhouse-server` | `24.10` (minor) | A ClickHouse minor can change the entrypoint and the server settings behaviour (measured: 24.12 writes `users.d/default-user.xml` at start where 24.10 does not), so a minor is only moved on purpose. |
| `redis` | `7.4` (minor) | Same rule for the cache; the minor is the level at which Redis changes behaviour. |
| `postgres` | `15` (major) | PostgreSQL 15.x minors are its patch releases (bug and security fixes, no format change); a major upgrade needs a dump and restore and is never done by a tag move. |
| `node` (backend and frontend Dockerfiles) | `22-alpine` | The Node 22 LTS line. |
| `timberio/vector` (logging overlay) | `0.41.1-alpine` | The exact release; `scripts/validate-sender-configs.sh` validates the sender config with the same tag and digest. |

A security fix in a base image therefore arrives only with such a commit, either a digest update pull request from Renovate (`renovate.json`) or a move by hand.

`make deploy` still builds with `--pull --no-cache`. With a digest in `FROM`, `--pull` only asks the registry for that exact image; it does not fetch a newer one. `--no-cache` runs every build step again. The digest fixes the base layers only: packages installed during the build still come from their registries at build time.

`scripts/compose-image-pins.test.sh` (a CI step) fails when the three compose files do not all pin PostgreSQL, ClickHouse and Redis to the tag it lists with a full digest, when they name different digests for one image, or when a `FROM` line of the two app Dockerfiles has no full digest. It does not check which digest is named, so a commit that only changes digests needs no edit of the script. It also fails when `deploy/docker-compose.logging.yml` and `scripts/validate-sender-configs.sh` do not name the same Vector image, tag and digest, so an update that moves only the compose line stays red until the validation script is moved with it.

To move a pin on purpose:

1. Read the digest with `docker buildx imagetools inspect <name:tag>` and take the top `Digest:` line, the one of the multi-arch index, not the digest of a single platform.
2. For a datastore, start `<name:tag>@<digest>` first, in a throwaway container as described under "ClickHouse configuration changes" (for ClickHouse) or against a copy of the data (for Redis and PostgreSQL), then back up. For PostgreSQL also compare the Debian release of the old and the new image (`cat /etc/os-release` in the container): a move to another release changes the C library, and with it possibly the sort order of text under existing indexes.
3. Change tag and digest in one commit: for a datastore in `docker-compose.yml`, `docker-compose.prod.yml` and `docker-compose.traefik.yml` (a new tag also in `PINS` of `scripts/compose-image-pins.test.sh`), for Node in every `FROM` line of both Dockerfiles, for Vector in `deploy/docker-compose.logging.yml` and `scripts/validate-sender-configs.sh`.
4. Deploy.

### Database migrations

The Postgres schema is versioned as Prisma migrations in `backend/prisma/migrations`, and `backend/prisma/schema.prisma` always equals the result of applying all of them (the CI job "Backend" applies them to an empty database and fails on any difference). Every start of the backend container runs `backend/scripts/migrate.sh` before the server. It never runs `prisma db push` and decides by the state of the database:

| Database | What the start does |
| --- | --- |
| Has a migration history (the table `public._prisma_migrations`) | `prisma migrate deploy`: applies the migrations that are not applied yet |
| Empty | `prisma migrate deploy`: the first migration, `20261027132152_baseline`, creates the whole schema |
| Has tables but no history: created by an earlier release, which applied the schema with `prisma db push` on every start | Compares the database with the frozen baseline schema `backend/prisma/baseline.prisma` (`prisma migrate diff`), the schema the baseline migration creates, not with the current `schema.prisma`. If they are equal, it records the baseline migration as applied without running it (`prisma migrate resolve --applied 20261027132152_baseline`), then runs `prisma migrate deploy`, which applies every later migration. If they differ, or `baseline.prisma` is missing, it stops (see below) |

The checks only read. When one of them fails (database unreachable, wrong password, a `DATABASE_URL` that selects a schema other than `public`), when the schema differs, or when `prisma migrate deploy` fails, the server is not started: the container exits with code 1, logs `Database migrations did not complete; the server is not started.` and restarts (`restart: unless-stopped`), and the database is left as the failed step found it.

**The first deploy of this version on an existing installation.** A database from an earlier release has tables and no history, so the first start compares it with the baseline schema (`backend/prisma/baseline.prisma`). Back up before that deploy:

```bash
./scripts/backup.sh /backups/telerithm
```

When the database matches (it does when the running release is v0.4.0 or later, started cleanly with `prisma db push`, and nobody changed the schema by hand since), the log shows

```
migrate: the database has tables but no migration history (a database from before migrations); comparing it with the baseline schema prisma/baseline.prisma.
migrate: the database matches the baseline schema prisma/baseline.prisma, recording the baseline migration 20261027132152_baseline as applied.
Migration 20261027132152_baseline marked as applied.
No pending migrations to apply.
```

and `_prisma_migrations` holds one row for `20261027132152_baseline` with `applied_steps_count` 0 (recorded, not run). When the release being deployed carries migrations after the baseline, the log lists each of them as applied instead of `No pending migrations to apply.`, and `_prisma_migrations` holds one more row per migration. Every later start finds the history (`migrate: migration history found`) and only runs `prisma migrate deploy`. An installation on a release older than v0.4.0 has an older schema, so the comparison fails: deploy v0.4.0 first (the last release that applies the schema with `prisma db push`; its `schema.prisma` is the baseline), then this version. The comparison is with `baseline.prisma`, a frozen copy of the schema the baseline migration creates (CI keeps it equal to the migration's SQL), not with the current `schema.prisma`. A later release that adds a migration therefore still baselines a database from before migrations: the start records the baseline, then `prisma migrate deploy` applies the later migrations on top. `baseline.prisma` is part of the image (the Dockerfile copies `backend/prisma/` whole), and it is never edited for a schema change.

**When the start stops because the schema differs.** The log lists the difference as the changes that would make the database match `baseline.prisma` (an extra column shows as `[-] Removed column`), followed by `migrate: the database schema differs from the baseline schema prisma/baseline.prisma` and the recovery hint. The comparison is with the baseline, not with the current `schema.prisma`, so a database that already has a later migration's change applied by hand differs too. Nothing was changed. A start with `prisma/baseline.prisma` missing stops the same way with `migrate: prisma/baseline.prisma is missing` (a broken image; rebuild it). Read it with `docker compose -f docker-compose.traefik.yml --env-file .env.production logs backend`. Under deploy-panel / agent-relay the relay's `compose up` step fails (`compose up -d` waits for the backend health check because the frontend depends on it being healthy: the step output ends in `dependency failed to start: container ... is unhealthy`, and it carries only a log excerpt of the services that were running at that moment, which can miss a backend between two restarts), and `rollback: true` redeploys the previous commit, whose entrypoint still runs `prisma db push` at start; that replaces the container and its log. To recover:

1. Back up the database: `./scripts/backup.sh /backups/telerithm`.
2. Get the difference again, as SQL, from the new release: on the server checkout at the new commit with its backend image built (after a relay rollback the checkout and the image are the previous release, so run `git pull --rebase origin master` and `docker compose -f docker-compose.traefik.yml --env-file .env.production build backend` first), run `docker compose -f docker-compose.traefik.yml --env-file .env.production run --rm --no-deps backend npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/baseline.prisma --script > fix.sql`. A one-off container is needed because the new backend container never stays up.
3. Then either make the database match the baseline: review `fix.sql` (it can drop columns and their data) and apply it with `docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T postgres psql -U telerithm -d telerithm -v ON_ERROR_STOP=1 < fix.sql`. Or, when the difference is deliberate and the code works with it (an extra index, an extra nullable column), record the baseline without the check: `docker compose -f docker-compose.traefik.yml --env-file .env.production run --rm --no-deps backend npx prisma migrate resolve --applied 20261027132152_baseline`.
4. Deploy again (`make deploy-backend`, or `docker compose -f docker-compose.traefik.yml --env-file .env.production up -d backend` when the checkout is already at the new commit).

Do not repair it with `prisma db push`: it makes the database match the schema without recording a migration, and drops whatever the schema does not have.

**When a migration fails.** `prisma migrate deploy` stops with `P3018` and the error from Postgres. Its row in `_prisma_migrations` stays unfinished, and every later start stops with `P3009` until the row is resolved. What the failed migration left in the database depends on its SQL, so look before you resolve it. Postgres undoes a failed migration as a whole only when the migration has no `BEGIN`/`COMMIT` of its own (measured with a migration whose third statement failed: the table and the column its first two statements added were gone afterwards). Prisma writes its own `BEGIN`/`COMMIT` into the migration of an enum value removal (the `-- AlterEnum` block), and the statements before and inside that block stay applied when a later statement fails (measured: `CREATE TYPE` and the enum swap were committed, a later `ADD COLUMN` failed).

1. Back up the database (`./scripts/backup.sh /backups/telerithm`) and read the failed migration's SQL (`backend/prisma/migrations/<migration>/migration.sql`) against the database. The one-off container of the earlier recovery shows what is still missing: `docker compose -f docker-compose.traefik.yml --env-file .env.production run --rm --no-deps backend npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script > fix.sql`, from the image of the release whose migration failed. The file is the SQL that would make the database match `schema.prisma`; with the failed migration the last one, that is the part that did not persist (empty when the migration did apply completely).
2. Nothing persisted (the diff lists the whole migration): fix the cause, then `npx prisma migrate resolve --rolled-back <migration>`; the next start runs the migration again. Measured: a plain migration whose second statement failed left no trace, and after fixing the SQL and `--rolled-back` the next start applied it.
3. Part of it persisted: do not use `--rolled-back`, the next run would stop on the first statement that already took effect (`type "..." already exists`, measured: it loops on that error). Complete the migration by hand: review and edit `fix.sql` from step 1 (change a statement that cannot work on the existing rows; for a new `NOT NULL` column without a default in `schema.prisma`, add it as nullable, fill it with an `UPDATE`, then `SET NOT NULL`, or add it with a default and drop that default again in the same file with `ALTER COLUMN ... DROP DEFAULT`), apply it with `docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T postgres psql -U telerithm -d telerithm -v ON_ERROR_STOP=1 < fix.sql`, then run the step 1 diff again and continue only when its output is empty (anything left means the database still differs from `schema.prisma`), and record the migration with `npx prisma migrate resolve --applied <migration>`. Run `--applied` from the new release's image: it needs the migration directory and stops with `P3017` in the previous release's image, which does not have it. `--rolled-back` can run from either image.
4. Deploy again. Measured with the migration Prisma generates for an enum removal plus a required column: after the hand completion with an empty re-check diff and `--applied`, the next start reported no pending migrations.

A failed migration also stops the relay rollback: the previous release's `prisma migrate deploy` meets the same unfinished row and stops with `P3009`, so its container does not come up either until the row is resolved as above (resolve it as above; after a relay rollback the checkout and the image are the previous release, so pull and build the new commit first, as in the schema-difference recovery). To keep this recovery small, put an enum value removal in a migration of its own: if that migration fails, nothing else shares its transaction boundary, and the other changes live in a migration that rolls back as a whole.

**Rollbacks do not undo migrations.** `rollback: true` in `.relay.yml` resets the code to the previous commit and redeploys it; a migration the new release applied stays applied, and the previous release then runs against the migrated schema (its `prisma migrate deploy` finds nothing to apply and leaves the migration it does not know in place). The first rollback after this version is no exception: the previous release's `prisma db push` leaves `_prisma_migrations` in place. So every migration has to keep the previous release working (expand/contract): add tables, and add columns as nullable or with a default; keep an enum value removal (Prisma's `-- AlterEnum` block, which has its own `BEGIN`/`COMMIT`) in a migration of its own; to rename or remove something, first ship the new shape together with code that no longer uses the old one, and drop the old column or table in a later release. Going back past a migration means restoring a backup.

**The deliberate exceptions: `20261219150000_hash_session_and_invite_tokens` and `20261219160000_hash_log_source_keys`.** The first replaces the clear `Session.token` and `TeamInvite.token` by their SHA-256 hex digests in the renamed columns `tokenHash`, inside Postgres (`encode(sha256(convert_to(...)), 'hex')`, the same digest the backend computes), so running sessions and open invites stay valid and nobody has to log in again. The second does the same for the ingest keys: it fills the new column `LogSource.keyHint` with the masked hint (`lf_****a7c1`, an SQL port of the backend's `sourceKeyHint`, taken from the clear key before it is hashed), replaces `LogSource.apiKey` by its SHA-256 in the renamed column `apiKeyHash`, and renames its unique index, so every sender keeps working with the key it has. A rename cannot keep the previous release working, so these migrations break the expand/contract rule on purpose, and the previous release does not work against the migrated schema: after them an old backend can start and even pass its health check, but every authenticated request fails because the column `token` is gone, and every ingest request fails because the column `apiKey` is gone (the key lookup errors), so all log intake is rejected until the schema is back, and senders may drop logs meanwhile. In a normal deploy compose replaces the one backend container and its entrypoint migrates before the server starts, so old code does not run against the new schema. The two are meant to be deployed together, in one start, and everything below holds for both. Before the deploy:

1. Back up directly before it (`./scripts/backup.sh /backups/telerithm`), so that restoring it is the way back. Save the ingest keys you still need to read: after the deploy nothing can show them again (Settings lists only the hint), and a lost key is replaced by a rotation, which also means updating that sender.
2. Do not rely on `rollback: true` in `.relay.yml`: it redeploys the previous commit, which cannot read the migrated schema. Going back means restoring that backup (the clear `token` and `apiKey` columns come back with it) and starting the previous release instead of the new one, in exactly this order: stop the backend (`docker compose -f docker-compose.traefik.yml --env-file .env.production stop backend`); run steps 1 to 4 of the [PostgreSQL restore](#postgresql) (after its `gunzip` check) and **do not run its step 5**, because step 5 starts the backend of the new release, whose entrypoint migrates the restored database again and replaces `token` and `apiKey` by `tokenHash`, `apiKeyHash` and `keyHint` a second time (measured with both migrations: all three columns exist again after it), after which the previous release answers `401` to every authenticated request and rejects every ingest request; then on the server checkout `git checkout <previous commit>` and `docker compose -f docker-compose.traefik.yml --env-file .env.production up -d --build backend`, which builds and starts the previous release's backend. Its start finds the migration history of the backup and applies nothing (measured: `token` and `apiKey` are the columns afterwards, `No pending migrations to apply.`). `make deploy` refuses a checkout that is not on `master`, so `git switch master` before the next deploy. Keys rotated and sessions created after the backup are lost with the restore.
3. If a migration fails, Postgres undoes that migration as a whole (the files have no `BEGIN`/`COMMIT` of their own, and `scripts/baseline-second-migration.test.sh` shows the clear rows intact after a failing last statement in either); the start stops with exit 1 and every later start stops with `P3009` until `prisma migrate resolve --rolled-back <migration>` for the one that failed (`20261219150000_hash_session_and_invite_tokens` or `20261219160000_hash_log_source_keys`, see "When a migration fails"). Each migration is its own transaction, so when the second fails the first stays applied (it hashed the tokens, and the test shows the sessions hashed and the keys clear); the previous release cannot run on that state either, so going back is still the restore above. The relay's automatic rollback is blocked by the same row.

After a successful run, a repeated container start applies nothing and hashes nothing a second time. The `ALTER COLUMN ... TYPE` rewrites the three tables and rebuilds their indexes, so the files of `Session`, `TeamInvite` and `LogSource` no longer hold a clear token or key. That is not true of the whole data directory: once Postgres has analyzed the tables (autovacuum does it on its own, and so does a manual `ANALYZE`), the catalog `pg_statistic` keeps sample values of the old `token` and `apiKey` columns, and the migrations only mark those rows dead, they stay in the file until it is rewritten (measured on PostgreSQL 15 with 30 sessions, 30 invites and 30 sources: after both migrations the `pg_statistic` file still held all 90 values). The migrations cannot clear them themselves, because `VACUUM` does not run inside a transaction, so after every deploy that applied either migration run it once (one run after both is enough):

```bash
docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U telerithm -d telerithm -c 'VACUUM FULL pg_statistic'
```

It rewrites that catalog table, and after the next checkpoint (`CHECKPOINT`, or the next regular one) a search of the data directory finds no clear token or key outside `pg_wal` (measured, all three kinds). The write-ahead log can still hold the clear values until its segments are recycled, and a volume copy or a file-level backup taken before the step or before that recycling holds them as well. **The backup taken before the deploy and every older backup still hold usable clear tokens and clear source keys.** Tokens expire (a session after its 7 days, an invite after its 7 days or once used), but a source key does not: a key in an older backup stays valid until the source's key is rotated or the source is deleted. Rotate the key of every source whose key may have been in a backup you do not control, keep those backups as protected as the database, and delete them when they are no longer needed.

**Changing the schema.** Edit `backend/prisma/schema.prisma`, then, with the local database from `make setup` running, create the migration in `backend/`:

```bash
npx prisma migrate dev --name add_source_description
```

It writes `prisma/migrations/<timestamp>_add_source_description/migration.sql`, applies it to the local database and regenerates the client (it creates and drops a temporary shadow database, which the local `telerithm` user may do). Review the SQL against the expand/contract rule above and commit it together with the schema change; CI fails when `schema.prisma` and the migrations disagree. `npm run db:migrate` runs the same step as the container start against the local database (`make setup` uses it). `npm run db:push` (`prisma db push`) is kept only as a shortcut for a throwaway local database: it records no migration history, so do not use it on a database that has one; a local database that has drifted can be rebuilt from the migrations with `npx prisma migrate reset` (its data is lost).

### ClickHouse schema changes

`backend/clickhouse/init.sql` runs only when the ClickHouse data directory is empty, that is on the first start of a new `chdata` volume. A deploy that changes the file does not change the running tables and does not report anything: the old schema stays in place. Apply the change by hand with an `ALTER TABLE` and keep `init.sql` in step so a fresh install gets the same schema. For example, to shorten the retention of the `logs` table to 14 days (the same statement as in [docs/architecture.md](docs/architecture.md), see the ClickHouse [ALTER TABLE reference](https://clickhouse.com/docs/sql-reference/statements/alter) for other changes):

```bash
docker compose -f docker-compose.traefik.yml --env-file .env.production exec clickhouse \
  clickhouse-client --query "ALTER TABLE logs MODIFY TTL toDateTime(timestamp) + INTERVAL 14 DAY"
```

### ClickHouse configuration changes

The files in `backend/clickhouse/config.d/` (`limits.xml`, `system-logs.xml`; `limits.xml` holds the server-wide memory ratio only) reach the running ClickHouse container on a deploy: the directory is bind-mounted over the container's `/etc/clickhouse-server/config.d`, so a file that `git pull` replaces is visible inside the container without recreating it. ClickHouse re-reads `config.d` on its own and applies server settings such as `max_server_memory_usage_to_ram_ratio` within seconds; the system log settings in `system-logs.xml` are read at server start, so after changing them restart ClickHouse once (`docker compose -f docker-compose.traefik.yml --env-file .env.production restart clickhouse`). A TTL change there only applies to newly created log tables, see [docs/okf/clickhouse-retention-and-memory-limits.md](docs/okf/clickhouse-retention-and-memory-limits.md).

The directory replaces the image's own `config.d`, so it also holds `docker_related_config.xml`, a copy of the image's file that makes the server listen on all addresses; without it the backend cannot connect to ClickHouse. When you change the ClickHouse image tag, compare it with the new image's file, and check the new image's `users.d` and entrypoint too: the image's own `users.d` is empty (checked on 24.10.2.80 and 24.12.6.70), but the entrypoint may write a file there at start (see the `users.d` paragraph below). The tag is pinned to a minor (see [Base image versions](#base-image-versions)), so it only moves when you change it in the compose files: start the new tag once in a throwaway container with `config.d` and `users.d` mounted read-only before you do. A malformed XML file in the directory makes ClickHouse exit at start; a running server keeps its old config, so the error only shows at the next restart (host reboot, OOM, the next recreate) and the container then restarts in a loop. After a deploy that touches `config.d`, check `docker compose -f docker-compose.traefik.yml --env-file .env.production logs clickhouse` for config errors. To confirm a deploy took effect: `docker compose -f docker-compose.traefik.yml --env-file .env.production exec clickhouse ls -la /etc/clickhouse-server/config.d` lists the three files, and `exec clickhouse clickhouse-client --query "SELECT name, value FROM system.server_settings WHERE name = 'max_server_memory_usage_to_ram_ratio'"` shows the live value.

The per-query limits live in `backend/clickhouse/users.d/limits.xml`, not in `config.d`: ClickHouse reads settings profiles only from the users config (`users.xml` and `users.d`) and ignores a `<profiles>` block in `config.d`. The `default` profile there caps one query at 2 GiB (`max_memory_usage`), so a query that needs more fails with `MEMORY_LIMIT_EXCEEDED` (on 24.10 worded "Memory limit (for query) exceeded"; newer images word it differently, so match the code), and lets `GROUP BY` and `ORDER BY` spill to disk from 1 GiB (`max_bytes_before_external_group_by`, `max_bytes_before_external_sort`). The directory is mounted over `/etc/clickhouse-server/users.d` in both compose files, read-only, and a changed file is applied within seconds without a restart (new queries see it). To confirm a deploy took effect: `docker compose -f docker-compose.traefik.yml --env-file .env.production exec clickhouse clickhouse-client --query "SELECT name, value FROM system.settings WHERE name IN ('max_memory_usage', 'max_bytes_before_external_group_by', 'max_bytes_before_external_sort')"` shows `2147483648`, `1073741824` and `1073741824`; `0` means the profile is not applied.

The `clickhouse` service sets `CLICKHOUSE_SKIP_USER_SETUP: "1"` and none of `CLICKHOUSE_USER` (other than `default`), `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_PASSWORD_FILE` and `CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT`; do not add any of the four. The image entrypoint can write `users.d/default-user.xml`, which fails on the read-only mount (`Read-only file system`) and the container exits at start. How often it writes depends on the image: on 24.10 (measured on 24.10.2.80, the current `:24`) only when one of the four variables is set; on newer images (measured on 24.12.6.70) on every start, even with none set, to make `default` reachable from localhost only, which would crash on the read-only mount, or break the backend's remote connection on a writable one. `CLICKHOUSE_SKIP_USER_SETUP=1` makes a newer entrypoint skip all of that (24.10 ignores the variable), so `default` stays reachable from the backend container as before. On a newer image the variable also makes the entrypoint ignore the four variables without an error, so they would silently do nothing; on 24.10 one of them stops the container at start. `scripts/clickhouse-config-guard.sh` (CI job "ClickHouse config") fails when a compose sets one of the four or drops the skip variable.

To give ClickHouse a user with a password, add files to `backend/clickhouse/users.d/`. Every file in `users.d` and `config.d` needs the `<clickhouse>` root element; without it ClickHouse exits at start (exit code 232). `users.d` is reloaded within seconds without a restart, so each step below takes effect as soon as its file is in place; follow the order, or the backend loses its connection in between.

1. Add the new user only, here in `telerithm-user.xml`, and leave `default` untouched:

   ```xml
   <clickhouse>
       <users>
           <telerithm>
               <profile>default</profile>
               <networks>
                   <ip>::/0</ip>
               </networks>
               <password_sha256_hex>PUT_THE_HASH_HERE</password_sha256_hex>
               <quota>default</quota>
           </telerithm>
       </users>
   </clickhouse>
   ```

   Get the hash without leaving the password in the shell history: `read -rs PW; printf '%s' "$PW" | sha256sum | cut -d' ' -f1; unset PW` (only the first field is the hash). Check it: `docker compose -f docker-compose.traefik.yml --env-file .env.production exec clickhouse clickhouse-client --user telerithm --ask-password --query "SELECT getSetting('max_memory_usage')"` asks for the password, so it is in no process's argument list (never pass it with `--password`), and returns `2147483648`, so the `default` profile from `limits.xml` applies to the new user.

2. Point the backend at the new user. `CLICKHOUSE_URL` is written into `docker-compose.traefik.yml` (`http://clickhouse:8123`); change it to `http://telerithm:<password>@clickhouse:8123`, with special characters in the password percent-encoded, and commit the edit on the server checkout as described for the domain edit above (the file now holds the password in clear text, so keep the server checkout private). Recreate the backend so it picks up the new value (`docker compose -f docker-compose.traefik.yml --env-file .env.production up -d backend`) and check `GET /api/v1/health`: unauthenticated it answers the status code (503 while ClickHouse is unreachable) but names no dependency, so read the per-dependency detail with the metrics token (see "Prometheus metrics"): `docker compose -f docker-compose.traefik.yml --env-file .env.production exec backend node -e "fetch('http://127.0.0.1:4000/api/v1/health',{headers:{authorization:'Bearer '+process.env.METRICS_TOKEN}}).then(r=>r.json()).then((b)=>console.log(b.status,JSON.stringify(b.checks)))"` must print `ok` with `clickhouse: "ok"`. The token has to be set in the backend's environment for that per-dependency detail: with `METRICS_TOKEN` unset the command prints `ok undefined` (no `checks` object is returned to an unauthenticated caller), and there a `status` of `ok` on its own is the signal that every dependency answered.

3. Only then restrict `default` to connections from inside the container, in a second file such as `default-localhost.xml`:

   ```xml
   <clickhouse>
       <users>
           <default>
               <networks replace="replace">
                   <ip>127.0.0.1</ip>
                   <ip>::1</ip>
               </networks>
           </default>
       </users>
   </clickhouse>
   ```

   The compose health check and the init script on an empty data directory both connect as `default` from inside the container, so they keep working; from other containers `default` now gets `AUTHENTICATION_FAILED`. Check `docker compose -f docker-compose.traefik.yml --env-file .env.production logs clickhouse` for config errors after each step.

Do not remove `default` outright (`<default remove="remove"/>`): the health check and the init script would fail, so the container would turn unhealthy and a fresh volume would not initialise. The files were run on 24.10.2.80 and 24.12.6.70, on a fresh and on an initialised volume.

The first deploy after this layout (the compose mounts changed) recreates the ClickHouse container once; the data stays on the `chdata` volume. The first deploy that adds the `users.d` mount recreates it once more.

### Rotating the PostgreSQL password

`POSTGRES_PASSWORD` only sets the password when Postgres creates a new data volume. Changing it in `.env.production` alone does not change the database role, so the backend cannot sign in after its next restart, and the backend health check can stay green while queries fail. Change the role first, then the file:

Do not put the password on a command line (`ALTER USER ... PASSWORD` in `psql -c`, `echo` or `sed` into the file): every local user can read the arguments of a running process, and the shell history keeps them. `\password` below asks for it twice on the terminal and sends Postgres only its hash, so run it from an interactive shell (no `-T`).

```bash
# 1. Change the role's password. Use a password that is safe inside a URL
#    (letters and digits, for example the output of `openssl rand -hex 24`):
#    docker-compose.traefik.yml inserts it unescaped into DATABASE_URL.
#    Stop here if psql reports an error ("Passwords didn't match.").
docker compose -f docker-compose.traefik.yml --env-file .env.production exec postgres \
  psql -U telerithm -c '\password telerithm'

# 2. Set POSTGRES_PASSWORD to the same value in .env.production, in an editor.
nano .env.production

# 3. Recreate the backend so it connects with the new password.
docker compose -f docker-compose.traefik.yml --env-file .env.production \
  up -d --no-deps --force-recreate backend

# 4. Check the logs for authentication errors and sign in to the web UI;
#    do not rely on the health check alone.
docker compose -f docker-compose.traefik.yml --env-file .env.production logs --tail=50 backend
```

Connections that are already open keep working after step 1, so there is no outage between step 1 and step 3. Store the new password where your backups of `.env.production` live.

## Monitoring

```bash
# Service status
docker compose -f docker-compose.traefik.yml --env-file .env.production ps

# Logs (all or specific)
docker compose -f docker-compose.traefik.yml --env-file .env.production logs -f
docker compose -f docker-compose.traefik.yml --env-file .env.production logs -f backend

# Resource usage
docker stats
```

### Frontend health

The `frontend` service has a healthcheck, so `docker compose -f docker-compose.traefik.yml --env-file .env.production ps` shows `(healthy)` for it like for the backend. The probe asks `http://127.0.0.1:3000/` from inside the container without following the redirect and passes on any status below 400: the Next.js middleware answers `/` with a 307 to `/login` without calling the backend, so the probe says the frontend server answers, not that the backend is up (`/login` itself renders on the server with a call to the backend and answers 500 while the backend is unreachable, so it is not used as the probe). The image has no `curl` or `wget`, hence `node`. The address is `127.0.0.1`, not `localhost`: inside the container `localhost` resolves to `::1` first while Next listens on `0.0.0.0` only, so a `localhost` probe passes only through Node's network-family autoselection (measured: `node --no-network-family-autoselection` exits 1 for `localhost` and 0 for `127.0.0.1`).

- A container that is `starting` or `unhealthy` gets no traffic from Traefik: the docker provider (Traefik v2.11, `pkg/provider/docker/config.go`) skips a container whose health status is not `healthy` unless it has no healthcheck, and re-reads the routes on every `health_status` event. `demo.telerithm.cloud` answers 404 for the frontend routes (the `/api` routes belong to the backend, which has its own healthcheck) from a recreate of the frontend until its first probe succeeds. Docker Engine 25 and later probes every 5 s during the 30 s start period (measured on 29.5: healthy 5 s after the start); older engines probe first after the 30 s interval.
- Compose never restarts an unhealthy container: `restart: unless-stopped` acts on exit only. `unhealthy` takes three failed probes after the start period (measured about 90 s from the start for a frontend that never answered). The site stays dark until a probe succeeds again, which is at most one interval after a frontend that recovers on its own, or until someone restarts a frontend that does not recover (`docker compose -f docker-compose.traefik.yml --env-file .env.production restart frontend`), so alert on it. keepwatch's `docker_health` check (catalog check `docker.health`, see its [docs](https://github.com/LanNguyenSi/keepwatch/blob/main/docs/checks.md)) is exactly this watch: it fails for every running container whose Docker healthcheck reports `unhealthy` (subject = container name; `starting` is not a failure and a container without a healthcheck is not judged), is enabled by the catalog with no parameters, and only reads (`docker ps`, `docker inspect`) so it never starts, stops or restarts a container, which means recovery stays your step above. Configure it in `/etc/keepwatch/keepwatch.yaml`; a fail reaches you only once a notifier is set up (`notify.ntfy`).
- The relay's own deploy check hits `/api/v1/health` (the backend), so a frontend that never becomes healthy does not roll the deploy back. After a deploy check that `ps` lists the frontend as `healthy` and that the site answers.

### Prometheus metrics

The backend exposes a Prometheus scrape endpoint at `/metrics` (served at the app root, not under `/api/v1`). It is gated by the `METRICS_TOKEN` environment variable: unset or empty (the default) answers `404` (endpoint disabled), and a request without a matching `Authorization: Bearer <METRICS_TOKEN>` answers `401`. Both prod composes interpolate the variable into the backend as `${METRICS_TOKEN:-}`, so set it in `.env.production` (see `.env.production.example`) and recreate the backend before scraping. In this deployment the backend publishes no host port and Traefik routes only `/api` to it, so read the endpoint from inside the container; the token is already in the container's environment, so it never has to appear on the command line:

```bash
docker compose -f docker-compose.traefik.yml --env-file .env.production exec backend \
  node -e "fetch('http://127.0.0.1:4000/metrics',{headers:{authorization:'Bearer '+process.env.METRICS_TOKEN}}).then(r => r.text()).then(console.log)"
```

To scrape it, run Prometheus on a Docker network shared with the backend container (the compose project's `telerithm-internal` network; Compose prefixes the name with the project name), target `backend:4000/metrics`, and send the same token with the scrape's `authorization` block:

```yaml
scrape_configs:
  - job_name: telerithm
    metrics_path: /metrics
    static_configs:
      - targets: ["backend:4000"]
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/telerithm-metrics-token
```

`credentials_file` keeps the token out of the Prometheus config itself (write the token into that file and keep it readable by the Prometheus user only; `credentials` embeds it in the config instead). The local `docker-compose.yml` keeps `/metrics` disabled: its backend has a fixed `environment:` list with no `METRICS_TOKEN`, so `/metrics` answers `404` there and a `curl` against the compose backend never gets metrics. To check the endpoint locally, run `npm run dev` in `backend/` (the script loads `backend/.env` when it exists) with `METRICS_TOKEN` set in `backend/.env`, then `curl --config <(printf 'header = "Authorization: Bearer %s"\n' "$METRICS_TOKEN") http://localhost:4000/metrics` (bash: `printf` is a shell builtin and `--config` reads curl's options from that file descriptor, so the token never becomes part of curl's argv, which any local process could read through `ps` or `/proc/<pid>/cmdline`; the same form as the curl examples in `scripts/README.md`).

It publishes default Node process metrics plus Telerithm series for HTTP requests (`telerithm_http_requests_total`, `telerithm_http_request_duration_ms`; requests that match no route, e.g. 404s, all share the `route="_unmatched"` label instead of minting one series per probe path), ingestion (`telerithm_ingest_batches_total`, `telerithm_ingest_logs_total`), alerting (`telerithm_alert_evaluations_total`, `telerithm_alert_incidents_created_total`), SSE (`telerithm_active_sse_connections`), and NLQ (`telerithm_nlq_llm_duration_seconds`, `telerithm_nlq_llm_errors_total`, `telerithm_nlq_llm_fallback_total`, `telerithm_nlq_filter_pruned_total` for AI-generated filters dropped, by field and reason, where fields outside the AI field allowlist are counted under the constant `field="_unknown"` instead of their own (prompt-steered) name, and `telerithm_nlq_relaxed_fallback_used_total` for searches retried without AI filters after zero results).

## Backup

`scripts/backup.sh` dumps both datastores of the stack this guide deploys (`docker-compose.traefik.yml`, with `.env.production` when it exists). The ClickHouse part of it is the `logs` table only (`scripts/backup.sh:246`); `backend/clickhouse/init.sql:17` also creates an `anomalies` table, which no code writes today (see [docs/okf/clickhouse-retention-and-memory-limits.md](docs/okf/clickhouse-retention-and-memory-limits.md)), so today the dump covers every ClickHouse table that can hold data. Nothing detects the gap when that stops being true: a new ClickHouse table that code starts writing is not dumped until `scripts/backup.sh` and the restore steps below are extended for it. The script exits non-zero without writing anything when that compose file is missing or its `postgres` or `clickhouse` service is not running, so a scheduled run cannot report success for a stack that is not the production one.

```bash
# Manual run
./scripts/backup.sh /backups/telerithm

# Daily at 02:00 (cron)
0 2 * * * /root/git/telerithm/scripts/backup.sh /backups/telerithm
```

Each run writes `<backup_dir>/<timestamp>/postgres.sql.gz` and `clickhouse_logs.native.gz` and, after the off-host hook, keeps the latest 10 runs, at most 10 days; a failed hook or a missing confirmation keeps a backup longer (both below). That cleanup only touches directories named `YYYYMMDD_HHMMSS` (not symlinks) that hold both dumps, plus one kind of leftover: a directory with such a name that lacks one of the dumps (a run killed before it could clean up) is removed once its modification time is more than 2 whole days old (`find -mtime +2`, so a directory 2.5 days old stays and one 3.5 days old goes) and only if everything in it is a regular file this script writes (`postgres.sql.gz`, `clickhouse_logs.native.gz` or either name with `.partial` appended; an empty directory counts), and the run prints one `Removed the stale incomplete backup directory` line per directory. Everything else in `<backup_dir>` is left alone, with one line on stderr saying how many entries (other names, files, symlinks, an incomplete directory that is not yet 3 days old, because another run may still be writing it, and an old incomplete directory that holds anything else: a foreign file, a subdirectory or a symlink, which a person may have put there); the confirmation files and their record (below) are not counted; the directory of the running backup is never removed. An old backup or a stale incomplete directory that cannot be removed (permissions, a busy mount) is a warning on stderr per entry, naming the path; the run goes on and then exits 2 with `ERROR: retention could not remove N old backup(s); the backup is complete`, so a cron job or monitor sees that housekeeping has stopped. The new backup is kept in that case. When `rm` removed an old backup's dumps but not the rest (a locked subdirectory), that run exits 2: the entry is no longer a complete backup and holds a subdirectory, so it is left alone from then on: later runs exit 0 and only the stderr line about entries left alone shows it, until you remove it by hand. An old backup `rm` cannot remove at all stays complete, so every later run warns and exits 2 again until it is removed. Exit codes: 0 success, 1 any other failure (checks before the dumps, too little free space, a failed dump, a failed off-host hook, a confirmation record that cannot be written, any other failed top-level command, whatever its own exit status), 2 only the retention step failed; when the hook fails or the record cannot be written as well, 1 wins and the retention error line is still printed. A run that fails midway removes its own directory. Environment variables:

- `BACKUP_COMPOSE_FILE`: compose file of the stack to back up (default: `docker-compose.traefik.yml` in the repository root).
- `BACKUP_ENV_FILE`: env file passed to compose (default: `.env.production` in the repository root; skipped when it does not exist).
- `BACKUP_OFFHOST_HOOK`: path of an executable that copies the finished backup off the host. It is called with the backup directory as its only argument. Unset or empty means the backup stays on this host. A failing hook makes the script exit 1, keeps the local backup and removes no backup by rank or age (a stale incomplete directory, which is no backup, still goes).
- `BACKUP_MIN_FREE_MB`: free space in MB that the file system of the backup directory needs before a dump is written (default `1024`, `0` turns the check off; a whole number up to 999999, anything else is refused). It is checked only when a hook is set or confirmations are in use (below).

The dumps hold user data, so the script runs with `umask 077`: the directories it creates are 0700 and the dumps 0600, whatever the caller's umask. An off-host hook inherits that umask. The script does not change the mode of a backup directory that already exists, because it may be a shared one, and it does not touch earlier backups. Tighten those once, as the user that owns them (replace `/backups/telerithm` with your backup directory; only the `YYYYMMDD_HHMMSS` directories in it and the files directly inside them are changed):

```bash
find -H /backups/telerithm -mindepth 1 -maxdepth 1 -type d \
  -name '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]_[0-9][0-9][0-9][0-9][0-9][0-9]' \
  -exec chmod 700 {} +
find -H /backups/telerithm -mindepth 2 -maxdepth 2 -type f \
  -path '*/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]_[0-9][0-9][0-9][0-9][0-9][0-9]/*' \
  -exec chmod 600 {} +
```

Dumps you made by hand with the commands below before they set `umask 077` (`backup_*.sql`, `backup.sql`, `pre-restore.sql`, `logs_backup.native`) need a `chmod 600` by name. The `umask` works on new files only: a command that writes over an existing file keeps that file's mode, so tighten or remove the old file first.

A backup that stays on the server is lost with the server. Set `BACKUP_OFFHOST_HOOK` to a script that copies the backups to storage you control. The dumps hold every user's data and password hashes, and a dump taken before the migration `20261219160000_hash_log_source_keys` also holds the source API keys in clear text (see Security model), so the hook should encrypt before the data leaves the host. This example copies, verifies and then confirms; it needs `age`, `ssh`, `scp` and `sha256sum` on the server and `sha256sum` on the backup host. It writes each encrypted copy to `TMPDIR` before it sends it, so `TMPDIR` needs room for one backup more:

```bash
#!/usr/bin/env bash
# /root/bin/telerithm-offsite.sh (chmod +x); $1 is the new backup directory.
# Copies every complete backup that is not confirmed yet, so a night whose copy
# failed is caught up by a later one. A backup that cannot be copied does not
# stop the others; the hook then exits 1.
set -euo pipefail
umask 077
root="$(dirname "$1")"
host=backup@backup-host
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failed=0
for src in "$root"/*; do
  name="$(basename "$src")"
  [[ "$name" =~ ^[0-9]{8}_[0-9]{6}$ ]] || continue
  [ -f "$src/postgres.sql.gz" ] && [ -f "$src/clickhouse_logs.native.gz" ] || continue
  [ ! -e "$root/offhost-$name" ] || continue
  file="telerithm-$name.tar.gz.age"
  if tar -C "$root" -cz "$name" | age -r "$AGE_RECIPIENT" > "$work/$file" \
    && scp -q "$work/$file" "$host:$file" \
    && here="$(sha256sum < "$work/$file")" \
    && there="$(ssh "$host" "sha256sum < $file")" \
    && [ "$here" = "$there" ]; then
    : > "$root/offhost-$name"
  else
    echo "copy of $name not verified" >&2
    failed=1
  fi
  rm -f "$work/$file"
done
exit "$failed"
```

Then run `BACKUP_OFFHOST_HOOK=/root/bin/telerithm-offsite.sh ./scripts/backup.sh /backups/telerithm` with `AGE_RECIPIENT` set (in cron, put both variables in the crontab line or in the cron environment). The script does not run restores: test one against a scratch stack before relying on the backups.

**Confirmations.** A plain file `offhost-<name of the backup>` (for example `offhost-20260101_020000`) at the top of the backup directory, not inside the backup, confirms that backup; its content is not read. Create it only once the copy is verified, as the example does; a separate copy job may do the same instead of the hook.

- Confirmations are in use as soon as any entry of that exact name form exists, or the record `.offhost-confirmed`, which the script writes when it sees one. From then on a backup due for removal (by rank or age) without a confirmation stays and is named on stderr. That alone does not change the exit status, so watch the cron output.
- A directory, a symbolic link or anything else under such a name confirms nothing. A name that only resembles the form is an ordinary foreign entry.
- A confirmation is removed only after its backup was removed, also when what was left of that backup goes as a stale incomplete directory. The record stays, so the scheme does not end with the last confirmation; to end it, delete the record and every `offhost-` entry. If the record cannot be written, the run removes no backup by rank or age and exits 1.
- Backups made before the first confirmation have none: the example copies and confirms them at its next run; otherwise create their files yourself or remove them by hand.

**What protects a backup without confirmations.** A hook that creates none protects only while it fails: the failed run removes nothing by rank or age, but the next run whose hook succeeds rotates again, and an earlier backup whose own copy failed goes by rank and age like any other. With neither a hook nor a confirmation the script rotates the local backups as described above.

**Disk space.** Backups that are not confirmed, or kept by a failing hook, pile up. With a hook or confirmations in use, a run that finds less than `BACKUP_MIN_FREE_MB` free stops before it writes a dump. The floor does not estimate the size of the next dump, so set it above what one backup takes, or two when the `TMPDIR` of the example hook is on the same file system. Such a run removes nothing either, also no confirmed backup. Repair the copy job, then free space: by hand, only a backup with an `offhost-` file is safe to delete, or lower `BACKUP_MIN_FREE_MB` for one run so that retention can remove what is due (with confirmations in use, only the confirmed backups).

The commands below are the manual equivalents and the restore steps. The script's ClickHouse file is gzip-compressed Native, so check and decompress both script files first, and stop if a command fails: `gunzip -t` finds a truncated archive, which `gunzip -c` would still partly write (`(umask 077; gunzip -t postgres.sql.gz && gunzip -c postgres.sql.gz > backup.sql)`, `(umask 077; gunzip -t clickhouse_logs.native.gz && gunzip -c clickhouse_logs.native.gz > logs_backup.native)`; the `umask` keeps the decompressed copies readable by you only). Every `exec` below whose output is redirected to a file uses `-T`: it turns off the pseudo-terminal Compose would otherwise allocate, whose line-ending conversion corrupts a redirected dump (`scripts/backup.sh` dumps the same way, `exec -T` at `scripts/backup.sh:236`).

### PostgreSQL

```bash
# Backup (umask 077 in a subshell: the dump is readable by you only)
(umask 077; docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T postgres \
  pg_dump -U telerithm telerithm > backup_$(date +%Y%m%d).sql)
```

Restore into an empty target, in this order, with the backend stopped from step 2 on (step 1 reads the live database while it is still up):

```bash
# 1. Check the dump and keep what is there now
test -s backup.sql
(umask 077; docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T postgres \
  pg_dump -U telerithm telerithm > pre-restore.sql)
test -s pre-restore.sql

# 2. Stop the backend (see the note below)
docker compose -f docker-compose.traefik.yml --env-file .env.production stop backend

# 3. Recreate the database empty
docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U telerithm -d postgres \
  -c 'DROP DATABASE telerithm' -c 'CREATE DATABASE telerithm OWNER telerithm'

# 4. Restore
docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T postgres \
  psql -v ON_ERROR_STOP=1 --single-transaction -U telerithm telerithm < backup.sql

# 5. Bring the backend back (NOT when this restore is the way back to an older release: see the warning below)
docker compose -f docker-compose.traefik.yml --env-file .env.production start backend
```

**Warning for step 5.** Step 5 starts the backend container of the release that is checked out and built, and its entrypoint applies every migration that release carries. After a restore that is part of going back to an older release, skip step 5, check out the older release and start its backend (`up -d --build backend`): starting the new release's backend instead migrates the restored database forward again. For the migrations `20261219150000_hash_session_and_invite_tokens` and `20261219160000_hash_log_source_keys` this is the step that matters (see "The deliberate exceptions" under [Database migrations](#database-migrations)).

A truncated plain-text dump is not detected by any of this: it restores with exit 0 up to the cut, which is why the `gunzip -t` above matters and why you compare row counts afterwards. The order, the two `test -s` checks, the `< backup.sql` redirect on the restore and the two `psql` flags are what make a failed restore visible, and they only work if you stop at the first command that fails: bring the backend back only after step 4 exited 0. `test -s backup.sql` is what catches an empty or missing dump before anything is destroyed, and it has to be a check of its own: psql exits 0 on empty input (measured), and a pipe reports only its last command's status, so the form this section used before (a `cat` of the dump into psql) read as a green restore over an empty database whenever `backup.sql` was missing or empty; `< backup.sql` makes an unreadable dump fail step 4 instead. Step 1 also copies what is in the database now to `pre-restore.sql` before step 3 drops it, and `test -s pre-restore.sql` checks that copy, so a `pg_dump` that wrote nothing is caught while the live database is still there; if the restore then fails, repeat step 4 with `pre-restore.sql` to go back. A failed restore leaves the database empty (step 3 recreated it, step 4's transaction rolled back), so the backend stays stopped: `backend/scripts/migrate.sh` treats an empty database as new, applies the baseline migration and the server comes up blank and healthy, so nothing later reports the failure. The backend is stopped before step 3 because it applies the Prisma migrations at every start (see [Database migrations](#database-migrations)): a backend that comes up mid-restore migrates a half-restored database, and while it is up its own connection also makes step 3 fail at `DROP DATABASE`. The dump is a plain `pg_dump` of the whole `telerithm` database, so against a non-empty target its `CREATE` statements fail on the existing objects and its `COPY` statements fail on tables with a unique key and append duplicates on tables without one; each `COPY` is atomic, so a table gains all of its rows or none. Without the two flags psql prints those errors and still exits 0, so the operator reads a green command over a database that holds a mixture of old and new rows; `-v ON_ERROR_STOP=1` makes psql exit non-zero at the first error instead, and `--single-transaction` wraps the whole restore, so that error rolls back and leaves the empty database from step 3 rather than a partial one. A scratch test of a backup starts from empty volumes with the backend stopped, so it exercises this path and not the partial-apply one. `pre-restore.sql` is a full unencrypted copy of the database, so keep it private and delete it once the restored data is verified; git does not ignore it, so do not `git add -A` while it is there. It does not block a deploy: `require-clean-tree` in the Makefile lists tracked files only (`git status --porcelain --untracked-files=no`) and `.relay.yml` has no clean-tree check, so an untracked file in the checkout blocks neither `make deploy` nor a relay deploy.

### ClickHouse

Export the `logs` table in ClickHouse's Native format; this needs no server configuration:

```bash
# Backup (umask 077 in a subshell: the dump is readable by you only)
(umask 077; docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T clickhouse \
  clickhouse-client --query "SELECT * FROM logs FORMAT Native" > logs_backup.native)

# Restore: empty the table first (see the note below)
docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T clickhouse \
  clickhouse-client --query "TRUNCATE TABLE logs"
docker compose -f docker-compose.traefik.yml --env-file .env.production exec -T clickhouse \
  clickhouse-client --query "INSERT INTO logs FORMAT Native" < logs_backup.native
```

`INSERT INTO logs FORMAT Native` appends and exits 0 whatever the table already holds, so without the `TRUNCATE` a restore into a non-empty `logs` leaves every row twice. `TRUNCATE` is not reversible, so run it only as part of a restore.

The shipped ClickHouse configuration (`backend/clickhouse/config.d/limits.xml`, `backend/clickhouse/config.d/system-logs.xml`, `backend/clickhouse/users.d/limits.xml`) defines no backup disk, so `BACKUP ... TO Disk(...)` is not set up. To use it, add a file that defines a backup disk and lists it under `<backups><allowed_disk>` to `backend/clickhouse/config.d/` (the directory is mounted into both `docker-compose.traefik.yml` and `docker-compose.prod.yml`, which must stay mirrored, see [docs/okf/compose-file-topology-and-drift.md](docs/okf/compose-file-topology-and-drift.md)), and keep that disk off the `chdata` volume so a backup survives the loss of the data volume.

## Maintenance

Log rows already expire after 30 days through the `logs` table TTL (`backend/clickhouse/init.sql`). Run a manual delete only for a shorter window, for example 14 days:

```bash
# Delete logs older than 14 days
docker compose -f docker-compose.traefik.yml --env-file .env.production exec clickhouse \
  clickhouse-client --query "ALTER TABLE logs DELETE WHERE timestamp < now() - INTERVAL 14 DAY"

# PostgreSQL vacuum (monthly)
docker compose -f docker-compose.traefik.yml --env-file .env.production exec postgres \
  vacuumdb -U telerithm -z telerithm
```

### Disk (monthly)

`make deploy` builds with `--pull --no-cache`, and so does the manual rebuild under [Updating](#updating): those two are what write a fresh copy of every layer the build adds instead of reusing what the last build left, while a deploy-panel / agent-relay deploy builds from the build cache (see [Updating](#updating)) and reuses it. The old layers, the build cache, the container logs and the data volumes all live on the host's root filesystem: the `telerithm_pgdata`, `telerithm_chdata` and `telerithm_redisdata` volumes and (by default) `/var/lib/docker` are on it, and a backup directory on the same disk shares it too. Nothing in the deploy path prunes anything, so a deploy on a full disk fails, and ClickHouse is the first service to break when the disk runs out: a MergeTree merge and its system log tables both need free space (see [docs/okf/clickhouse-retention-and-memory-limits.md](docs/okf/clickhouse-retention-and-memory-limits.md), which records a system log table that reached 133 GiB). Look before you clean:

```bash
# Space left on the root filesystem, and what Docker holds
df -h /
docker system df

# Dangling images: the untagged leftovers of a superseded build
docker image prune -f

# Build cache entries older than 7 days
docker builder prune -f --filter until=168h
```

What each one leaves alone. `docker image prune -f` removes only dangling images, which are untagged ones, such as those a newer build replaced: an image that a container uses stays, and so does every tagged image. A base image pulled by digest (`name:tag@sha256:...`) may be listed without a tag: once no container uses it, the command can remove it, and it is pulled again when needed. `docker builder prune -f --filter until=168h` removes only build cache entries created more than 7 days ago, so the cache of this week's builds is still there; it also runs without `-a`, which is the flag that would remove every unused cache entry rather than only the dangling ones, so what it reclaims can be less than the build cache total `docker system df` reports. Neither command touches a volume: `telerithm_pgdata`, `telerithm_chdata` and `telerithm_redisdata` and everything under the backup directory are untouched, and neither removes a container (a stopped container's writable layer stays until the container itself is removed). Nothing here shrinks the data or the backups; the 30-day TTL of the `logs` table (top of this section) and the retention in `scripts/backup.sh` are what keep those bounded. One more file on that filesystem sits outside Docker's accounting: a Docker log collector run from cron (see [scripts/README.md](scripts/README.md)) appends to `/var/log/telerithm-collector.log`, which the logrotate snippet `/etc/logrotate.d/telerithm-collector` of that file (weekly, `maxsize 10M`, `rotate 4`, compressed) keeps bounded, while the systemd setup of the same file needs no snippet because there the collector logs to the journal.

## Troubleshooting

| Problem                    | Solution                                                                 |
| -------------------------- | ------------------------------------------------------------------------ |
| Services won't start       | `docker compose -f docker-compose.traefik.yml --env-file .env.production logs` to check errors |
| SSL certificate issues     | Check DNS propagation with `nslookup yourdomain`                         |
| Database connection errors | Test with `docker compose -f docker-compose.traefik.yml --env-file .env.production exec postgres psql -U telerithm -c "SELECT 1"` |
| Memory issues (OOM)        | Check `docker stats`, adjust limits in compose file                      |
| AI queries not working     | See [LOCAL_LLM.md](LOCAL_LLM.md) for setup                               |
