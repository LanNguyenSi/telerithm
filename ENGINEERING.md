# Engineering Standards

These are the rules a change to this repository has to meet. CI enforces them; [CONTRIBUTING.md](CONTRIBUTING.md) lists the commands to run them locally.

## Quality gates

CI (`.github/workflows/ci.yml`) runs one job per package plus five cross-cutting jobs:

- **backend**: the migration steps first, against a Postgres service (`DATABASE_URL`): `prisma/baseline.prisma` must still render byte-for-byte into the committed baseline migration (`npx prisma migrate diff --from-empty --to-schema-datamodel prisma/baseline.prisma --script`, framed with `sed '1,3d;$d'`, compared to `prisma/migrations/20261027132152_baseline/migration.sql`); `sh scripts/migrate.sh` applies the committed migrations to the empty database; `npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code` fails a schema change without a migration; a second `sh scripts/migrate.sh` must find the migration history and apply nothing new; two baseline steps check `scripts/migrate.sh` against pre-migrations databases built with `npx prisma db push --schema prisma/baseline.prisma --skip-generate` (one matching the baseline is baselined once, one that differs is left untouched with exit 1); and `bash scripts/baseline-second-migration.test.sh` extends the baseline with a second migration. Then type check (`npx tsc --noEmit`), ESLint (`npx eslint src/`), Prettier check (`npx prettier --check src/`), and the unit and integration tests with coverage thresholds.
- **frontend**: lint (`npm run lint`, ESLint over the whole package), type check, vitest with coverage thresholds, `npm run build`, and after the build `node scripts/check-token-absent.mjs`: it starts the production build against a stub backend, loads every authenticated page with a known session cookie and fails when the session token appears in any page's HTML or RSC payload.
- **packages/sdk-js**: type check and vitest with coverage thresholds.
- **CLI**: `bats packages/cli/logforge-pipe.bats`.
- **Sender configs**: validates the sender configs shipped in `deploy/` (`vector validate`, `fluentd --dry-run` in the pinned images) with negative and positive controls, and shellchecks the repo's shell scripts.
- **Shell script tests**: runs the tests of the operational shell scripts (backup, the `make deploy` targets, the Docker log collector, dev compose loopback ports, compose base image pins, the required `POSTGRES_PASSWORD` interpolation in `docker-compose.prod.yml`, the non-root user and hardening keys of the app containers and their services, the `scripts/README.md` inventory of the test scripts, test scratch directory safety).
- **ClickHouse config**: checks the files under `backend/clickhouse`, the bind mounts of the two prod compose files and the entrypoint variables, and renders `docker-compose.prod.yml` to check that `POSTGRES_PASSWORD` is required.
- **Backend entrypoint**: tests every branch of the start-time migration decision in `backend/scripts/migrate.sh` and `backend/entrypoint.sh` against a stub Prisma CLI, and fails when `prisma` is not a runtime dependency of `backend/package.json` or a production install leaves the Prisma CLI out.
- **Relay config**: parses `.relay.yml` the way the agent-relay loader reads it.

The coverage thresholds are set per job in `.github/workflows/ci.yml`. A pull request is ready when all CI jobs pass and the separate Audit workflow (`.github/workflows/audit.yml`, an `npm audit` gate over the lockfiles) passes.

The two backend sections below are summaries. The full English write-up, including the test internals and the threat model, is [docs/okf/api-authz-and-team-scoping.md](docs/okf/api-authz-and-team-scoping.md).

## Backend: team-scoping for by-id write routes

Every state-changing route (POST, PUT, PATCH, DELETE) with an `:id`-style path parameter must check that the target resource belongs to a team the caller is a member of before it mutates anything; being logged in is not enough. Four cross-tenant IDORs of exactly this shape were found and fixed in `backend/src/api/rest/router.ts`, and the convention is now enforced structurally:

