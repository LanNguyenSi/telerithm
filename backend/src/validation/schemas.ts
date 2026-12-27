import { z } from "zod";
import {
  SEARCH_FILTER_FIELD_MAX_LENGTH,
  SEARCH_FILTERS_MAX,
  SEARCH_FILTER_VALUE_MAX_LENGTH,
  SEARCH_LIMIT_CEILING,
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_MAX_TOKENS,
  searchQueryTokens,
} from "../constants/search.js";

// ---------------------------------------------------------------------------
// Helpers that keep the zod 3 semantics these schemas were written against:
// zod 4's native formats changed accept sets or outputs, so the old behaviour
// is pinned here; the inputs each helper must keep are pinned by
// tests/unit/zod4-compat.test.ts.
// ---------------------------------------------------------------------------

// zod 3's `.datetime()` (precision null, offset false, local false): full date
// with leap-year rules, minute precision with optional seconds and fraction,
// mandatory "Z". zod 4's `z.iso.datetime()` requires seconds and rejects
// "2026-01-01T10:00Z", which the frontend sends. The message is zod 3's.
// The source is exactly zod 3's `datetimeRegex({ precision: null, offset:
// false, local: false })`: its seconds unit is `(:[0-5]\d(\.\d+)?)?`, not a
// group around an optional seconds unit (which also accepts a bare "10:00:Z").
export const dateTimeRegex =
  /^((\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\d|3[01])|(0[469]|11)-(0[1-9]|[12]\d|30)|(02)-(0[1-9]|1\d|2[0-8])))T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z)$/;
const dateTimeSchema = z.string().regex(dateTimeRegex, "Invalid datetime");

// zod 4's `.int()` additionally requires a *safe* integer and rejects e.g.
// 9007199254740992, which zod 3 accepted (JSON bodies and env strings can
// carry it). Number.isInteger keeps the zod 3 accept set and message.
const INT_V3_MESSAGE = "Expected integer, received float";
const intSchema = z.number().refine((value) => Number.isInteger(value), INT_V3_MESSAGE);
export const coercedIntSchema = z.coerce.number().refine((value) => Number.isInteger(value), INT_V3_MESSAGE);

// zod 3's `z.number()` accepted Infinity (reachable from JSON `1e999`); zod 4's
// rejects it. NaN is rejected by both. Used where a value is a free-form
// number with no `.int()` behind it.
export const numberSchema = z.custom<number>(
  (value) => typeof value === "number" && !Number.isNaN(value),
  "Expected number",
);

const levelSchema = z.enum(["debug", "info", "warn", "error", "fatal"]);

// The database stores no NUL character and no unpaired surrogate. A sign-up name
// is refused before the address is looked up: only a free address reaches the
// insert, so its failure would tell a free address from a taken one. The email
// check already refuses both, and the password is only hashed.
function isStorableText(value: string): boolean {
  return !value.includes("\0") && !/\p{Surrogate}/u.test(value);
}

export const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(2).max(100).refine(isStorableText, "Name contains characters that cannot be stored"),
});

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

export const streamTicketSchema = z.object({
  teamId: z.string().min(1),
});

export const createTeamSchema = z.object({
  name: z.string().min(2).max(100),
  slug: z
    .string()
    .min(2)
    .regex(/^[a-z0-9-]+$/),
});

export const createSourceSchema = z.object({
  teamId: z.string().min(1),
  name: z.string().trim().min(2).max(100),
  type: z.enum(["HTTP", "SYSLOG_UDP", "SYSLOG_TCP", "FILEBEAT", "DOCKER", "CLOUDWATCH"]),
});

export const renameSourceSchema = z.object({
  name: z.string().trim().min(2).max(100),
});

// Alert rules are authored through the API with the four conditions the
// evaluation worker implements. ANOMALY_DETECTED is not accepted (the worker
// skips it), and neither is a queryType other than the default: `query` is
// matched as a substring of the log message, so SQL or natural-language text
// would silently never match.
const alertRuleConditionSchema = z.enum(["GREATER_THAN", "LESS_THAN", "EQUALS", "CHANGES_BY"]);

