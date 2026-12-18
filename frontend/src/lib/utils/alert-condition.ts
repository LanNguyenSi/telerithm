import type { AlertRule } from "@/types";

const KNOWN_VERBS: Record<string, string> = {
  GREATER_THAN: "more than",
  LESS_THAN: "less than",
  EQUALS: "exactly",
  CHANGES_BY: "changes by",
};

/**
 * Readable condition of a rule, e.g. "more than 50 in 5 min". ANOMALY_DETECTED
 * rules (older rows) have no threshold to show. A value this build does not
 * know is lowercased with its underscores turned into spaces, never dropped.
 */
export function formatAlertCondition(rule: Pick<AlertRule, "condition" | "threshold" | "windowMinutes">): string {
  const window = `in ${rule.windowMinutes} min`;
  if (rule.condition === "ANOMALY_DETECTED") return `anomaly detected ${window}`;
  const verb = KNOWN_VERBS[rule.condition] ?? String(rule.condition).toLowerCase().replace(/_/g, " ");
  return `${verb} ${rule.threshold} ${window}`;
}
