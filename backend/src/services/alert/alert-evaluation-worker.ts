import { Prisma } from "@prisma/client";
import { prisma } from "../../repositories/prisma.js";
import { clickhouse } from "../../repositories/clickhouse.js";
import { createChildLogger } from "../../logger.js";
import { config } from "../../config/index.js";
import {
  alertEvaluationsTotal,
  alertIncidentsCreatedTotal,
  alertEvalPassTicks,
} from "../../metrics/index.js";
import { NotificationDispatcher } from "../notification/notification-dispatcher.js";

const log = createChildLogger("alert-eval");

// ClickHouse parses a DateTime64 query parameter strictly: the trailing "Z" of
// Date.toISOString() makes it reject the value. Send "YYYY-MM-DD HH:MM:SS.mmm"
// in UTC; the "T" is replaced too, to match the format LogRepository uses.
function toClickHouseTimestamp(date: Date): string {
  return date.toISOString().replace("T", " ").replace("Z", "");
}

// Enabled rules are loaded in constant-size pages (keyset on id, ascending)
// instead of one findMany, so one tick cannot pull an unbounded rule list into
// memory. A page evaluates at most what the tick budget
// (ALERT_EVAL_MAX_RULES_PER_TICK) still allows but fetches one extra row as
// the sign of whether the rule list continues, so a tick never evaluates more
// than the budget and a page cut exactly by the budget ends the walk in the
// same tick. Every enabled rule gets evaluated exactly once per pass of
// ceil(rules / budget) ticks; see evaluate().
export const ALERT_RULE_EVAL_BATCH_SIZE = 500;