const alertRuleFields = {
  name: z.string().trim().min(2).max(200),
  description: z.string().max(1000),
  query: z.string().trim().min(1).max(1000),
  queryType: z.literal("sql"),
  condition: alertRuleConditionSchema,
  threshold: intSchema.min(0),
  windowMinutes: intSchema.min(1).max(1440),
  enabled: z.boolean(),
};

export const createAlertRuleSchema = z.object({
  teamId: z.string().min(1),
  name: alertRuleFields.name,
  description: alertRuleFields.description.optional(),
  query: alertRuleFields.query,
  queryType: alertRuleFields.queryType.optional(),
  condition: alertRuleFields.condition,
  threshold: alertRuleFields.threshold,
  windowMinutes: alertRuleFields.windowMinutes,
  enabled: alertRuleFields.enabled.default(true),
});

// Partial update: only the keys present are changed, and the team is never
// taken from the body (it comes from the rule). `description: null` clears it.
// queryType is not editable: the worker ignores it, and create only accepts the
// default.
export const updateAlertRuleSchema = z
  .object({
    name: alertRuleFields.name.optional(),
    description: alertRuleFields.description.nullable().optional(),
    query: alertRuleFields.query.optional(),
    condition: alertRuleFields.condition.optional(),
    threshold: alertRuleFields.threshold.optional(),
    windowMinutes: alertRuleFields.windowMinutes.optional(),
    enabled: alertRuleFields.enabled.optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "At least one field is required",
  });

export const logFilterSchema = z.object({
  field: z.string().max(SEARCH_FILTER_FIELD_MAX_LENGTH),
  operator: z.enum(["eq", "neq", "gt", "lt", "contains"]),
  value: z.union([z.string().max(SEARCH_FILTER_VALUE_MAX_LENGTH), numberSchema]),
});

export const searchSchema = z.object({
  teamId: z.string().min(1),
  sourceId: z.string().optional(),
  startTime: dateTimeSchema.optional(),
  endTime: dateTimeSchema.optional(),
  query: z.string().max(SEARCH_QUERY_MAX_LENGTH).optional(),
  queryType: z.enum(["sql", "natural"]).default("sql"),
  filters: z.array(logFilterSchema).max(SEARCH_FILTERS_MAX).optional(),
  sortBy: z.enum(["timestamp", "level", "service", "host"]).default("timestamp"),
  sortDirection: z.enum(["asc", "desc"]).default("desc"),
  limit: intSchema.min(1).max(SEARCH_LIMIT_CEILING).default(100),
  offset: intSchema.min(0).default(0),
  pageToken: z.string().optional(),
});

const facetFieldSchema = z.enum([
  "service",
  "level",
  "host",
  "sourceId",
  "env",
  "region",
  "status_code",
  "route",
]);

const searchScopeSchema = searchSchema.omit({
  sortBy: true,
  sortDirection: true,
  limit: true,
  offset: true,
});

export const facetsSchema = searchScopeSchema.extend({
  fields: z.array(facetFieldSchema).min(1).max(12).default(["service", "level", "host", "sourceId"]),
  limit: intSchema.min(1).max(50).default(10),
  async: z.boolean().default(false),
});

export const histogramSchema = searchScopeSchema.extend({
  interval: z.enum(["minute", "5m", "15m", "hour", "day"]).default("5m"),
  async: z.boolean().default(false),
});

export const patternsSchema = searchScopeSchema.extend({
  groupBy: z.enum(["none", "service", "level", "service_level"]).default("service_level"),
  limit: intSchema.min(1).max(200).default(50),
  async: z.boolean().default(false),
});

// A saved view replays its definition as a search, so its lists carry the same
// caps as the search request they turn into: a saved view can never hold more
// than a search accepts.
const savedViewFacetFilterSchema = z.object({
  field: z.string().max(SEARCH_FILTER_FIELD_MAX_LENGTH),
  value: z.string().max(SEARCH_FILTER_VALUE_MAX_LENGTH),
});