- Team-scoped mutating routes are registered with `writeRoute(method, path, resolveTeam, handler)` (`backend/src/api/rest/write-route.ts`, bound once in `router.ts` to `apiRouter`). The wrapper runs authentication, team resolution and the write gate in a fixed order before the handler; see the next section. For by-id routes, `teamFromResource(loadTeamId, notFoundMessage)` builds the resolver: load the resource by id, take its `teamId`, answer 404 when it does not exist. Connecting a new resource is one loader line (see `loadRuleTeamId`, `loadMaintenanceWindowTeamId`, `loadIncidentTeamId`, `loadIssueTeamId`, `loadSourceTeamId` in `router.ts`). Read-only by-id routes use `requireResourceTeam(loader, message)`, a membership-only check (incident timeline) whose not-found message is also the answer for a non-member, and the inline by-id routes (`GET /issues/:id`, `GET /query/jobs/:id`, `DELETE /invites/:id`) pass their not-found message as the fourth argument of `requireTeamRole`, so a resource of another team answers like an unknown id. `requireTeamRole` maps only the resolver's not-a-member error to 403 or 404; any other error from the membership lookup propagates to the error handler (500).
- Deliberate exceptions (resources scoped per user instead of per team, admin routes, API-key auth, capability-token routes) are allowed, but each needs an explicit, justified allowlist entry instead of being skipped silently.
- Enforcement: `backend/tests/unit/router-team-scoping.test.ts` parses `router.ts` through the TypeScript AST, finds every state-changing `:id` route (`apiRouter.<method>` and `writeRoute`), and requires it to be registered through `writeRoute` with a `teamFromResource(<loader>, ...)` resolver or to carry a justified allowlist entry. A new route without an entry fails CI.
- The guard covers only routes that carry the resource id as a path parameter. State-changing routes that take a resource id from the body or the query string are not covered and must be team-scoped by hand and checked in review.

## Backend: VIEWER is read-only on team-scoped write routes

Team membership alone is not enough for a mutating route. The team role `VIEWER` (`TeamRole` in `backend/prisma/schema.prisma`) is read-only; `OWNER`, `ADMIN` and `MEMBER` may write. A `VIEWER` gets `403 { error: "Forbidden" }` on a team-scoped write route before anything is mutated. Read paths, including `GET /alerts/incidents/:id/timeline` and the reading POSTs `/logs/*` and `/query/natural`, stay open to it.