export class AlertEvaluationWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly dispatcher = new NotificationDispatcher();
  // Rules already reported as unsupported, so the warning is logged once per
  // process instead of on every evaluation loop.
  private readonly warnedUnsupported = new Set<string>();
  // Keyset cursor of the rotation: the id of the last rule evaluated, kept
  // across ticks, null after a page ended the rule list (so the next tick
  // starts from the beginning again). Keyset on id, not an offset: a rule
  // inserted or deleted between ticks cannot shift the cursor past or over a
  // rule that still exists.
  private cursorAfterId: string | null = null;
  // Progress of the current pass, for the multi-tick warn and the gauge: the
  // rules evaluated and the ticks used since the last pass ended.
  private passRulesEvaluated = 0;
  private passTicks = 0;

  constructor(private readonly intervalMs = 60_000) {}

  start(): void {
    if (this.timer) return;
    log.info({ intervalMs: this.intervalMs }, "Alert evaluation worker started");
    this.timer = setInterval(() => this.evaluate(), this.intervalMs);
    // Run first evaluation immediately
    this.evaluate();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      log.info("Alert evaluation worker stopped");
    }
  }

  // Evaluates at most config.alertEvalMaxRulesPerTick rules, resuming from the
  // cursor of the previous tick and wrapping to the start after the list ends:
  // one pass covers every enabled rule exactly once in ceil(rules / budget)
  // ticks, so no rule or team starves. A pass that needs several ticks is
  // reported once, when it ends, by the warn below and the gauge.
  private async evaluate(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const budget = config.alertEvalMaxRulesPerTick;
      let evaluated = 0;
      let afterId = this.cursorAfterId;
      let reachedListEnd = false;
      this.passTicks += 1;

      for (;;) {
        const remaining = budget - evaluated;
        // The budget cannot go below zero (a page evaluates at most what is
        // left), so this is the tick's stop condition, not a rule-list end.
        if (remaining <= 0) break;
        // Keyset paging over id, ascending: a page evaluates at most the batch
        // size and never more than the remaining budget, and fetches exactly
        // one row more than it may evaluate. That extra row is the only
        // reliable sign of whether the rule list continues: a page cut exactly
        // by the budget or the batch size ends the pass in this tick instead
        // of costing an empty probe tick on the next. The where clause is
        // annotated: built as a bare ternary its inference runs through this
        // loop's cursor assignment below and TS refuses to resolve the cycle.
        const take = Math.min(ALERT_RULE_EVAL_BATCH_SIZE, remaining);
        const where: Prisma.AlertRuleWhereInput = { enabled: true };
        if (afterId !== null) where.id = { gt: afterId };
        const fetched = await prisma.alertRule.findMany({
          where,
          orderBy: { id: "asc" },
          take: take + 1,
        });
        // A page that did not return the extra row reached the end of the rule
        // list; the extra row itself is never evaluated here, it is the first
        // row of the next page.
        const listContinues = fetched.length > take;
        const rules = listContinues ? fetched.slice(0, take) : fetched;

        for (const rule of rules) {
          try {
            await this.evaluateRule(rule);
            alertEvaluationsTotal.inc({ status: "ok" });
          } catch (err) {
            alertEvaluationsTotal.inc({ status: "error" });
            log.error({ err, ruleId: rule.id }, "Failed to evaluate rule");
          }
        }

        evaluated += rules.length;
        this.passRulesEvaluated += rules.length;
        if (!listContinues) {
          // The fetch came back short of the extra row, so the rule list
          // ended inside this tick; the next tick wraps to the start.
          reachedListEnd = true;
          break;
        }
        // Keyset cursor: the next page starts after the last evaluated id,
        // never after the extra row, whose evaluation is still ahead of it.
        afterId = rules[rules.length - 1].id;
        this.cursorAfterId = afterId;
      }

      if (reachedListEnd) {
        this.cursorAfterId = null;
        alertEvalPassTicks.set(this.passTicks);
        if (this.passTicks > 1) {
          log.warn(
            {
              passTicks: this.passTicks,
              rules: this.passRulesEvaluated,
              maxRulesPerTick: budget,
            },
            "Alert rule pass spans several ticks: the last rule waits that many ticks between evaluations",
          );
        }
        this.passRulesEvaluated = 0;
        this.passTicks = 0;
      }
      log.debug({ evaluated, maxRulesPerTick: budget }, "Evaluating alert rules");
    } catch (err) {
      log.error({ err }, "Failed to load alert rules");
    } finally {
      this.running = false;
    }
  }

  private async evaluateRule(rule: {
    id: string;
    teamId: string;
    query: string;
    condition: string;
    threshold: number;
    windowMinutes: number;
    muteUntil: Date | null;
  }): Promise<void> {
    // ANOMALY_DETECTED is a reserved AlertCondition value: no detector exists,
    // so the rule could never trigger. Skip it before any lookup and say so,
    // rather than letting it look like a rule whose threshold is never reached.
    if (rule.condition === "ANOMALY_DETECTED") {
      if (!this.warnedUnsupported.has(rule.id)) {
        this.warnedUnsupported.add(rule.id);
        log.warn(
          { ruleId: rule.id, condition: rule.condition },
          "Alert condition ANOMALY_DETECTED is not supported, rule is skipped",
        );
      }
      return;
    }

    // Skip muted rules
    if (rule.muteUntil && rule.muteUntil > new Date()) {
      log.debug({ ruleId: rule.id, muteUntil: rule.muteUntil }, "Rule is muted, skipping");
      return;
    }

    // Skip if team is in a maintenance window
    const activeWindow = await prisma.maintenanceWindow.findFirst({
      where: {
        teamId: rule.teamId,
        startsAt: { lte: new Date() },
        endsAt: { gte: new Date() },
      },
    });
    if (activeWindow) {
      log.debug({ ruleId: rule.id, windowId: activeWindow.id }, "Team in maintenance window, skipping");
      return;
    }

    // Check for existing open incident (deduplication)
    const openIncident = await prisma.alertIncident.findFirst({
      where: { ruleId: rule.id, status: "OPEN" },
    });
    if (openIncident) return;

    const now = new Date();
    const windowStart = new Date(now.getTime() - rule.windowMinutes * 60_000);

    const currentCount = await this.queryLogCount(rule.teamId, rule.query, windowStart, now);

    let triggered = false;

    switch (rule.condition) {
      case "GREATER_THAN":
        triggered = currentCount > rule.threshold;
        break;
      case "LESS_THAN":
        triggered = currentCount < rule.threshold;
        break;
      case "EQUALS":
        triggered = currentCount === rule.threshold;
        break;
      case "CHANGES_BY": {
        const prevStart = new Date(windowStart.getTime() - rule.windowMinutes * 60_000);
        const prevCount = await this.queryLogCount(rule.teamId, rule.query, prevStart, windowStart);
        const delta = Math.abs(currentCount - prevCount);
        triggered = delta >= rule.threshold;
        break;
      }
      default:
        break;
    }

    if (triggered) {
      const incident = await prisma.alertIncident.create({
        data: {
          ruleId: rule.id,
          status: "OPEN",
          severity: "MEDIUM",
          message: `Alert "${rule.query}" triggered: count=${currentCount}, threshold=${rule.threshold}, condition=${rule.condition}`,
        },
      });
      alertIncidentsCreatedTotal.inc();
      log.warn({ ruleId: rule.id, currentCount, threshold: rule.threshold }, "Alert incident created");

      // Fire-and-forget: notify subscribers
      this.dispatcher
        .dispatch({
          id: incident.id,
          ruleId: rule.id,
          teamId: rule.teamId,
          severity: incident.severity,
          status: incident.status,
          message: incident.message,
          createdAt: incident.createdAt.toISOString(),
        })
        .catch((err) => log.error({ err, incidentId: incident.id }, "Notification dispatch failed"));
    }
  }

  private async queryLogCount(teamId: string, query: string, from: Date, to: Date): Promise<number> {
    // The rule.query is a plain substring: it is bound as the ILIKE pattern
    // `%<query>%` and matched case-insensitively against the log message. It is
    // not SQL and not a WHERE fragment, and `%` and `_` inside it act as ILIKE
    // wildcards.
    const result = await clickhouse.query({
      query: `SELECT count() as cnt FROM logs WHERE team_id = {teamId:String} AND timestamp >= {from:DateTime64(3)} AND timestamp <= {to:DateTime64(3)} AND message ILIKE {pattern:String}`,
      query_params: {
        teamId,
        from: toClickHouseTimestamp(from),
        to: toClickHouseTimestamp(to),
        pattern: `%${query}%`,
      },
      format: "JSONEachRow",
    });

    const rows = (await result.json()) as Array<{ cnt: string }>;
    return rows.length > 0 ? Number(rows[0].cnt) : 0;
  }
}