const savedViewDefinitionBaseSchema = z.object({
  mode: z.enum(["raw", "patterns"]).optional(),
  startTime: dateTimeSchema.optional(),
  endTime: dateTimeSchema.optional(),
  relativeTime: z.string().optional(),
  text: z.string().max(SEARCH_QUERY_MAX_LENGTH).optional(),
  sourceId: z.string().optional(),
  filters: z.array(logFilterSchema).max(SEARCH_FILTERS_MAX).default([]),
  columns: z.array(z.string()).default([]),
  sortBy: z.enum(["timestamp", "level", "service", "host"]).default("timestamp"),
  sortDirection: z.enum(["asc", "desc"]).default("desc"),
  facets: z.array(savedViewFacetFilterSchema).max(SEARCH_FILTERS_MAX).default([]),
  exclusions: z.array(savedViewFacetFilterSchema).max(SEARCH_FILTERS_MAX).default([]),
  pageSize: intSchema.min(1).max(500).default(50),
});

// Replaying a saved view in the search screen sends one `filters` entry per
// facet and per exclusion, plus at most one entry each for the level (eq),
// service (contains) and host (contains) form fields, which the screen takes
// from the first matching entry of the definition's `filters` and sends only
// when its value is non-empty. Other `filters` entries are not replayed.
const REPLAYED_FORM_FILTERS = [
  { field: "level", operator: "eq" },
  { field: "service", operator: "contains" },
  { field: "host", operator: "contains" },
] as const;

function savedViewReplayFilterCount(definition: {
  filters: Array<{ field: string; operator: string; value: string | number }>;
  facets: unknown[];
  exclusions: unknown[];
}): number {
  const formFilters = REPLAYED_FORM_FILTERS.filter((slot) => {
    const match = definition.filters.find(
      (item) => item.field === slot.field && item.operator === slot.operator,
    );
    return match !== undefined && String(match.value) !== "";
  }).length;
  return formFilters + definition.facets.length + definition.exclusions.length;
}

export const savedViewDefinitionSchema = savedViewDefinitionBaseSchema.superRefine((definition, ctx) => {
  if (definition.text !== undefined && searchQueryTokens(definition.text).length > SEARCH_QUERY_MAX_TOKENS) {
    ctx.addIssue({
      code: "custom",
      path: ["text"],
      message: `text is limited to ${SEARCH_QUERY_MAX_TOKENS} search terms`,
    });
  }
  if (savedViewReplayFilterCount(definition) > SEARCH_FILTERS_MAX) {
    ctx.addIssue({
      code: "custom",
      path: ["facets"],
      message: `facets, exclusions and the level, service and host filters together are limited to ${SEARCH_FILTERS_MAX} entries`,
    });
  }
});

export const createSavedViewSchema = z.object({
  teamId: z.string().min(1),
  name: z.string().min(1).max(120),
  isShared: z.boolean().default(false),
  isDefault: z.boolean().default(false),
  definition: savedViewDefinitionSchema,
});

export const updateSavedViewSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  isShared: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  definition: savedViewDefinitionSchema.optional(),
});

// POST /logs/views/:id/duplicate takes the team in the body, so the schema is
// what bounds the optional copy name (createSavedViewSchema's cap). No min(1):
// an empty or whitespace-only name falls back to "<name> (copy)" in
// LogViewService.duplicate.
export const duplicateSavedViewSchema = z.object({
  teamId: z.string().min(1),
  name: z.string().max(120).optional(),
});

export const contextSchema = z.object({
  teamId: z.string().min(1),
  sourceId: z.string().min(1),
  timestamp: dateTimeSchema,
  before: intSchema.min(1).max(100).default(20),
  after: intSchema.min(1).max(100).default(20),
  scope: z.enum(["source", "service", "host"]).default("source"),
  service: z.string().optional(),
  host: z.string().optional(),
});

