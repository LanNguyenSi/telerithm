import { isIP } from "node:net";
import express from "express";
import { z } from "zod";
import { SEARCH_LIMIT_CEILING } from "../constants/search.js";
import { coercedIntSchema } from "../validation/schemas.js";

// Value handed to Express's `trust proxy` setting: a hop count, the
// `loopback` keyword, or a list of trusted proxy IPs/CIDRs. `undefined` means
// "do not trust any proxy" (Express's default), so `req.ip` is the socket peer.
export type TrustProxySetting = number | "loopback" | string[];

// Express trusts every hop (so any client can pick its own rate-limit key) when
// the hop count is unbounded or an entry covers the whole address space. These
// bounds keep a typo or a lazy "trust everything" value from getting there.
// No real deployment has more reverse proxies in front of the app than this,
// and a count above the real number of hops already lets a client choose its key.
export const TRUST_PROXY_MAX_HOPS = 10;
// Shortest accepted prefixes: /8 for IPv4 (one legacy class A block) and /32
// for IPv6 (the smallest block a provider is normally allocated). Anything
// shorter is a range of the internet, not a proxy.
export const TRUST_PROXY_MIN_IPV4_PREFIX = 8;
export const TRUST_PROXY_MIN_IPV6_PREFIX = 32;

const TRUST_PROXY_EXPECTED =
  "unset (no proxy trusted), a non-negative integer hop count of at most " +
  `${TRUST_PROXY_MAX_HOPS} (e.g. 1 for a single reverse proxy), "loopback", or a comma-separated list of ` +
  `proxy IPs/CIDRs (IPv4 prefix /${TRUST_PROXY_MIN_IPV4_PREFIX} or longer, IPv6 prefix /${TRUST_PROXY_MIN_IPV6_PREFIX} or longer)`;

// First 96 bits of an IPv4-mapped IPv6 address (::ffff:0:0/96) as a BigInt
// of the whole 128-bit value.
const IPV4_MAPPED_BASE = 0xffffn << 32n;

// Converts a valid IPv6 literal to its 128-bit value.
function ipv6ToBigInt(address: string): bigint {
  let text = address.split("%")[0] ?? address;
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [, head, a, b, c, d] = dotted;
    const hi = ((Number(a) << 8) | Number(b)).toString(16);
    const lo = ((Number(c) << 8) | Number(d)).toString(16);
    text = `${head}${hi}:${lo}`;
  }
  const halves = text.split("::");
  const toGroups = (part: string | undefined) => (part ? part.split(":") : []);
  const head = toGroups(halves[0]);
  const tail = toGroups(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n);
}

// Returns why a syntactically valid IP/CIDR entry is too broad to trust, or
// undefined when it is acceptable. A bare address is always fine.
function tooBroad(entry: string): string | undefined {
  const slash = entry.indexOf("/");
  if (slash === -1) return undefined;
  const address = entry.slice(0, slash);
  const prefix = Number(entry.slice(slash + 1));
  if (isIP(address) === 4) {
    return prefix < TRUST_PROXY_MIN_IPV4_PREFIX
      ? `IPv4 prefix /${prefix} is shorter than /${TRUST_PROXY_MIN_IPV4_PREFIX}`
      : undefined;
  }
  if (prefix < TRUST_PROXY_MIN_IPV6_PREFIX) {
    return `IPv6 prefix /${prefix} is shorter than /${TRUST_PROXY_MIN_IPV6_PREFIX}`;
  }
  // Express matches an IPv4 peer against an IPv6 range as its IPv4-mapped
  // form, so an IPv6 range that contains ::ffff:0:0/96 (for example ::/32 or
  // ::ffff:0:0/96 itself) trusts every IPv4 peer, and a mapped range longer
  // than /96 is an IPv4 range of prefix (length - 96).
  const value = ipv6ToBigInt(address);
  const shift = BigInt(128 - prefix);
  if (prefix <= 96 && value >> shift === IPV4_MAPPED_BASE >> shift) {
    return `the IPv6 range /${prefix} contains the IPv4-mapped block ::ffff:0:0/96, i.e. every IPv4 address`;
  }
  if (value >> 32n === IPV4_MAPPED_BASE >> 32n && prefix - 96 < TRUST_PROXY_MIN_IPV4_PREFIX) {
    return `the IPv4-mapped prefix /${prefix} is the IPv4 prefix /${prefix - 96}, shorter than /${TRUST_PROXY_MIN_IPV4_PREFIX}`;
  }
  return undefined;
}