- The rule lives in one place: `canWrite(role)` in `router.ts`, an allow list (`OWNER`, `ADMIN` and `MEMBER` are `true`, everything else `false`, so a role added later can write only after it is added on purpose).
- `canWrite` is reached only through `writeRoute`. Before the handler, the wrapper runs `requireAuth` (401), the team resolution (`teamFromBody(schema)` takes `teamId` from the validated body, used by `POST /sources`, `POST /alerts/rules` and `POST /maintenance-windows`; `teamFromResource(loader, message, schema?)` takes the team of the resource loaded by `:id`, 404 when it does not exist, 400 for an invalid body), then `requireTeamWriteRole(userId, teamId, res, notFoundMessage)` (membership through `requireTeamRole`, then `canWrite`, otherwise 403; for a team resolved by `teamFromResource`, a non-member gets the resolver's `404` and message instead, so the status does not reveal whether an id exists, while a read-only member keeps 403). Only then does the handler run, receiving `{ req, res, userId, teamId, role, input }`. The fifteen team-scoped write routes (`POST /alerts/rules`, `PUT` and `DELETE /alerts/rules/:id`, rule mute and unmute, `POST /sources`, `PUT` and `DELETE /sources/:id`, `POST /sources/:id/rotate-key`, `POST /maintenance-windows`, maintenance-window delete, incident acknowledge, resolve and reopen, `PUT /issues/:id`) are registered this way; `ROUTE_WRITE_GUARDS` in `backend/tests/unit/route-guards.ts` is the source of truth for the full list.
- Two inputs run before the gate because the gate needs the team they produce: the loader passed to `teamFromResource` and the body schema passed to `teamFromBody`/`teamFromResource`. Both must be free of side effects. The tests only force them to be named (schema imported from `validation/schemas`, loader a top-level constant); what the named function does is a review item.
- Enforcement has two layers. `backend/tests/unit/route-table.test.ts` builds the real app with `createApp()` for each combination of its config matrix and walks the Express layer stack: every layer must be on a known list, no mutating route may exist outside the API router mounted at `/api/v1`, and every mutating route of that router must be classified in `ROUTE_WRITE_GUARDS` (`backend/tests/unit/route-guards.ts`) as `{ kind: "write" }` (served only by the `writeRoute` handler) or as a justified allowlist entry. `backend/tests/unit/router-write-role.test.ts` parses `router.ts` through the TypeScript AST and pins what the runtime table cannot see: the shape of each `writeRoute` call and its resolver arguments, and the binding of the wrapper to the real `requireAuth` and `requireTeamWriteRole`. `backend/tests/unit/write-route.test.ts` proves the order auth, resolver, gate, handler. The behaviour (VIEWER 403 with no mutation, MEMBER success, VIEWER timeline 200) is pinned by the route tests in `backend/tests/integration/api.test.ts`.
- Threat model: the wrapper and the tests target accidental gaps, a route added without the wrapper or with work placed before the gate. Deliberately obfuscated registrations are a review concern, not something the tests promise to catch.
- Outside this rule: invite management (`canManageInvites`, OWNER and ADMIN only), subscriptions (per user), the admin routes (`requireAdmin`), and the saved-view routes (`/logs/views`). Saved views are not read-only for a `VIEWER`: any member may create and edit private views. Team-wide state (`isShared: true`, `isDefault: true`, and changes to a view that is already shared or default) needs `canManageShared` (OWNER or ADMIN). [docs/okf/api-authz-and-team-scoping.md](docs/okf/api-authz-and-team-scoping.md) describes the saved-view rules in full.
- Upgrading: `VIEWER` members of existing installations lose any write access they had before this rule. To check whether an instance has any, run `SELECT count(*) FROM "TeamMember" WHERE role = 'VIEWER'` against Postgres.

## Backend: who may read what

A team read needs membership in the team (`requireTeamRole`, or `requireResourceTeam` for the incident timeline); a non-member gets `403`, or the `404` of an unknown id on `GET /issues/:id`, `GET /alerts/incidents/:id/timeline` and `GET /query/jobs/:id`. What a role gets within a route is narrowed by three allow lists, so a role added later gets none of it until it is added on purpose: `canSeeSourceKeys` (key hints) and `canSeeMemberAddresses` (the `email` of another person) in `router.ts`, and `canManageInvites` (invites) in `team-service.ts`. `ROUTE_READ_ACCESS` in `backend/tests/unit/route-guards.ts` classifies every `GET` route of the API router; `backend/tests/unit/route-table.test.ts` fails for an unclassified route, for an entry without a route and when the routes or roles of this table differ from it. The test does not check that a handler enforces its row.

In the Roles column `public` needs no session, `any signed-in user` needs no team and `instance admin` is the global `ADMIN` user role.

| Route | Roles | Sensitive fields |
| ----- | ----- | ---------------- |
| `GET /health` | public | Instance data: which dependency is down (`checks`) is answered only with `METRICS_TOKEN`. |
| `GET /auth/settings` | public | Instance data: the registration mode. |
| `GET /auth/me` | any signed-in user | The caller's own address and instance role. |
| `GET /teams` | any signed-in user | The caller's own teams and team role. |
| `GET /sources` | OWNER, ADMIN, MEMBER, VIEWER | Key hints: OWNER, ADMIN. No route returns a stored ingest key. |
| `GET /logs` | OWNER, ADMIN, MEMBER, VIEWER | Log content. |
| `GET /logs/:id` | OWNER, ADMIN, MEMBER, VIEWER | Log content. |
| `GET /query/jobs/:id` | OWNER, ADMIN, MEMBER, VIEWER | Log content (facet, histogram and pattern results). |
| `GET /logs/views` | OWNER, ADMIN, MEMBER, VIEWER | Shared views and the caller's own; a view names its owner by user id only. |
| `GET /alerts/rules` | OWNER, ADMIN, MEMBER, VIEWER | None: a rule holds no notification target. |
| `GET /alerts/incidents` | OWNER, ADMIN, MEMBER, VIEWER | None. |
| `GET /alerts/incidents/:id/timeline` | OWNER, ADMIN, MEMBER, VIEWER | Member addresses (`email` of an event's `user`): OWNER, ADMIN, MEMBER. Comments are free text. |
| `GET /maintenance-windows` | OWNER, ADMIN, MEMBER, VIEWER | None. |
| `GET /dashboards/overview` | OWNER, ADMIN, MEMBER, VIEWER | Figures and service names derived from log content, recent incidents. |
| `GET /subscriptions` | OWNER, ADMIN, MEMBER, VIEWER | Notification targets: the caller's own subscriptions only, with their `config`. |
| `GET /issues` | OWNER, ADMIN, MEMBER, VIEWER | Member addresses (`email` of the `assignee`): OWNER, ADMIN, MEMBER. Titles come from log content. |
| `GET /issues/:id` | OWNER, ADMIN, MEMBER, VIEWER | As `GET /issues`. |
| `GET /teams/:id/invites` | OWNER, ADMIN | Invites, with the invitee's address; neither the token nor its hash. |
| `GET /admin/users` | instance admin | Instance data: every user's address. |
| `GET /admin/teams` | instance admin | Instance data: every team. |
| `GET /admin/teams/:id/members` | instance admin | Member addresses of any team. |
| `GET /admin/stats` | instance admin | Instance data: user, team and source counts. |
| `GET /stream/logs` | OWNER, ADMIN, MEMBER, VIEWER | Log content, live. |

Log content (the log, job and stream routes above, the reading `POST`s `/logs/*` and `/query/natural`, and what is derived from it) may hold anything a sender logged, addresses and secrets included; no role restriction redacts it. A member of any role sees the `config` of their own subscriptions (webhook URL, Slack or Teams hook URL, signing secret); no route returns another member's.