export const naturalQuerySchema = z.object({
  teamId: z.string().min(1),
  query: z.string().min(3).max(SEARCH_QUERY_MAX_LENGTH),
});

export const incidentActionSchema = z.object({
  comment: z.string().max(1000).optional(),
});

// The EMAIL channel exists in the database enum, but no mail transport does
// (backend/src/services/notification/channels/email.ts only logs), so a new or
// changed subscription may not pick it. Existing EMAIL subscriptions are left
// alone: an update that does not send `channel` still passes.
export const EMAIL_CHANNEL_UNSUPPORTED_MESSAGE =
  "EMAIL subscriptions are not supported yet because no email transport is configured; use WEBHOOK, SLACK or MSTEAMS";

const subscriptionChannelSchema = z
  .enum(["EMAIL", "WEBHOOK", "SLACK", "MSTEAMS"])
  .refine((channel) => channel !== "EMAIL", { message: EMAIL_CHANNEL_UNSUPPORTED_MESSAGE });

// The channel decides which config keys exist and how long their values may
// be. Every value is a string: a URL at most 2048 characters, the signing
// secret at most 256, the EMAIL address at most 320 (the practical bound for
// one address; no other email field is length-capped). Unknown keys, other
// value types and longer strings answer 400. The rules cover writes only: a
// row stored before them keeps its keys and is still delivered, because the
// dispatcher reads only the keys of its channel.
export const SUBSCRIPTION_CONFIG_MAX_URL_LENGTH = 2048;
export const SUBSCRIPTION_CONFIG_MAX_SECRET_LENGTH = 256;
export const SUBSCRIPTION_CONFIG_MAX_EMAIL_LENGTH = 320;

const SUBSCRIPTION_CONFIG_KEYS_BY_CHANNEL: Record<string, readonly string[]> = {
  WEBHOOK: ["url", "secret"],
  SLACK: ["webhook_url"],
  MSTEAMS: ["webhook_url"],
  EMAIL: ["email"],
};

const SUBSCRIPTION_CONFIG_KEYS = [...new Set(Object.values(SUBSCRIPTION_CONFIG_KEYS_BY_CHANNEL).flat())];

const SUBSCRIPTION_CONFIG_MAX_LENGTH: Record<string, number> = {
  url: SUBSCRIPTION_CONFIG_MAX_URL_LENGTH,
  webhook_url: SUBSCRIPTION_CONFIG_MAX_URL_LENGTH,
  secret: SUBSCRIPTION_CONFIG_MAX_SECRET_LENGTH,
  email: SUBSCRIPTION_CONFIG_MAX_EMAIL_LENGTH,
};

// One error string for the first rule the config breaks, or null when it holds.
// Without a channel only the rules that hold for every channel are checked: a
// PUT that carries a config but no channel does not know the stored channel yet,
// so the route checks the config it will store against the channel it resolves.
export function subscriptionConfigError(
  channel: string | undefined,
  config: Record<string, unknown>,
): string | null {
  const channelKeys = channel === undefined ? undefined : SUBSCRIPTION_CONFIG_KEYS_BY_CHANNEL[channel];
  const allowed = channelKeys ?? SUBSCRIPTION_CONFIG_KEYS;
  for (const [key, value] of Object.entries(config)) {
    if (!allowed.includes(key)) {
      const where = channel === undefined ? "" : ` for channel ${channel}`;
      return `Unknown subscription config key "${key}"${where}; allowed keys: ${allowed.join(", ")}`;
    }
    if (typeof value !== "string") {
      return `The subscription config key "${key}" must be a string`;
    }
    const max = SUBSCRIPTION_CONFIG_MAX_LENGTH[key];
    if (max !== undefined && value.length > max) {
      return `The subscription config key "${key}" must be at most ${max} characters`;
    }
  }
  return null;
}

