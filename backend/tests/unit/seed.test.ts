// Unit tests for backend/src/seed.ts: the SEED_DEMO_DATA gate and the masked
// API key line. Prisma, bcrypt and node:crypto are mocked, so no database,
// hash or real uuid is touched. The module runs main() at import, so each
// case sets the env vars, resets the module registry and imports the module
// fresh; $disconnect (the finally() of main()) is the signal that the run is
// over. Precedence: SEED_DEMO_DATA === "true" alone decides, NODE_ENV never
// seeds and never overrides.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, randomUUIDMock } = vi.hoisted(() => {
  const prismaMock = {
    user: { findUnique: vi.fn(), create: vi.fn() },
    team: { create: vi.fn() },
    logSource: { create: vi.fn() },
    alertRule: { create: vi.fn() },
    alertIncident: { create: vi.fn() },
    $disconnect: vi.fn(),
  };
  return { prismaMock, randomUUIDMock: vi.fn() };
});

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(function () {
    return prismaMock;
  }),
}));

vi.mock("bcrypt", () => ({ hashSync: vi.fn(() => "hash") }));

vi.mock("node:crypto", () => ({ randomUUID: randomUUIDMock }));

// The uuid the seed masks: after the seed's own processing the generated key
// is FIXED_KEY, so a leaked key is detectable in the printed output.
const FIXED_UUID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const FIXED_KEY = `lf_${FIXED_UUID.replace(/-/g, "").slice(0, 24)}`;
// seed.ts masks with apiKey.slice(0, 7): the "lf_" prefix plus the first 4
// characters, then "...".
const MASKED_KEY = "lf_0f1e...";

async function runSeed(seedValue: string | undefined, nodeEnv: string | undefined): Promise<string[]> {
  vi.resetModules();
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockResolvedValue(null);
  prismaMock.user.create.mockResolvedValue({ id: "u1", email: "demo@telerithm.dev" });
  prismaMock.team.create.mockResolvedValue({ id: "t1", slug: "demo-team" });
  prismaMock.logSource.create.mockResolvedValue({ id: "s1", name: "demo-api" });
  prismaMock.alertRule.create.mockResolvedValue({ id: "r1" });
  prismaMock.alertIncident.create.mockResolvedValue({ id: "i1" });
  randomUUIDMock.mockReturnValue(FIXED_UUID);
  if (seedValue === undefined) delete process.env.SEED_DEMO_DATA;
  else process.env.SEED_DEMO_DATA = seedValue;
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
  const logs: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  try {
    await import("../../src/seed.js");
    await vi.waitFor(() => expect(prismaMock.$disconnect).toHaveBeenCalled());
  } finally {
    logSpy.mockRestore();
  }
  return logs;
}

function describeValue(value: string | undefined): string {
  return value === undefined ? "unset" : JSON.stringify(value);
}

describe("SEED_DEMO_DATA gate (precedence table)", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ["SEED_DEMO_DATA", "NODE_ENV"]) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
  });

  const seedCases: [string | undefined, boolean][] = [
    [undefined, false],
    ["true", true],
    ["TRUE", false],
    ["1", false],
    ["yes", false],
    ["", false],
  ];
  const nodeEnvs: (string | undefined)[] = [undefined, "production", "development"];

  const cases = seedCases.flatMap(([seed, seeds]) =>
    nodeEnvs.map((nodeEnv) => ({
      name: `SEED_DEMO_DATA=${describeValue(seed)} with NODE_ENV=${describeValue(nodeEnv)}: ${seeds ? "seeds" : "skips"}`,
      seed,
      nodeEnv,
      seeds,
    })),
  );

  it.each(cases)("$name", async ({ seed, nodeEnv, seeds }) => {
    const logs = await runSeed(seed, nodeEnv);
    if (seeds) {
      expect(prismaMock.user.findUnique).toHaveBeenCalled();
      expect(logs.join("\n")).not.toContain("Skipping demo seed");
    } else {
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
      const skip = logs.find((line) => line.includes("Skipping demo seed"));
      expect(skip).toBeDefined();
      expect(skip).toContain("SEED_DEMO_DATA");
      expect(skip).toContain("SEED_DEMO_DATA=true");
    }
  });

  it("with SEED_DEMO_DATA=true, creates the demo user, team, source, rule and incident", async () => {
    await runSeed("true", "development");
    expect(prismaMock.user.create).toHaveBeenCalled();
    expect(prismaMock.team.create).toHaveBeenCalled();
    expect(prismaMock.logSource.create).toHaveBeenCalled();
    expect(prismaMock.alertRule.create).toHaveBeenCalled();
    expect(prismaMock.alertIncident.create).toHaveBeenCalled();
  });
});

describe("seed API key output", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ["SEED_DEMO_DATA", "NODE_ENV"]) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
  });

  it("prints the masked key and where to read the full one, never the generated key itself", async () => {
    const logs = await runSeed("true", "production");
    const all = logs.join("\n");
    expect(all).not.toContain(FIXED_KEY);
    expect(all).not.toContain(FIXED_UUID.replace(/-/g, ""));
    const keyLine = logs.find((line) => line.includes("API Key:"));
    expect(keyLine).toBeDefined();
    expect(keyLine).toContain(MASKED_KEY);
    expect(keyLine).toContain("(full key: the source's page in the UI or the API)");
  });
});
