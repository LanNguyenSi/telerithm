import type { AlertSubscription } from "@/types";

// A legacy subscription whose rule belongs to another team comes back with
// `rule: null` but a non-null `ruleId`; it never fires, so it must not be
// labelled team-wide. Only `ruleId: null` means "all rules in team".
export function subscriptionRuleLabel(sub: Pick<AlertSubscription, "rule" | "ruleId">): string {
  if (sub.rule) return `Rule: ${sub.rule.name}`;
  if (sub.ruleId !== null) return "Rule unavailable";
  return "All rules in team";
}

/**
 * True for a subscription whose rule id is set but no rule came back: the API
 * returns rule null for a rule of another team (a deleted rule cascade-deletes
 * its subscriptions). Such a subscription never fires.
 */
export function subscriptionRuleGone(sub: Pick<AlertSubscription, "rule" | "ruleId">): boolean {
  return !sub.rule && sub.ruleId !== null;
}

export const RULE_GONE_NOTE = "This rule is not available to this team, so this subscription never fires.";
