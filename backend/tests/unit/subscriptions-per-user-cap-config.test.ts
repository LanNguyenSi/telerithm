import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM caps the alert subscriptions one user may
// own in one team (POST /subscriptions answers 409 at the cap). Default 20; an
// empty value, a value below 1 and a non-number fail startup, like the alert
// rule caps next to it. Each input is set on its own.

const REQUIRED_ENV = {
  DATABASE_URL: "postgresql://test:test@localhost:5432/test",
  CLICKHOUSE_URL: "http://localhost:8123",
};

async function loadConfigWith(value: string | undefined) {
  vi.resetModules();
  if (value === undefined) delete process.env.SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM;
  else process.env.SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM = value;
  return import("../../src/config/index.js");
}

describe("SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM config", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [
      "DATABASE_URL",
      "CLICKHOUSE_URL",
      "SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM",
      "ALERT_RULES_MAX_PER_TEAM",
      "ALERT_EVAL_MAX_RULES_PER_TICK",
    ]) {
      saved[key] = process.env[key];
    }
    Object.assign(process.env, REQUIRED_ENV);
    delete process.env.SUBSCRIPTIONS_MAX_PER_USER_PER_TEAM;
    delete process.env.ALERT_RULES_MAX_PER_TEAM;
    delete process.env.ALERT_EVAL_MAX_RULES_PER_TICK;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
  });

  it("defaults to 20 when unset", async () => {
    expect((await loadConfigWith(undefined)).config.subscriptionsMaxPerUserPerTeam).toBe(20);
  });

  it("takes the env value when set", async () => {
    expect((await loadConfigWith("1")).config.subscriptionsMaxPerUserPerTeam).toBe(1);
  });

  it("takes a large env value when set", async () => {
    expect((await loadConfigWith("500")).config.subscriptionsMaxPerUserPerTeam).toBe(500);
  });

  it("rejects an empty value at startup (an empty value is not the same as unset)", async () => {
    await expect(loadConfigWith("")).rejects.toThrow(/subscriptionsMaxPerUserPerTeam/);
  });

  it("rejects 0 at startup", async () => {
    await expect(loadConfigWith("0")).rejects.toThrow(/subscriptionsMaxPerUserPerTeam/);
  });

  it("rejects a negative value at startup", async () => {
    await expect(loadConfigWith("-1")).rejects.toThrow(/subscriptionsMaxPerUserPerTeam/);
  });

  it("rejects a non-numeric value at startup", async () => {
    await expect(loadConfigWith("abc")).rejects.toThrow(/subscriptionsMaxPerUserPerTeam/);
  });

  it("drives its own key alone: the alert caps do not change it, and it does not change them", async () => {
    const mod = await loadConfigWith("3");
    process.env.ALERT_RULES_MAX_PER_TEAM = "5";
    process.env.ALERT_EVAL_MAX_RULES_PER_TICK = "7";
    const withAlertCaps = await loadConfigWith(undefined);

    expect(mod.config.subscriptionsMaxPerUserPerTeam).toBe(3);
    expect(mod.config.alertRulesMaxPerTeam).toBe(100);
    expect(withAlertCaps.config.subscriptionsMaxPerUserPerTeam).toBe(20);
    expect(withAlertCaps.config.alertRulesMaxPerTeam).toBe(5);
    expect(withAlertCaps.config.alertEvalMaxRulesPerTick).toBe(7);
  });
});
