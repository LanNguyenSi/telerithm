import { randomUUID } from "node:crypto";
import type {
  DashboardSummary,
  LogFilter,
  LogFacetQuery,
  LogFacetResult,
  LogHistogramQuery,
  LogHistogramResult,
  LogPatternsQuery,
  LogPatternsResult,
  LogQuery,
  LogSearchResult,
  NLQTranslation,
} from "../../types/domain.js";
import { LogRepository } from "../../repositories/log-repository.js";
import { AIService } from "../ai/ai-service.js";
import { AlertService } from "../alert/alert-service.js";
import { cache } from "../../cache/cache-service.js";
import { config } from "../../config/index.js";
import { nlqFilterPrunedTotal, nlqRelaxedFallbackUsedTotal } from "../../metrics/index.js";
import { DOMAIN_STOPWORDS } from "../../constants/nlq.js";
import { createChildLogger } from "../../logger.js";

const DASHBOARD_CACHE_TTL = 30; // seconds

// What a failed async job reports to the caller: the error of the query can
// quote the database, so it goes to the log only.
const ASYNC_JOB_FAILED = "Query failed";

const log = createChildLogger("query-service");

type AsyncStatus = "pending" | "completed" | "failed";
type FacetHints = Partial<Record<"service" | "host" | "level", Set<string>>>;
type PrunedFilter = {
  field: string;
  value: string;
  reason: "empty" | "unknown_value" | "redundant";
};
type AsyncJobRecord = {
  requestId: string;
  // The team whose logs produced this job's data: the payload is team-scoped
  // log data, so the route serving it must be able to authorize against a team.
  // Membership is checked at poll time, deliberately not ownership of the job:
  // any member can re-derive the same payload by re-running the query, and
  // owner-gating would keep letting a user who has since left the team poll it.
  teamId: string;
  status: AsyncStatus;
  createdAt: number;
  data?: unknown;
  error?: string;
};

// Thrown by startAsyncJob and reserveSyncSlot, before any query is started, when
// the team or the process already has its configured number of jobs in flight.
export class AsyncJobCapError extends Error {
  constructor(
    readonly limit: "team" | "process",
    readonly max: number,
  ) {
    super(
      limit === "team"
        ? `Team already has ${max} async query jobs in flight`
        : `Process already has ${max} async query jobs in flight`,
    );
    this.name = "AsyncJobCapError";
  }
}

export type SyncSlot = {
  release(): void;
  convertToJob(running: Promise<unknown>): { requestId: string; partial: true; cached: false };
};

const ASYNC_TTL_MS = 5 * 60 * 1000;

export class QueryService {
  private readonly aiService = new AIService();
  private readonly logRepo = new LogRepository();
  private readonly alertService = new AlertService();
  private readonly asyncJobs = new Map<string, AsyncJobRecord>();

  async search(query: LogQuery): Promise<LogSearchResult> {
    const requestId = randomUUID();
    if (query.queryType === "natural" && query.query) {
      return this.searchNatural(query, requestId);
    }
    return this.searchManual(query, requestId);
  }

  private async searchManual(query: LogQuery, requestId: string): Promise<LogSearchResult> {
    const result = await this.logRepo.search(query);
    return { ...result, requestId };
  }