// node:net's isIP accepts some IPv6 spellings (an embedded dotted IPv4 tail
// outside ::ffff:, a zone id) that Express's proxy-addr cannot parse; those
// would otherwise pass this check and only fail later inside app.set. Ask
// Express itself, so every accepted list is one it can use.
function expressRejects(entries: string[]): string | undefined {
  try {
    express().set("trust proxy", entries);
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

function isIpOrCidr(entry: string): boolean {
  const slash = entry.indexOf("/");
  if (slash === -1) return isIP(entry) !== 0;
  const version = isIP(entry.slice(0, slash));
  const prefix = entry.slice(slash + 1);
  if (version === 0 || !/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (version === 4 ? 32 : 128);
}

// Parses the TRUST_PROXY env var. Values that make Express trust all hops and
// that the bounds above can catch are rejected, not only the literal `true`:
// such a setting lets any client pick its own rate-limit key by sending
// X-Forwarded-For. A union of narrow ranges and a hop count above the real
// proxy chain are not caught (documented in docs/api.md).
export function parseTrustProxy(raw: string | undefined): TrustProxySetting | undefined {
  const value = (raw ?? "").trim();
  if (value === "") return undefined;
  if (value.toLowerCase() === "true") {
    throw new Error(
      "TRUST_PROXY=true is not allowed: it trusts every X-Forwarded-For entry, so clients could spoof " +
        `their IP and dodge the rate limiters. Expected ${TRUST_PROXY_EXPECTED}`,
    );
  }
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (!Number.isSafeInteger(hops) || hops > TRUST_PROXY_MAX_HOPS) {
      throw new Error(
        `TRUST_PROXY=${JSON.stringify(value)} is not allowed: a hop count above ${TRUST_PROXY_MAX_HOPS} ` +
          `trusts more proxies than any deployment has, so clients could spoof their IP and dodge the rate limiters. Expected ${TRUST_PROXY_EXPECTED}`,
      );
    }
    return hops;
  }
  if (value === "loopback") return "loopback";
  const entries = value.split(",").map((e) => e.trim());
  if (entries.every((e) => e !== "" && isIpOrCidr(e))) {
    for (const entry of entries) {
      const reason = tooBroad(entry);
      if (reason) {
        throw new Error(
          `TRUST_PROXY entry ${JSON.stringify(entry)} is not allowed: ${reason}, which trusts far more than a proxy ` +
            `and lets clients spoof their IP and dodge the rate limiters. Expected ${TRUST_PROXY_EXPECTED}`,
        );
      }
    }
    const unusable = expressRejects(entries);
    if (unusable) {
      throw new Error(
        `TRUST_PROXY=${JSON.stringify(value)} is invalid: Express cannot use it (${unusable}). Expected ${TRUST_PROXY_EXPECTED}`,
      );
    }
    return entries;
  }
  throw new Error(`TRUST_PROXY=${JSON.stringify(value)} is invalid. Expected ${TRUST_PROXY_EXPECTED}`);
}

// zod 4 compat (config-local: env URLs must keep their exact bytes, and there
// is no shared url schema to import from backend/src/validation/schemas.ts):
// zod 4's `.url()` and `z.url()` test the URL after stripping tabs, newlines
// and surrounding whitespace and output the stripped string; zod 3 tested
// `new URL(value)` and returned the input unchanged. The message is zod 3's.
function isRawUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}
const urlSchema = z.string().refine(isRawUrl, "Invalid url");

// zod 4's `.int()` also requires a *safe* integer and, for example, rejects
// PORT="9007199254740993" at startup; zod 3 accepted any integer value. The
// shared helper is imported from backend/src/validation/schemas.ts (same refine
// and zod 3 message), so it is not redefined here.
const configSchema = z.object({
  port: coercedIntSchema.default(4000),
  host: z.string().default("127.0.0.1"),
  nodeEnv: z.enum(["development", "production", "test"]).default("development"),
  databaseUrl: urlSchema,
  clickhouseUrl: urlSchema,
  logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  corsOrigins: z.string().default("http://localhost:3000"),
  redisUrl: urlSchema.default("redis://localhost:6379"),
  multiTenant: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  registrationMode: z.enum(["open", "invite-only", "approval"]).default("approval"),
  adminEmail: z
    .string()
    .email()
    .optional()
    .or(z.literal(""))
    .transform((v) => (v === "" ? undefined : v)),
  openaiApiKey: z.string().optional(), // Optional: AI query engine falls back to heuristic if not provided
  openaiBaseUrl: urlSchema.optional(), // Optional: OpenAI-compatible endpoint (e.g. Ollama, llama.cpp)
  openaiModel: z.string().optional(), // Optional: model name (default openai/gpt-oss-120b)
  openaiTimeoutMs: coercedIntSchema.positive().default(10000), // LLM call timeout
  maxLookbackMs: coercedIntSchema.positive().default(7 * 24 * 60 * 60 * 1000),
  // A value above the request schema's own limit ceiling would have no effect;
  // loadConfig clamps it to the ceiling and records a warning.
  maxPageSize: coercedIntSchema.min(50).default(SEARCH_LIMIT_CEILING),
  maxSyncRuntimeMs: coercedIntSchema.min(100).max(30_000).default(1500),
  // Async query jobs (facets, histogram and patterns) still pending: one team
  // and the whole backend process may hold this many at once, counted per
  // process. At either limit a request that would start a job answers 429.
  asyncJobsMaxInflightPerTeam: coercedIntSchema.min(1).default(20),
  asyncJobsMaxInflight: coercedIntSchema.min(1).default(100),
  // Open live tail streams (GET /stream/logs) one user may hold at once, counted
  // per backend process.
  maxStreamsPerUser: coercedIntSchema.min(1).default(5),
  // Strict per-user limit on routes that trigger a real notification dispatch
  // (currently POST /subscriptions/:id/test). Default: 5 requests / 5 minutes.
  notificationTestRateLimitWindowMs: coercedIntSchema.positive().default(5 * 60_000),
  notificationTestRateLimitMax: coercedIntSchema.positive().default(5),
  // Per-user limit on POST /stream/ticket (one ticket per live tail connection,
  // reconnects included). Default: 30 requests / 60 seconds.
  streamTicketRateLimitWindowMs: coercedIntSchema.positive().default(60_000),
  streamTicketRateLimitMax: coercedIntSchema.positive().default(30),
  // Per-user limit for the LLM-backed natural-language query routes
  // (POST /query/natural, plus POST /logs/search and GET /logs when
  // queryType is "natural"); all three share one bucket per user.
  // Default: 20 requests / 60 seconds.
  naturalQueryRateLimitWindowMs: coercedIntSchema.positive().default(60_000),
  naturalQueryRateLimitMax: coercedIntSchema.positive().default(20),
  // Alert rules one team may own (enabled or not, so PUT cannot dodge the cap
  // by disabling first). POST /alerts/rules answers 409 at the cap; teams
  // already above it keep their rules and cannot create until they delete.
  alertRulesMaxPerTeam: coercedIntSchema.positive().default(100),
  // Alert subscriptions one user may own in one team (enabled or not, so
  // disabling first does not open room for a new one). POST /subscriptions
  // answers 409 at the cap; a user already above it keeps their rows and cannot
  // create until they delete down under the cap.
  subscriptionsMaxPerUserPerTeam: coercedIntSchema.positive().default(20),
  // Max alert rules the evaluation worker evaluates in one tick. A tick's work
  // stays bounded whatever the number of accounts and teams; a keyset cursor
  // kept across ticks rotates the rules so every enabled rule is evaluated once
  // per pass of ceil(rules / budget) ticks (see alert-evaluation-worker.ts).
  alertEvalMaxRulesPerTick: coercedIntSchema.positive().default(1000),
  // Issues one team may own. At the cap an error with a new fingerprint
  // creates no issue; a known fingerprint is still counted and updated. The
  // check counts and then creates in two steps, so concurrent batches can
  // exceed the cap by the batches in flight (see issue-service.ts).
  issuesMaxPerTeam: coercedIntSchema.positive().default(10000),
  // Static token for GET /metrics and the per-dependency detail of
  // GET /api/v1/health (Authorization: Bearer). Unset or empty: /metrics
  // answers 404 (disabled) and health answers without the checks object; an
  // empty string must load cleanly because both prod composes pass
  // ${METRICS_TOKEN:-}. Trimmed first: Node trims header values, so a token
  // padded with white space could never match a presented bearer value; a
  // value that trims to empty counts as unset, anything shorter than 32
  // characters after trimming is refused, so a scrape token is not
  // brute-forceable.
  metricsToken: z
    .string()
    .trim()
    .transform((v) => (v === "" ? undefined : v))
    .optional()
    .refine((v) => v === undefined || v.length >= 32, {
      message: "METRICS_TOKEN must be at least 32 characters after trimming white space",
    }),
  // Opt-in proxy trust for the IP-keyed rate limiters; see parseTrustProxy.
  trustProxy: z
    .string()
    .optional()
    .transform((v, ctx) => {
      try {
        return parseTrustProxy(v);
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
        return z.NEVER;
      }
    }),
});

export type Config = z.infer<typeof configSchema>;

function loadConfig(): Config {
  const result = configSchema.safeParse({
    port: process.env.PORT,
    host: process.env.HOST,
    nodeEnv: process.env.NODE_ENV,
    databaseUrl: process.env.DATABASE_URL,
    clickhouseUrl: process.env.CLICKHOUSE_URL,
    logLevel: process.env.LOG_LEVEL,
    corsOrigins: process.env.CORS_ORIGINS,
    redisUrl: process.env.REDIS_URL,
    multiTenant: process.env.MULTI_TENANT,
    registrationMode: process.env.REGISTRATION_MODE,
    adminEmail: process.env.ADMIN_EMAIL,
    openaiApiKey: process.env.OPENAI_API_KEY,
    openaiBaseUrl: process.env.OPENAI_BASE_URL,
    openaiModel: process.env.OPENAI_MODEL,
    openaiTimeoutMs: process.env.OPENAI_TIMEOUT_MS,
    maxLookbackMs: process.env.MAX_LOOKBACK_MS,
    maxPageSize: process.env.MAX_PAGE_SIZE,
    maxSyncRuntimeMs: process.env.MAX_SYNC_RUNTIME_MS,
    asyncJobsMaxInflightPerTeam: process.env.ASYNC_JOBS_MAX_INFLIGHT_PER_TEAM,
    asyncJobsMaxInflight: process.env.ASYNC_JOBS_MAX_INFLIGHT,
    maxStreamsPerUser: process.env.MAX_STREAMS_PER_USER,
    notificationTestRateLimitWindowMs: process.env.NOTIFICATION_TEST_RATE_LIMIT_WINDOW_MS,
    notificationTestRateLimitMax: process.env.NOTIFICATION_TEST_RATE_LIMIT_MAX,
    streamTicketRateLimitWindowMs: process.env.STREAM_TICKET_RATE_LIMIT_WINDOW_MS,
    streamTicketRateLimitMax: process.env.STREAM_TICKET_RATE_LIMIT_MAX,
    naturalQueryRateLimitWindowMs: process.env.NATURAL_QUERY_RATE_LIMIT_WINDOW_MS,
    naturalQueryRateLimitMax: process.env.NATURAL_QUERY_RATE_LIMIT_MAX,
    alertRulesMaxPerTeam: process.env.ALERT_RULES_MAX_PER_TEAM,
    subscriptionsMaxPerUserPerTeam: process.env.SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM,
    alertEvalMaxRulesPerTick: process.env.ALERT_EVAL_MAX_RULES_PER_TICK,
    issuesMaxPerTeam: process.env.ISSUES_MAX_PER_TEAM,
    metricsToken: process.env.METRICS_TOKEN,
    trustProxy: process.env.TRUST_PROXY,
  });

  if (!result.success) {
    const formatted = result.error.flatten().fieldErrors;
    const missing = Object.entries(formatted)
      .map(([key, errors]) => `  ${key}: ${errors?.join(", ")}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${missing}`);
  }

  const data = result.data;
  if (data.maxPageSize > SEARCH_LIMIT_CEILING) {
    configWarnings.push(
      `MAX_PAGE_SIZE=${data.maxPageSize} is above the cap of ${SEARCH_LIMIT_CEILING}, the largest limit a search request may ask for; using ${SEARCH_LIMIT_CEILING}`,
    );
    data.maxPageSize = SEARCH_LIMIT_CEILING;
  }

  return data;
}

// Problems loadConfig corrected instead of rejecting. The logger imports this
// module, so the warnings are logged by server.ts once the logger exists.
export const configWarnings: string[] = [];

export const config = loadConfig();