// The PUT body can only be checked without the channel (the create schema below
// checks its config against the channel in the same body).
const subscriptionConfigSchema = z.record(z.string(), z.unknown()).superRefine((config, ctx) => {
  const error = subscriptionConfigError(undefined, config);
  if (error !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
});

export const createSubscriptionSchema = z
  .object({
    teamId: z.string().min(1),
    ruleId: z.string().optional(),
    channel: subscriptionChannelSchema,
    config: z.record(z.string(), z.unknown()),
    severities: z.array(z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"])).optional(),
  })
  .superRefine((data, ctx) => {
    const error = subscriptionConfigError(data.channel, data.config);
    if (error !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: error, path: ["config"] });
  });

export const updateSubscriptionSchema = z.object({
  channel: subscriptionChannelSchema.optional(),
  config: subscriptionConfigSchema.optional(),
  severities: z.array(z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"])).optional(),
  enabled: z.boolean().optional(),
});

export const issueQuerySchema = z.object({
  teamId: z.string().min(1),
  query: z.string().optional(),
  status: z.enum(["NEW", "ONGOING", "RESOLVED", "IGNORED"]).optional(),
  service: z.string().optional(),
  level: z.string().optional(),
  sortBy: z.enum(["lastSeen", "firstSeen", "eventCount", "service", "level", "status"]).default("lastSeen"),
  sortDirection: z.enum(["asc", "desc"]).default("desc"),
  limit: coercedIntSchema.min(1).max(200).default(50),
  offset: coercedIntSchema.min(0).default(0),
});

export const issueUpdateSchema = z.object({
  status: z.enum(["NEW", "ONGOING", "RESOLVED", "IGNORED"]).optional(),
  assigneeId: z.string().nullable().optional(),
});

export const muteRuleSchema = z.object({
  durationMinutes: intSchema.min(1).max(43200), // max 30 days
});

export const maintenanceWindowSchema = z.object({
  teamId: z.string().min(1),
  name: z.string().min(2).max(200),
  startsAt: dateTimeSchema,
  endsAt: dateTimeSchema,
});

export const createInviteSchema = z.object({
  role: z.enum(["ADMIN", "MEMBER", "VIEWER"]).default("MEMBER"),
  email: z.string().email().optional(),
});

export const updateUserRoleSchema = z.object({
  role: z.enum(["USER", "ADMIN"]).optional(),
  status: z.enum(["ACTIVE", "PENDING", "DISABLED"]).optional(),
  disabled: z.boolean().optional(),
});

export const addUserToTeamSchema = z.object({
  teamId: z.string().min(1),
  role: z.enum(["OWNER", "ADMIN", "MEMBER", "VIEWER"]).default("MEMBER"),
});

// One ingest request carries at most this many log entries after parsing.
// Three checks bound it: ingestSchema below caps the logs array elements
// (more answers 400 like any other validation failure), IngestionService.ingest
// re-checks the parsed entry count because a string element can expand into
// many entries (more answers 413 with nothing inserted), and the
// /ingest/:sourceId/raw route bounds its body lines the same way (413).
// Far above the JS SDK's default batchSize of 10 and the shipped forwarder
// configs' per-request sizes (Vector max_events 100, Fluentd
// chunk_limit_records 500), and it bounds the fire-and-forget issue-tracking
// fan-out per batch.
export const MAX_INGEST_BATCH = 1000;

export const ingestSchema = z.object({
  logs: z
    .array(
      z.union([
        z.string(),
        z.object({
          timestamp: dateTimeSchema.optional(),
          level: levelSchema.optional(),
          service: z.string().optional(),
          host: z.string().optional(),
          message: z.string().optional(),
          fields: z.record(z.string(), z.union([z.string(), numberSchema, z.boolean()])).optional(),
        }),
      ]),
    )
    .min(1)
    .max(MAX_INGEST_BATCH),
  format: z.enum(["json", "syslog_rfc3164", "syslog_rfc5424", "plain"]).optional(),
  batchId: z.string().optional(),
});