  private async searchNatural(query: LogQuery, requestId: string): Promise<LogSearchResult> {
    // Load facet hints without user-provided filters (AI decides its own)
    const facetHints = await this.loadFacetHints({ ...query, filters: [] });

    const translation = await this.aiService.translateQuery(query.query!, query.teamId, {
      facetHints: this.facetHintsToArrays(facetHints),
      formContext: query.context,
    });

    // Validate only AI-generated filters — no user filters mixed in
    const validated = this.validateGeneratedFilters(translation.filtersApplied, facetHints);
    for (const pruned of validated.pruned) {
      nlqFilterPrunedTotal.inc({ field: pruned.field, reason: pruned.reason });
    }
    const aiFilters = validated.filters;

    // AI time range > form context > query-level fallback, then bounded so a
    // range proposed by the language model can never exceed the lookback.
    const { startTime, endTime } = this.boundedTimeRange(query, translation);

    // Strip textTerms already covered by AI filters to avoid redundant AND conditions
    const filterValues = new Set(
      aiFilters.map((f) => String(f.value).toLowerCase()).flatMap((v) => v.split(/\s+/)),
    );
    const textTerms = (translation.textTerms ?? [])
      .filter((term) => !DOMAIN_STOPWORDS.has(term.toLowerCase()))
      .filter((term) => !filterValues.has(term.toLowerCase()))
      .filter((term, index, all) => all.indexOf(term) === index)
      .join(" ")
      .trim();

    const plannedQuery: LogQuery = {
      ...query,
      filters: aiFilters,
      startTime,
      endTime,
      queryType: "sql",
      // If all textTerms were covered by AI filters, use undefined (no freetext search).
      // Falling back to the raw NL query would trigger heuristic parsing of the full phrase.
      query: textTerms.length > 0 ? textTerms : undefined,
    };

    const plannedResult = await this.logRepo.search(plannedQuery);

    // Relaxed fallback: if AI filters give 0 results, retry without any filters
    if (plannedResult.total === 0 && aiFilters.length > 0) {
      nlqRelaxedFallbackUsedTotal.inc({ result: "triggered" });
      const relaxedResult = await this.logRepo.search({ ...plannedQuery, filters: [] });
      if (relaxedResult.total > 0) {
        nlqRelaxedFallbackUsedTotal.inc({ result: "recovered" });
        return { ...relaxedResult, requestId };
      }
      nlqRelaxedFallbackUsedTotal.inc({ result: "still_zero" });
    }

    return { ...plannedResult, requestId };
  }

  // The time range a natural search runs at, from AI range > form context >
  // request range. Whatever pair is finally used (its two ends may come from
  // different sources) must parse at both ends with the start not after the
  // end, and span at most maxLookbackMs after the shortening described on
  // clampTimeRange. An unusable pair falls back to the request's own range,
  // bounded the same way; a request range that cannot itself be checked is
  // passed through unchanged for the repository.
  private boundedTimeRange(
    query: LogQuery,
    translation: NLQTranslation,
  ): { startTime?: string; endTime?: string } {
    const bounded = this.clampTimeRange(
      translation.inferredTimeRange?.startTime ??
        query.context?.currentTimeRange?.startTime ??
        query.startTime,
      translation.inferredTimeRange?.endTime ?? query.context?.currentTimeRange?.endTime ?? query.endTime,
    );
    if (bounded) return bounded;
    return (
      this.clampTimeRange(query.startTime, query.endTime) ?? {
        startTime: query.startTime,
        endTime: query.endTime,
      }
    );
  }

  // The instant an ISO string parses to, or null when it does not parse or the
  // instant's UTC year lies outside 0000 to 9999: an expanded year cannot be
  // written as a plain ISO string, so ClickHouse would refuse it.
  private static isoInstantMs(value: string): number | null {
    const ms = new Date(value).getTime();
    if (!Number.isFinite(ms)) return null;
    const year = new Date(ms).getUTCFullYear();
    return year >= 0 && year <= 9999 ? ms : null;
  }

  // Returns the pair as UTC ISO strings when both ends parse and the start is
  // not after the end, null otherwise. A pair longer than maxLookbackMs is
  // shortened: when its end is after the current time and its start is not,
  // the end becomes the current time first; a pair still longer than the
  // limit then starts maxLookbackMs before its end. A pair inside the limit
  // is never changed, even one that ends in the future, and a pair that
  // starts after the current time keeps its end.
  private clampTimeRange(
    startTime: string | undefined,
    endTime: string | undefined,
  ): { startTime: string; endTime: string } | null {
    if (startTime === undefined || endTime === undefined) return null;
    const startMs = QueryService.isoInstantMs(startTime);
    const endMs = QueryService.isoInstantMs(endTime);
    if (startMs === null || endMs === null || startMs > endMs) return null;
    if (endMs - startMs > config.maxLookbackMs) {
      const nowMs = Date.now();
      const cappedEndMs = endMs > nowMs && startMs <= nowMs ? nowMs : endMs;
      return {
        startTime: new Date(Math.max(startMs, cappedEndMs - config.maxLookbackMs)).toISOString(),
        endTime: new Date(cappedEndMs).toISOString(),
      };
    }
    return {
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(endMs).toISOString(),
    };
  }

  async explainNaturalQuery(teamId: string, naturalQuery: string) {
    return await this.aiService.translateQuery(naturalQuery, teamId);
  }

  async getContext(query: {
    teamId: string;
    sourceId: string;
    timestamp: string;
    before: number;
    after: number;
    scope: "source" | "service" | "host";
    service?: string;
    host?: string;
  }) {
    return this.logRepo.getContext(query);
  }

