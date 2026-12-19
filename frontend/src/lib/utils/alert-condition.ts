import type { AlertRule, EditableAlertCondition } from "@/types";

// Typed over every editable condition, so a new one cannot compile without a verb.
const KNOWN_VERBS: Record<EditableAlertCondition, string> = {
  GREATER_THAN: "more than",
  LESS_THAN: "less than",
  EQUALS: "exactly",
  CHANGES_BY: "changes by at least",
};

/**
 * Words for a stored condition that the edit form no longer offers, so its
 * notice never prints the raw enum value. A value this build does not know is
 * lowercased, with spaces for underscores.
 */
export function formatLegacyConditionLabel(condition: string): string {
  if (condition === "ANOMALY_DETECTED") return "anomaly detection";
  return condition.toLowerCase().replace(/_/g, " ");
}

/**
 * Readable condition of a rule, e.g. "more than 50 in 5 min". ANOMALY_DETECTED
 * rules (older rows) have no threshold to show. A value this build does not
 * know is lowercased with its underscores turned into spaces, never dropped.
 */
export function formatAlertCondition(rule: Pick<AlertRule, "condition" | "threshold" | "windowMinutes">): string {
  const window = `in ${rule.windowMinutes} min`;
  if (rule.condition === "ANOMALY_DETECTED") return `anomaly detected ${window}`;
  const verb = (KNOWN_VERBS as Record<string, string | undefined>)[rule.condition] ?? String(rule.condition).toLowerCase().replace(/_/g, " ");
  return `${verb} ${rule.threshold} ${window}`;
}
