import {
  SEARCH_FILTER_FIELD_MAX_LENGTH,
  SEARCH_FILTERS_MAX,
  SEARCH_FILTER_VALUE_MAX_LENGTH,
  SEARCH_QUERY_MAX_LENGTH,
} from "../constants/search.js";

export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Telerithm API",
    version: "1.0.0",
    description:
      "AI-powered log analytics platform. JSON request bodies are limited to 1 MB (10 MB on the ingest routes): a larger body answers 413, malformed JSON 400 and an unsupported charset or encoding 415, each as `{ error }`.",
  },
  servers: [{ url: "/api/v1" }],
  paths: {
    "/health": {
      get: {
        summary: "Health check",
        description:
          "Unauthenticated: answers 200 (all dependencies ok) or 503 (degraded) with `{ status }` only; the body names no dependency. The per-dependency `checks` object is included only when the request carries `Authorization: Bearer <METRICS_TOKEN>`, the same static token that guards the Prometheus endpoint GET /metrics at the app root (401 with a wrong or missing token, 404 when METRICS_TOKEN is unset).",
        tags: ["System"],
        responses: {
          200: {
            description: "All services healthy (`checks` only with a valid METRICS_TOKEN bearer token)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/HealthResponse" } } },
          },
          503: {
            description:
              "One or more services degraded (`checks` only with a valid METRICS_TOKEN bearer token)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/HealthResponse" } } },
          },
        },
      },
    },
    "/auth/register": {
      post: {
        summary: "Register a new user",
        tags: ["Auth"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/RegisterRequest" } } },
        },
        responses: {
          201: {
            description: "User registered",
            content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } },
          },
          400: {
            description:
              "Validation error, invite-only mode, or in open mode a registration that could not be completed. In approval mode an address that already has an account answers 201 `pending_approval` like a new one and nothing is written. In open mode the 201 or 400 tells whether an address has an account",
          },
        },
      },
    },
    "/auth/login": {
      post: {
        summary: "Login with credentials",
        tags: ["Auth"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/LoginRequest" } } },
        },
        responses: {
          200: {
            description: "Login successful",
            content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } },
          },
          401: {
            description:
              "Invalid credentials; in approval mode every failed login, a pending account included, answers `Invalid credentials, or the account is not approved yet`. A disabled account, and in the other modes a pending one, is named only when the password is right",
          },
        },
      },
    },
    "/auth/logout": {
      post: {
        summary: "End the session of the presented token",
        description:
          "Deletes only the session of the bearer token that is sent; other sessions of the same user stay valid.",
        tags: ["Auth"],
        security: [{ bearerAuth: [] }],
        responses: {
          204: { description: "Session deleted" },
          401: { description: "Missing, expired or unknown token, or the user is not ACTIVE" },
        },
      },
    },
    "/auth/me": {
      get: {
        summary: "The authenticated user",
        description:
          "The caller as the database has them (id, email, name, role, status), for authorization decisions in the frontend.",
        tags: ["Auth"],
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: "The user" },
          401: { description: "Missing, expired or unknown token, or the user is not ACTIVE" },
        },
      },
    },
    "/teams": {
      get: {
        summary: "List teams for authenticated user",
        tags: ["Teams"],
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: "List of teams" }, 401: { description: "Unauthorized" } },
      },
      post: {
        summary: "Create a new team",
        tags: ["Teams"],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/CreateTeamRequest" } } },
        },
        responses: {
          201: { description: "Team created" },
          400: { description: "Validation error, or single-tenant mode" },
          401: { description: "Unauthorized" },
          409: { description: "A team with this slug already exists" },
        },
      },
    },
    "/sources": {
      get: {
        summary: "List log sources for a team",
        description:
          "Each source carries a masked key hint (`keyHint`, for example `lf_****a7c1`) only for OWNER and ADMIN; for MEMBER and VIEWER the field is absent. No role gets the full `apiKey` here: the server stores only its hash, so a lost key is replaced with `POST /sources/{id}/rotate-key`.",
        tags: ["Sources"],
        parameters: [{ name: "teamId", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "List of sources" },
          403: { description: "Not a member of the team" },
        },
      },
      post: {
        summary: "Create a new log source",
        description:
          "The response includes the new source's full ingest key (`apiKey`) for every role that may create a source, once. It is shown only in this response and cannot be read again; later reads return only the masked `keyHint` to OWNER and ADMIN.",
        tags: ["Sources"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/CreateSourceRequest" } } },
        },
        responses: { 201: { description: "Source created" } },
      },
    },
    "/sources/{id}": {
      put: {
        summary: "Rename a log source",
        description:
          "OWNER, ADMIN and MEMBER may rename; a VIEWER gets 403. A source of a team the caller is not in answers 404 like an unknown id. The response carries the masked `keyHint` only for OWNER and ADMIN and never the full `apiKey`.",
        tags: ["Sources"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: { name: { type: "string", minLength: 2 } },
              },
            },
          },
        },
        responses: {
          200: { description: "Renamed source" },
          400: { description: "Invalid body" },
          403: { description: "Read-only role" },
          404: { description: "Source not found" },
        },
      },
      delete: {
        summary: "Delete a log source",
        description:
          "OWNER and ADMIN only; a MEMBER or VIEWER gets 403 and a source of a team the caller is not in answers 404 like an unknown id. Removes the source and invalidates its ingest key at once. Logs already stored for the source are not deleted; they expire with the table-wide retention (30 days).",
        tags: ["Sources"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Source deleted" },
          403: { description: "Role may not delete sources" },
          404: { description: "Source not found" },
        },
      },
    },
    "/sources/{id}/rotate-key": {
      post: {
        summary: "Rotate a log source's ingest key",
        description:
          "OWNER and ADMIN only; a MEMBER or VIEWER gets 403 and a source of a team the caller is not in answers 404 like an unknown id. The new key replaces the old one in place and the old key is rejected immediately (no grace period). The response carries the new full `apiKey`, once; copy it from there, it cannot be read again.",
        tags: ["Sources"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Source with its new ingest key" },
          403: { description: "Role may not rotate keys" },
          404: { description: "Source not found" },
        },
      },
    },
    "/ingest/{sourceId}": {
      post: {
        summary: "Ingest log entries",
        tags: ["Ingest"],
        security: [{ apiKeyAuth: [] }],
        parameters: [{ name: "sourceId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/IngestRequest" } } },
        },
        responses: {
          202: {
            description: "Logs accepted",
            content: { "application/json": { schema: { $ref: "#/components/schemas/IngestResponse" } } },
          },
          400: {
            description:
              "Malformed JSON, batch body invalid, or its content rejected by storage (must not be resent unchanged)",
          },
          401: { description: "Missing API key" },
          403: { description: "Invalid API key" },
          404: { description: "Source not found" },
          413: { description: "Body over 10 MB, or more parsed log entries than the batch cap allows" },
          415: { description: "Unsupported body encoding or charset" },
          503: {
            description: "Storage temporarily unavailable; Retry-After header, send the batch again later",
          },
        },
      },
    },
    "/ingest/{sourceId}/raw": {
      post: {
        summary: "Ingest raw log lines (one line per log entry)",
        tags: ["Ingest"],
        security: [{ apiKeyAuth: [] }],
        parameters: [{ name: "sourceId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: { "text/plain": { schema: { type: "string" } } },
        },
        responses: {
          202: {
            description: "Logs accepted",
            content: { "application/json": { schema: { $ref: "#/components/schemas/IngestResponse" } } },
          },
          400: {
            description: "Empty body, or its content rejected by storage (must not be resent unchanged)",
          },
          401: { description: "Missing API key" },
          403: { description: "Invalid API key" },
          404: { description: "Source not found" },
          413: { description: "Body over 10 MB, or more lines than the batch cap allows" },
          415: { description: "Content type is not text/*, or unsupported body encoding or charset" },
          503: {
            description: "Storage temporarily unavailable; Retry-After header, send the batch again later",
          },
        },
      },
    },
    "/logs/search": {
      post: {
        summary: "Search logs",
        tags: ["Logs"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/SearchRequest" } } },
        },
        responses: {
          200: {
            description: "Search results",
            content: { "application/json": { schema: { $ref: "#/components/schemas/SearchResponse" } } },
          },
        },
      },
    },
    "/logs/context": {
      post: {
        summary: "Fetch surrounding events around an anchor log",
        tags: ["Logs"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/ContextRequest" } } },
        },
        responses: {
          200: {
            description: "Context events",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ContextResponse" } } },
          },
        },
      },
    },
    "/logs/facets": {
      post: {
        summary: "Fetch top-value facets for the current search scope",
        tags: ["Logs"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/FacetsRequest" } } },
        },
        responses: {
          200: {
            description: "Facet values and counts",
            content: { "application/json": { schema: { $ref: "#/components/schemas/FacetsResponse" } } },
          },
        },
      },
    },
    "/logs/histogram": {
      post: {
        summary: "Fetch log volume histogram for the current search scope",
        tags: ["Logs"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/HistogramRequest" } } },
        },
        responses: {
          200: {
            description: "Histogram buckets",
            content: { "application/json": { schema: { $ref: "#/components/schemas/HistogramResponse" } } },
          },
        },
      },
    },
    "/logs/patterns": {
      post: {
        summary: "Fetch grouped log patterns for current search scope",
        tags: ["Logs"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/PatternsRequest" } } },
        },
        responses: {
          200: {
            description: "Pattern groups",
            content: { "application/json": { schema: { $ref: "#/components/schemas/PatternsResponse" } } },
          },
        },
      },
    },
    "/logs/views": {
      get: {
        summary: "List saved log views for current user/team",
        tags: ["Logs"],
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "teamId", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          200: {
            description: "Saved views",
            content: { "application/json": { schema: { $ref: "#/components/schemas/SavedViewsResponse" } } },
          },
        },
      },
      post: {
        summary: "Create saved log view",
        tags: ["Logs"],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/SavedViewCreateRequest" } },
          },
        },
        responses: {
          201: {
            description: "Saved view created",
            content: { "application/json": { schema: { $ref: "#/components/schemas/SavedViewResponse" } } },
          },
        },
      },
    },
    "/logs/views/{id}": {
      put: {
        summary: "Update saved log view",
        tags: ["Logs"],
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/SavedViewUpdateRequest" } },
          },
        },
        responses: {
          200: {
            description:
              "Saved view updated. When OWNER/ADMIN clears the default flag of another user's private view, the view omits name and definition",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SavedViewUpdateResponse" } },
            },
          },
        },
      },
      delete: {
        summary: "Delete saved log view",
        tags: ["Logs"],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "teamId", in: "query", required: true, schema: { type: "string" } },
        ],
        responses: { 204: { description: "Deleted" } },
      },
    },
    "/logs/views/{id}/duplicate": {
      post: {
        summary: "Duplicate saved log view",
        tags: ["Logs"],
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/SavedViewDuplicateRequest" } },
          },
        },
        responses: {
          201: {
            description: "Duplicate created",
            content: { "application/json": { schema: { $ref: "#/components/schemas/SavedViewResponse" } } },
          },
        },
      },
    },
    "/logs": {
      get: {
        summary: "Query logs via GET",
        tags: ["Logs"],
        parameters: [
          { name: "teamId", in: "query", required: true, schema: { type: "string" } },
          { name: "query", in: "query", schema: { type: "string", maxLength: SEARCH_QUERY_MAX_LENGTH } },
          { name: "queryType", in: "query", schema: { type: "string", enum: ["sql", "natural"] } },
          { name: "limit", in: "query", schema: { type: "integer", default: 100 } },
          { name: "offset", in: "query", schema: { type: "integer", default: 0 } },
        ],
        responses: { 200: { description: "Search results" } },
      },
    },
    "/query/natural": {
      post: {
        summary: "Translate natural language query to structured explorer plan",
        tags: ["Logs"],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/NaturalQueryRequest" } } },
        },
        responses: {
          200: {
            description: "Structured natural-language plan",
            content: { "application/json": { schema: { $ref: "#/components/schemas/NaturalQueryPlan" } } },
          },
        },
      },
    },
    "/query/jobs/{id}": {
      get: {
        summary: "Read async query job status/result",
        tags: ["Logs"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Job state" }, 404: { description: "Job not found" } },
      },
    },
    "/alerts/rules": {
      get: {
        summary: "List alert rules",
        tags: ["Alerts"],
        parameters: [{ name: "teamId", in: "query", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "List of alert rules" } },
      },
      post: {
        summary: "Create an alert rule",
        description:
          "`query` is matched as a substring of the log message. `condition` is one of GREATER_THAN, LESS_THAN, EQUALS, CHANGES_BY; ANOMALY_DETECTED is rejected. Requires a team role that may write (VIEWER gets 403).",
        tags: ["Alerts"],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
        responses: {
          201: { description: "Created rule" },
          400: { description: "Invalid body" },
          403: { description: "Not a member, or read-only role" },
          409: { description: "Per-team rule cap reached (ALERT_RULES_MAX_PER_TEAM)" },
        },
      },
    },
    "/alerts/rules/{id}": {
      put: {
        summary: "Update an alert rule",
        description:
          "Partial update; send only the fields to change. Same field rules as create, except that queryType cannot be changed (it is ignored).",
        tags: ["Alerts"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
        responses: {
          200: { description: "Updated rule" },
          400: { description: "Invalid body" },
          403: { description: "Not a member, or read-only role" },
          404: { description: "Rule not found" },
        },
      },
      delete: {
        summary: "Delete an alert rule",
        description:
          "Hard delete. Every subscription to this rule is deleted with it, whichever team owns it (in one transaction, so none turns into a team-wide subscription); its incidents are deleted with it as well.",
        tags: ["Alerts"],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          204: { description: "Deleted" },
          403: { description: "Not a member, or read-only role" },
          404: { description: "Rule not found" },
        },
      },
    },
    "/alerts/incidents": {
      get: {
        summary: "List alert incidents",
        tags: ["Alerts"],
        parameters: [{ name: "teamId", in: "query", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "List of incidents" } },
      },
    },
    "/dashboards/overview": {
      get: {
        summary: "Get dashboard overview metrics",
        tags: ["Dashboards"],
        parameters: [{ name: "teamId", in: "query", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Dashboard summary" } },
      },
    },
    "/stream/ticket": {
      post: {
        summary: "Issue a one-time ticket for the log stream",
        description:
          "Returns a random single-use ticket that opens GET /stream/logs?ticket=... for the given team without an Authorization header (EventSource cannot send one). The ticket is valid for 60 seconds, is consumed by its first use, and is bound to the caller's session and the team. Ask for a new ticket before every connection, reconnects included. Needs a team membership of any role.",
        tags: ["Streaming"],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["teamId"],
                properties: { teamId: { type: "string" } },
              },
            },
          },
        },
        responses: {
          201: {
            description: "Ticket issued",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ticket: { type: "string" },
                    expiresInSeconds: { type: "integer", example: 60 },
                  },
                },
              },
            },
          },
          400: { description: "teamId missing" },
          401: { description: "Missing or invalid bearer token" },
          403: { description: "Not a member of the team" },
          429: {
            description:
              "Too many ticket requests from this user (STREAM_TICKET_RATE_LIMIT_MAX per STREAM_TICKET_RATE_LIMIT_WINDOW_MS, default 30 per 60 seconds, shared by all the user's sessions); body { error, retryAfter }, with a Retry-After header",
          },
        },
      },
    },
    "/stream/logs": {
      get: {
        summary: "Server-Sent Events log stream",
        description:
          "Authenticates with the bearer in the Authorization header, or with a one-time ?ticket= from POST /stream/ticket (EventSource cannot set headers). The session token is not accepted as a query parameter. When both are sent, the header wins and the ticket is not consumed. A ticket opens the stream of the team it was issued for only; an unknown, expired, already used or other-team ticket answers 401 with the same body. The session and the membership of the caller in the team are re-checked on every 15-second heartbeat; the stream ends at the first heartbeat after the user stops being ACTIVE, is removed from the team or the session is gone. One user may hold at most MAX_STREAMS_PER_USER (default 5) open streams per backend process; the next request answers 429. A connection holds at most 4 MiB of unsent data plus one event: further log events are dropped, and once the reader is back at or below the limit it receives one event named dropped with data { count }. A reader above the limit that takes nothing between two heartbeats is disconnected.",
        tags: ["Streaming"],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "teamId", in: "query", required: true, schema: { type: "string" } },
          {
            name: "ticket",
            in: "query",
            schema: { type: "string" },
            description:
              "One-time stream ticket (use when the Authorization header is not available, e.g. EventSource).",
          },
          { name: "sourceId", in: "query", schema: { type: "string" } },
          { name: "service", in: "query", schema: { type: "string" } },
          { name: "host", in: "query", schema: { type: "string" } },
          { name: "level", in: "query", schema: { type: "string" } },
          { name: "query", in: "query", schema: { type: "string" } },
        ],
        responses: {
          200: { description: "SSE stream", content: { "text/event-stream": {} } },
          401: {
            description: "Missing or invalid bearer token, or an unknown, expired, used or other-team ticket",
          },
          429: {
            description:
              "The user already holds MAX_STREAMS_PER_USER (default 5) open streams on this backend process; body { error }, no stream is opened",
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer" },
      apiKeyAuth: { type: "apiKey", in: "header", name: "X-API-Key" },
    },
    schemas: {
      HealthResponse: {
        type: "object",
        required: ["status"],
        properties: {
          status: { type: "string", enum: ["ok", "degraded"] },
          checks: {
            type: "object",
            description: "Present only when the request carries a valid METRICS_TOKEN bearer token",
            properties: {
              postgres: { type: "string" },
              clickhouse: { type: "string" },
              redis: { type: "string" },
            },
          },
        },
      },
      RegisterRequest: {
        type: "object",
        required: ["email", "password", "name"],
        properties: {
          email: { type: "string", format: "email" },
          password: { type: "string", minLength: 6 },
          name: { type: "string", minLength: 2 },
        },
      },
      LoginRequest: {
        type: "object",
        required: ["email", "password"],
        properties: {
          email: { type: "string", format: "email" },
          password: { type: "string", minLength: 6 },
        },
      },
      AuthResponse: {
        type: "object",
        properties: {
          token: { type: "string" },
          user: {
            type: "object",
            properties: { id: { type: "string" }, email: { type: "string" }, name: { type: "string" } },
          },
        },
      },
      CreateTeamRequest: {
        type: "object",
        required: ["name", "slug"],
        properties: { name: { type: "string" }, slug: { type: "string", pattern: "^[a-z0-9-]+$" } },
      },
      CreateSourceRequest: {
        type: "object",
        required: ["teamId", "name", "type"],
        properties: {
          teamId: { type: "string" },
          name: { type: "string" },
          type: {
            type: "string",
            enum: ["HTTP", "SYSLOG_UDP", "SYSLOG_TCP", "FILEBEAT", "DOCKER", "CLOUDWATCH"],
          },
        },
      },
      IngestRequest: {
        type: "object",
        description:
          "An entry whose timestamp is more than 24 hours in the future or more than 30 days in the past is stored at the batch's receive time and keeps the timestamp it came with in `fields.original_timestamp`.",
        required: ["logs"],
        properties: {
          logs: { type: "array", minItems: 1, items: { oneOf: [{ type: "string" }, { type: "object" }] } },
          format: { type: "string", enum: ["json", "syslog_rfc3164", "syslog_rfc5424", "plain"] },
          batchId: { type: "string" },
        },
      },
      IngestResponse: {
        type: "object",
        properties: {
          accepted: { type: "integer" },
          rejected: { type: "integer" },
          errors: { type: "array" },
          batchId: { type: "string" },
        },
      },
      SearchRequest: {
        type: "object",
        required: ["teamId"],
        properties: {
          teamId: { type: "string" },
          sourceId: { type: "string" },
          startTime: { type: "string", format: "date-time" },
          endTime: { type: "string", format: "date-time" },
          query: { type: "string", maxLength: SEARCH_QUERY_MAX_LENGTH },
          queryType: { type: "string", enum: ["sql", "natural"], default: "sql" },
          limit: { type: "integer", default: 100, maximum: 500 },
          offset: { type: "integer", default: 0 },
          pageToken: { type: "string" },
        },
      },
      ContextRequest: {
        type: "object",
        required: ["teamId", "sourceId", "timestamp"],
        properties: {
          teamId: { type: "string" },
          sourceId: { type: "string" },
          timestamp: { type: "string", format: "date-time" },
          before: { type: "integer", default: 20, minimum: 1, maximum: 100 },
          after: { type: "integer", default: 20, minimum: 1, maximum: 100 },
          scope: { type: "string", enum: ["source", "service", "host"], default: "source" },
          service: { type: "string" },
          host: { type: "string" },
        },
      },
      ContextResponse: {
        type: "object",
        properties: {
          before: { type: "array" },
          after: { type: "array" },
        },
      },
      FacetsRequest: {
        type: "object",
        required: ["teamId"],
        properties: {
          teamId: { type: "string" },
          sourceId: { type: "string" },
          startTime: { type: "string", format: "date-time" },
          endTime: { type: "string", format: "date-time" },
          query: { type: "string", maxLength: SEARCH_QUERY_MAX_LENGTH },
          queryType: { type: "string", enum: ["sql", "natural"], default: "sql" },
          filters: { type: "array", maxItems: SEARCH_FILTERS_MAX },
          fields: {
            type: "array",
            items: {
              type: "string",
              enum: ["service", "level", "host", "sourceId", "env", "region", "status_code", "route"],
            },
          },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        },
      },
      FacetsResponse: {
        type: "object",
        properties: {
          facets: {
            type: "array",
            items: {
              type: "object",
              properties: {
                field: { type: "string" },
                buckets: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      value: { type: "string" },
                      count: { type: "integer" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      HistogramRequest: {
        type: "object",
        required: ["teamId"],
        properties: {
          teamId: { type: "string" },
          sourceId: { type: "string" },
          startTime: { type: "string", format: "date-time" },
          endTime: { type: "string", format: "date-time" },
          query: { type: "string", maxLength: SEARCH_QUERY_MAX_LENGTH },
          queryType: { type: "string", enum: ["sql", "natural"], default: "sql" },
          filters: { type: "array", maxItems: SEARCH_FILTERS_MAX },
          interval: { type: "string", enum: ["minute", "5m", "15m", "hour", "day"], default: "5m" },
        },
      },
      HistogramResponse: {
        type: "object",
        properties: {
          interval: { type: "string" },
          buckets: {
            type: "array",
            items: {
              type: "object",
              properties: {
                start: { type: "string", format: "date-time" },
                end: { type: "string", format: "date-time" },
                count: { type: "integer" },
              },
            },
          },
        },
      },
      PatternsRequest: {
        type: "object",
        required: ["teamId"],
        properties: {
          teamId: { type: "string" },
          sourceId: { type: "string" },
          startTime: { type: "string", format: "date-time" },
          endTime: { type: "string", format: "date-time" },
          query: { type: "string", maxLength: SEARCH_QUERY_MAX_LENGTH },
          queryType: { type: "string", enum: ["sql", "natural"], default: "sql" },
          filters: { type: "array", maxItems: SEARCH_FILTERS_MAX },
          groupBy: {
            type: "string",
            enum: ["none", "service", "level", "service_level"],
            default: "service_level",
          },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        },
      },
      PatternsResponse: {
        type: "object",
        properties: {
          patterns: {
            type: "array",
            items: {
              type: "object",
              properties: {
                key: { type: "string" },
                signature: { type: "string" },
                sampleMessage: { type: "string" },
                count: { type: "integer" },
                latestTimestamp: { type: "string", format: "date-time" },
                service: { type: "string" },
                level: { type: "string" },
                host: { type: "string" },
              },
            },
          },
        },
      },
      SavedViewDefinition: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["raw", "patterns"] },
          startTime: { type: "string", format: "date-time" },
          endTime: { type: "string", format: "date-time" },
          relativeTime: { type: "string" },
          text: { type: "string", maxLength: SEARCH_QUERY_MAX_LENGTH },
          sourceId: { type: "string" },
          filters: { type: "array", maxItems: SEARCH_FILTERS_MAX },
          columns: { type: "array", items: { type: "string" } },
          sortBy: { type: "string", enum: ["timestamp", "level", "service", "host"] },
          sortDirection: { type: "string", enum: ["asc", "desc"] },
          facets: { type: "array", maxItems: SEARCH_FILTERS_MAX },
          exclusions: { type: "array", maxItems: SEARCH_FILTERS_MAX },
          pageSize: { type: "integer" },
        },
      },
      SavedViewCreateRequest: {
        type: "object",
        required: ["teamId", "name", "definition"],
        properties: {
          teamId: { type: "string" },
          name: { type: "string" },
          isShared: { type: "boolean" },
          isDefault: { type: "boolean" },
          definition: { $ref: "#/components/schemas/SavedViewDefinition" },
        },
      },
      SavedViewUpdateRequest: {
        type: "object",
        properties: {
          teamId: { type: "string" },
          name: { type: "string" },
          isShared: { type: "boolean" },
          isDefault: { type: "boolean" },
          definition: { $ref: "#/components/schemas/SavedViewDefinition" },
        },
      },
      SavedViewDuplicateRequest: {
        type: "object",
        required: ["teamId"],
        properties: {
          teamId: { type: "string" },
          name: { type: "string" },
        },
      },
      SavedView: {
        type: "object",
        properties: {
          id: { type: "string" },
          teamId: { type: "string" },
          ownerUserId: { type: "string", nullable: true },
          name: { type: "string" },
          isShared: { type: "boolean" },
          isDefault: { type: "boolean" },
          definition: { $ref: "#/components/schemas/SavedViewDefinition" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      SavedViewStub: {
        type: "object",
        description:
          "Identity and flags of a saved view the caller cannot read (returned when OWNER/ADMIN clears the default flag of another user's private view)",
        properties: {
          id: { type: "string" },
          teamId: { type: "string" },
          ownerUserId: { type: "string", nullable: true },
          isShared: { type: "boolean" },
          isDefault: { type: "boolean" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      SavedViewResponse: {
        type: "object",
        properties: { view: { $ref: "#/components/schemas/SavedView" } },
      },
      SavedViewUpdateResponse: {
        type: "object",
        properties: {
          view: {
            // anyOf, not oneOf: neither schema forbids extra properties, so a
            // full view also matches SavedViewStub and oneOf would reject it.
            anyOf: [
              { $ref: "#/components/schemas/SavedView" },
              { $ref: "#/components/schemas/SavedViewStub" },
            ],
          },
        },
      },
      SavedViewsResponse: {
        type: "object",
        properties: { views: { type: "array", items: { $ref: "#/components/schemas/SavedView" } } },
      },
      SearchResponse: {
        type: "object",
        properties: {
          logs: { type: "array" },
          total: { type: "integer" },
          requestId: { type: "string" },
          partial: { type: "boolean" },
          query: { type: "string" },
          executionTimeMs: { type: "number" },
          cached: { type: "boolean" },
          nextPageToken: { type: "string" },
        },
      },
      NaturalQueryRequest: {
        type: "object",
        required: ["teamId", "query"],
        properties: {
          teamId: { type: "string" },
          query: { type: "string", minLength: 3, maxLength: SEARCH_QUERY_MAX_LENGTH },
        },
      },
      LogFilter: {
        type: "object",
        required: ["field", "operator", "value"],
        properties: {
          field: { type: "string", maxLength: SEARCH_FILTER_FIELD_MAX_LENGTH },
          operator: { type: "string", enum: ["eq", "neq", "gt", "lt", "contains"] },
          value: {
            oneOf: [{ type: "string", maxLength: SEARCH_FILTER_VALUE_MAX_LENGTH }, { type: "number" }],
          },
        },
      },
      NaturalQueryPlan: {
        type: "object",
        required: ["explanation", "filtersApplied"],
        properties: {
          explanation: { type: "string" },
          inferredTimeRange: {
            type: "object",
            required: ["startTime", "endTime"],
            properties: {
              startTime: { type: "string", format: "date-time" },
              endTime: { type: "string", format: "date-time" },
            },
          },
          filtersApplied: { type: "array", items: { $ref: "#/components/schemas/LogFilter" } },
          textTerms: { type: "array", items: { type: "string" } },
          warnings: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};
