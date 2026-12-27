import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { apiRouter, hasValidMetricsToken } from "./api/rest/router.js";
import { config } from "./config/index.js";
import { createChildLogger } from "./logger.js";
import { describeUnhandledError } from "./utils/error-log.js";
import { httpRequestsTotal, httpRequestDuration, registry } from "./metrics/index.js";
import swaggerUi from "swagger-ui-express";
import { openApiSpec } from "./api/openapi.js";

const log = createChildLogger("http");

// /stream/logs takes a one-time `?ticket=` because EventSource can't set
// Authorization headers. A ticket is spent on first use, but strip it before
// logging so it does not land in the http access log, and as a safety net
// strip every other query parameter whose name ends in "token" (token= from
// older clients, access_token= from OAuth-style ones) or is named
// "authorization": a credential that travels in the URL must never be
// logged, whatever it is called.
function redactTokenQuery(url: string): string {
  return url.replace(/([?&])([\w-]*token|ticket|authorization)=[^&#]*/gi, "$1$2=REDACTED");
}

// redactTokenQuery only sees query parameters, but POST /invites/:token/accept
// carries its invite token in the PATH, where the query rule cannot reach it.
// Redact that one segment before logging; the id in DELETE /invites/:id is not
// a credential, so only a path ending in "/accept" after "/invites/<seg>" is
// touched. Any NEW route that takes a credential in its path must be added to
// this rule (or move the credential to a header or the body).
function redactTokenPath(url: string): string {
  return url.replace(/(\/invites\/)[^/?#]+(\/accept)(?![^/?#])/gi, "$1REDACTED$2");
}

// Route label for requests that match no route: every 404 and the /docs static
// handler have req.route undefined. The general limiter and cors answer before
// this middleware, so their 429s and CORS preflights are neither counted nor
// logged; route-level limiters answer later and keep their route label.
// Labelling unmatched requests with the raw path would let any probe path mint
// its own time series (unbounded cardinality), so they all share this one
// constant. Matched routes keep the router-relative pattern (req.route.path)
// for series continuity with existing dashboards.
export const UNMATCHED_ROUTE = "_unmatched";

// The two ingest routes, matched the way Express matches them (any letter case,
// an optional trailing slash). The global JSON parser leaves their bodies alone:
// router.ts parses them after the ingest limiter and the API-key check.
const INGEST_PATH = /^\/api\/v1\/ingest\/[^/]+(\/raw)?\/?$/i;

// What a request body the parsers refuse is answered with, by the status the
// parser put on its error.
const BODY_REJECTIONS: Record<number, string> = {
  400: "Malformed request body",
  413: "Request body too large",
  415: "Unsupported request body encoding or charset",
};

// The parsers' errors carry `expose` (the sender's fault) and the status. The
// text is ours: the parser's message can quote the body or a header.
function bodyRejection(err: unknown): { status: number; error: string } | null {
  if (typeof err !== "object" || err === null) return null;
  const { expose, status } = err as { expose?: unknown; status?: unknown };
  if (expose !== true || typeof status !== "number") return null;
  const error = BODY_REJECTIONS[status];
  return error === undefined ? null : { status, error };
}

export function createApp() {
  const app = express();

  // Behind a reverse proxy (Traefik) req.ip would be the proxy's address and
  // every client would share one rate-limit bucket. TRUST_PROXY (off by
  // default) tells Express how many proxy hops to trust so req.ip, which the
  // IP-keyed limiters use, becomes the real client address. Never set to
  // `true`: config rejects it, since it makes X-Forwarded-For spoofable.
  if (config.trustProxy !== undefined) {
    app.set("trust proxy", config.trustProxy);
  }

  // 2.2 — Security headers
  app.use(helmet());

  // 2.3 — Restrictive CORS
  const allowedOrigins = config.corsOrigins.split(",").map((o) => o.trim());
  app.use(
    cors({
      origin: config.nodeEnv === "development" ? true : allowedOrigins,
      credentials: true,
      methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-API-Key"],
    }),
  );

  // 2.1 — Rate limiting: general
  // Before any body parser, so a refused request is not read into memory and
  // parsed.
  app.use(
    rateLimit({
      windowMs: 60_000,
      limit: 200,
      standardHeaders: "draft-7",
      legacyHeaders: false,
      message: { error: "Too many requests, please try again later" },
    }),
  );

  // 5.1 — Prometheus metrics middleware
  app.use((req, res, next) => {
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    const start = performance.now();

    res.on("finish", () => {
      const duration = Math.round(performance.now() - start);
      const route = req.route?.path ?? UNMATCHED_ROUTE;
      const safeUrl = redactTokenPath(redactTokenQuery(req.originalUrl));

      log.info(
        { requestId, method: req.method, url: safeUrl, status: res.statusCode, durationMs: duration },
        `${req.method} ${safeUrl} ${res.statusCode}`,
      );

      // Skip metrics endpoint itself to avoid recursion
      if (req.path !== "/metrics") {
        httpRequestsTotal.inc({ method: req.method, route, status: String(res.statusCode) });
        httpRequestDuration.observe({ method: req.method, route, status: String(res.statusCode) }, duration);
      }
    });

    next();
  });

  // JSON bodies, 1 MB; behind the limiter, and behind the access log so a
  // refused body is logged and counted like any other answer.
  const jsonBodyParser = express.json({ limit: "1mb" });
  app.use(function parseJsonBody(req, res, next) {
    if (INGEST_PATH.test(req.path)) {
      next();
      return;
    }
    jsonBodyParser(req, res, next);
  });

  // 5.1 — Prometheus metrics endpoint
  // Behind the METRICS_TOKEN bearer token (DEPLOYMENT.md, "Prometheus
  // metrics"): 404 when METRICS_TOKEN is unset (endpoint disabled), 401 on a
  // wrong or missing token, the Prometheus text only with the token. The token
  // travels in the Authorization header, never in the URL, so the access log
  // (URL only) cannot record it.
  app.get("/metrics", async (req, res) => {
    if (!config.metricsToken) {
      res.status(404).end();
      return;
    }
    if (!hasValidMetricsToken(req.header("authorization"))) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    res.set("Content-Type", registry.contentType);
    res.end(await registry.metrics());
  });

  // 5.2 — OpenAPI documentation
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));
  app.get("/openapi.json", (_req, res) => res.json(openApiSpec));

  app.use("/api/v1", apiRouter);

  // 2.6 — Central error handler (must be after routes)
  // The log line never carries the arguments of a Prisma call (a validation
  // error prints them, a subscription's webhook URL among them), the raw path
  // parameter of a URIError, or anything after a literal `://`:
  // describeUnhandledError logs the class name and the call frames of those two
  // classes without a message, and cuts every other text at its first `://`
  // (scheme kept, the rest dropped). Limits: an escaped or percent-encoded URL
  // and one with a single slash are not recognised, a `file://` frame is logged
  // as it is, and an indented `at ...` line of an unusual stack header can come
  // back as a frame, or real frames are lost (the cases are in error-log.ts).
  // The error object itself is never logged (a body-parser SyntaxError carries
  // the raw body).
  // requestId is the one the access log line and X-Request-Id carry.
  // A body the parsers refuse is the sender's error, not ours: it gets its 4xx
  // here and only the access log line.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const rejected = bodyRejection(err);
    if (rejected) {
      res.status(rejected.status).json({ error: rejected.error });
      return;
    }
    const requestId = res.getHeader("X-Request-Id");
    log.error(
      { requestId: typeof requestId === "string" ? requestId : undefined, ...describeUnhandledError(err) },
      "Unhandled error",
    );
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