  async getFacets(query: LogFacetQuery): Promise<LogFacetResult> {
    return this.logRepo.getFacets(query);
  }

  async getHistogram(query: LogHistogramQuery): Promise<LogHistogramResult> {
    return this.logRepo.getHistogram(query);
  }

  async getPatterns(query: LogPatternsQuery): Promise<LogPatternsResult> {
    return this.logRepo.getPatterns(query);
  }

  // Starts a job unless the team or the process already has its configured
  // number of jobs in flight; then it throws AsyncJobCapError without calling
  // the producer, so the route can answer 429. When both limits are reached the
  // team limit is the one reported.
  startAsyncJob<T>(
    teamId: string,
    producer: () => Promise<T>,
  ): { requestId: string; partial: true; cached: false } {
    const reserved = this.reserveAsyncSlot(teamId);
    // A producer that throws before returning a promise settles the job as
    // failed too, otherwise its pending record would hold a slot until expiry.
    let running: Promise<T>;
    try {
      running = producer();
    } catch (error) {
      running = Promise.reject(error);
    }
    return this.settleJobWith(reserved, running);
  }

  // Takes a slot for a query that runs inside the sync budget, under the same
  // limits as a job: it throws AsyncJobCapError, before any query is started,
  // when the team or the process is at its limit. The count and the slot are
  // taken in one synchronous step. The caller then calls exactly one of
  // release (the query finished or failed in time) and convertToJob (it outlived
  // the budget: the slot becomes the job, which adopts the running query).
  reserveSyncSlot(teamId: string): SyncSlot {
    const reserved = this.reserveAsyncSlot(teamId);
    let used = false;
    return {
      release: () => {
        if (used) return;
        used = true;
        this.asyncJobs.delete(reserved.requestId);
      },
      convertToJob: (running) => {
        if (used) throw new Error("Sync slot already used");
        used = true;
        return this.settleJobWith(reserved, running);
      },
    };
  }

  private reserveAsyncSlot(teamId: string): { requestId: string; teamId: string; createdAt: number } {
    this.cleanupAsyncJobs();
    this.assertAsyncJobCap(teamId);
    const reserved = { requestId: randomUUID(), teamId, createdAt: Date.now() };
    this.asyncJobs.set(reserved.requestId, { ...reserved, status: "pending" });
    return reserved;
  }

  private settleJobWith(
    base: { requestId: string; teamId: string; createdAt: number },
    running: Promise<unknown>,
  ): { requestId: string; partial: true; cached: false } {
    const { requestId } = base;
    void running
      .then((data) => {
        this.asyncJobs.set(requestId, { ...base, status: "completed", createdAt: Date.now(), data });
      })
      .catch((error) => {
        log.error({ err: error, requestId }, "Async query job failed");
        this.asyncJobs.set(requestId, {
          ...base,
          status: "failed",
          createdAt: Date.now(),
          error: ASYNC_JOB_FAILED,
        });
      });
    return { requestId, partial: true, cached: false };
  }

  // Returns the raw record including teamId so the caller can authorize before
  // handing out the payload. Callers must not serialize this straight to the
  // client (see the route, which projects the public fields).
  getAsyncJob(requestId: string): {
    requestId: string;
    teamId: string;
    status: AsyncStatus;
    data?: unknown;
    error?: string;
  } | null {
    this.cleanupAsyncJobs();
    const job = this.asyncJobs.get(requestId);
    if (!job) return null;
    return {
      requestId: job.requestId,
      teamId: job.teamId,
      status: job.status,
      data: job.data,
      error: job.error,
    };
  }

  getMaxSyncRuntimeMs(): number {
    return config.maxSyncRuntimeMs;
  }

  async getDashboardSummary(teamId: string): Promise<DashboardSummary> {
    const cacheKey = `dashboard:overview:${teamId}`;
    const cached = await cache.get<DashboardSummary>(cacheKey);
    if (cached) {
      return cached;
    }

    const [stats, incidents] = await Promise.all([
      this.logRepo.getStats(teamId),
      this.alertService.listIncidents(teamId),
    ]);

    const summary: DashboardSummary = {
      teamId,
      totalLogs: stats.totalLogs,
      errorRate: stats.errorRate,
      services: stats.services,
      recentIncidents: incidents.slice(0, 5),
    };

    await cache.set(cacheKey, summary, DASHBOARD_CACHE_TTL);
    return summary;
  }

  // Inflight means a pending record: completed, failed and expired records do
  // not count. Callers run cleanupAsyncJobs first so an expired record is gone.
  private assertAsyncJobCap(teamId: string): void {
    let team = 0;
    let total = 0;
    for (const job of this.asyncJobs.values()) {
      if (job.status !== "pending") continue;
      total += 1;
      if (job.teamId === teamId) team += 1;
    }
    if (team >= config.asyncJobsMaxInflightPerTeam) {
      throw new AsyncJobCapError("team", config.asyncJobsMaxInflightPerTeam);
    }
    if (total >= config.asyncJobsMaxInflight) {
      throw new AsyncJobCapError("process", config.asyncJobsMaxInflight);
    }
  }

  private cleanupAsyncJobs(): void {
    const cutoff = Date.now() - ASYNC_TTL_MS;
    for (const [id, job] of this.asyncJobs.entries()) {
      if (job.createdAt < cutoff) {
        this.asyncJobs.delete(id);
      }
    }
  }

  private async loadFacetHints(query: LogQuery): Promise<FacetHints> {
    const facetQuery: LogFacetQuery = {
      teamId: query.teamId,
      sourceId: query.sourceId,
      startTime: query.startTime,
      endTime: query.endTime,
      queryType: "sql",
      filters: query.filters,
      fields: ["service", "host", "level"],
      limit: 100,
    };
    const facets = await this.logRepo.getFacets(facetQuery);
    const hints: FacetHints = {};
    for (const facet of facets.facets) {
      if (facet.field !== "service" && facet.field !== "host" && facet.field !== "level") continue;
      hints[facet.field] = new Set(
        facet.buckets.map((bucket) => bucket.value.trim().toLowerCase()).filter((value) => value.length > 0),
      );
    }
    return hints;
  }

  private facetHintsToArrays(hints: FacetHints): Partial<Record<"service" | "host" | "level", string[]>> {
    return {
      service: hints.service ? [...hints.service] : undefined,
      host: hints.host ? [...hints.host] : undefined,
      level: hints.level ? [...hints.level] : undefined,
    };
  }

  private validateGeneratedFilters(
    filters: LogFilter[],
    facetHints: FacetHints,
  ): { filters: LogFilter[]; pruned: PrunedFilter[] } {
    const kept: LogFilter[] = [];
    const pruned: PrunedFilter[] = [];

    for (const filter of filters) {
      if (typeof filter.value !== "string") {
        kept.push(filter);
        continue;
      }

      const originalValue = filter.value.trim();
      const value = filter.value.trim().toLowerCase();
      if (value.length === 0) {
        pruned.push({ field: filter.field, value: originalValue, reason: "empty" });
        continue;
      }

      if (filter.field === "service") {
        const knownServices = facetHints.service;
        if (!knownServices || knownServices.size === 0) {
          kept.push(filter);
          continue;
        }
        const operator = filter.operator === "eq" ? "contains" : filter.operator;
        if ([...knownServices].some((service) => service.includes(value))) {
          kept.push({ ...filter, operator });
        } else {
          pruned.push({ field: filter.field, value: originalValue, reason: "unknown_value" });
        }
        continue;
      }

      if (filter.field === "host") {
        const knownHosts = facetHints.host;
        if (!knownHosts || knownHosts.size === 0) {
          kept.push(filter);
          continue;
        }
        const isValid =
          filter.operator === "contains"
            ? [...knownHosts].some((host) => host.includes(value))
            : knownHosts.has(value);
        if (isValid) {
          kept.push(filter);
        } else {
          pruned.push({ field: filter.field, value: originalValue, reason: "unknown_value" });
        }
        continue;
      }

      if (filter.field === "level") {
        const knownLevels = facetHints.level;
        if (!knownLevels || knownLevels.size === 0 || knownLevels.has(value)) {
          kept.push(filter);
        } else {
          pruned.push({ field: filter.field, value: originalValue, reason: "unknown_value" });
        }
        continue;
      }

      // NLQ text intent should flow through textTerms search, not strict message filters.
      if (filter.field === "message") {
        pruned.push({ field: filter.field, value: originalValue, reason: "redundant" });
        continue;
      }
      kept.push(filter);
    }

    return { filters: kept, pruned };
  }
}
