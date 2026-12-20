// Unit tests for backend/src/seed.ts: the SEED_DEMO_DATA gate, the stored key
// hash and hint, the masked API key line and the demo password rules. Prisma
// is mocked, bcrypt is real (so a stored hash and its cost can be checked)
// and node:crypto keeps everything but randomUUID, so no database or real uuid
// is touched. The module runs main() at import, so each
// case sets the env vars, resets the module registry and imports the module
// fresh; $disconnect (the finally() of main()) is the signal that the run is
// over. Precedence: SEED_DEMO_DATA === "true" alone decides, NODE_ENV never
// seeds and never overrides.
import { compareSync, hashSync } from "bcrypt";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, randomUUIDMock } = vi.hoisted(() => {
  const prismaMock = {
    user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    session: { deleteMany: vi.fn() },
    $transaction: vi.fn(),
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

vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  randomUUID: randomUUIDMock,
}));

// The uuid the seed masks: after the seed's own processing the generated key
// is FIXED_KEY, so a leaked key is detectable in the printed output.
const FIXED_UUID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
const FIXED_KEY = `lf_${FIXED_UUID.replace(/-/g, "").slice(0, 24)}`;
// The stored hint of the generated key (prefix, ****, last four characters)
// and the SHA-256 the seed stores for it.
const MASKED_KEY = "lf_****a5b4";
const KEY_HASH = createHash("sha256").update(FIXED_KEY).digest("hex");

// Prisma operations are lazy: they run when awaited on their own, or inside a
// $transaction. The two ops below record which of the two happened.
const writes = { standalone: [] as string[], inTransaction: [] as string[] };

function lazyOp(name: string, result: unknown) {
  return {
    op: name,
    then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
      writes.standalone.push(name);
      return Promise.resolve(result).then(resolve, reject);
    },
  };
}

interface SeedRun {
  logs: string[];
  errors: string[];
  exitCode: number | undefined;
}

async function runSeedFull(
  seedValue: string | undefined,
  nodeEnv: string | undefined,
  opts: { password?: string; existingHash?: string; failTeam?: boolean; role?: string; status?: string } = {},
): Promise<SeedRun> {
  vi.resetModules();
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockResolvedValue(
    opts.existingHash === undefined ? null : {
          id: "u0",
          email: "demo@telerithm.dev",
          passwordHash: opts.existingHash,
          role: opts.role ?? "ADMIN",
          status: opts.status ?? "ACTIVE",
        },
  );
  prismaMock.user.create.mockResolvedValue({ id: "u1", email: "demo@telerithm.dev" });
  writes.standalone = [];
  writes.inTransaction = [];
  prismaMock.user.update.mockImplementation(() => lazyOp("update", {}));
  prismaMock.session.deleteMany.mockImplementation(() => lazyOp("deleteMany", { count: 2 }));
  prismaMock.$transaction.mockImplementation(async (ops: { op: string }[]) => {
    writes.inTransaction.push(...ops.map((o) => o.op));
    return [];
  });
  if (opts.failTeam) prismaMock.team.create.mockRejectedValue(new Error("team step failed"));
  else prismaMock.team.create.mockResolvedValue({ id: "t1", slug: "demo-team" });
  prismaMock.logSource.create.mockResolvedValue({ id: "s1", name: "demo-api" });
  prismaMock.alertRule.create.mockResolvedValue({ id: "r1" });
  prismaMock.alertIncident.create.mockResolvedValue({ id: "i1" });
  randomUUIDMock.mockReturnValue(FIXED_UUID);
  if (seedValue === undefined) delete process.env.SEED_DEMO_DATA;
  else process.env.SEED_DEMO_DATA = seedValue;
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
  if (opts.password === undefined) delete process.env.SEED_DEMO_PASSWORD;
  else process.env.SEED_DEMO_PASSWORD = opts.password;
  const logs: string[] = [];
  const errors: string[] = [];
  let exitCode: number | undefined;
  const record = (sink: string[]) => (...args: unknown[]) => {
    sink.push(args.map(String).join(" "));
  };
  const logSpy = vi.spyOn(console, "log").mockImplementation(record(logs));
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(record(logs));
  const errorSpy = vi.spyOn(console, "error").mockImplementation(record(errors));
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCode = code;
  }) as never);
  try {
    await import("../../src/seed.js");
    await vi.waitFor(() => expect(prismaMock.$disconnect).toHaveBeenCalled());
  } finally {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { logs, errors, exitCode };
}

async function runSeed(seedValue: string | undefined, nodeEnv: string | undefined): Promise<string[]> {
  return (await runSeedFull(seedValue, nodeEnv)).logs;
}

function describeValue(value: string | undefined): string {
  return value === undefined ? "unset" : JSON.stringify(value);
}

describe("SEED_DEMO_DATA gate (precedence table)", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ["SEED_DEMO_DATA", "SEED_DEMO_PASSWORD", "NODE_ENV"]) saved[key] = process.env[key];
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
    for (const key of ["SEED_DEMO_DATA", "SEED_DEMO_PASSWORD", "NODE_ENV"]) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
  });

  it("prints the masked key and tells the reader to rotate it, never the generated key or its hash", async () => {
    const logs = await runSeed("true", "production");
    const all = logs.join("\n");
    expect(all).not.toContain(FIXED_KEY);
    expect(all).not.toContain(FIXED_UUID.replace(/-/g, ""));
    expect(all).not.toContain(KEY_HASH);
    const keyLine = logs.find((line) => line.includes("API Key:"));
    expect(keyLine).toBeDefined();
    expect(keyLine).toContain(MASKED_KEY);
    expect(keyLine).toContain("rotate the key in Settings");
  });

  it("stores the key's SHA-256 and its hint on the source and the clear key in no column", async () => {
    await runSeed("true", "production");
    const data = prismaMock.logSource.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ apiKeyHash: KEY_HASH, keyHint: MASKED_KEY });
    expect(JSON.stringify(data)).not.toContain(FIXED_KEY);
    expect("apiKey" in data).toBe(false);
  });
});

describe("demo user password", () => {
  const saved: Record<string, string | undefined> = {};
  const LEGACY_HASH = hashSync("demo123", 4);
  const OTHER_HASH = hashSync("chosen-by-the-operator", 4);
  const SECRET = "operator-chosen-secret";

  beforeEach(() => {
    for (const key of ["SEED_DEMO_DATA", "SEED_DEMO_PASSWORD", "NODE_ENV"]) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
  });

  const storedHash = () => prismaMock.user.create.mock.calls[0][0].data.passwordHash as string;
  const text = (run: SeedRun) => [...run.logs, ...run.errors].join("\n");

  it("uses SEED_DEMO_PASSWORD, names it as the source and never prints the value", async () => {
    const run = await runSeedFull("true", "production", { password: SECRET });
    expect(compareSync(SECRET, storedHash())).toBe(true);
    expect(text(run)).not.toContain(SECRET);
    expect(run.logs.join("\n")).toContain("SEED_DEMO_PASSWORD");
    expect(run.exitCode).toBeUndefined();
  });

  it.each([undefined, ""])("with SEED_DEMO_PASSWORD=%j generates a verifiable password of at least 128 bits and prints it in one line", async (value) => {
    const run = await runSeedFull("true", "production", { password: value });
    const lines = run.logs.filter((line) => line.includes("password (generated"));
    expect(lines).toHaveLength(1);
    const printed = lines[0].split(": ").pop() as string;
    // base64url: 6 bits per character
    expect(printed.length * 6).toBeGreaterThanOrEqual(128);
    expect(compareSync(printed, storedHash())).toBe(true);
    expect(run.logs.filter((line) => line.includes(printed))).toHaveLength(1);
  });

  it("generates a different password for each fresh installation", async () => {
    const first = (await runSeedFull("true", "production")).logs.join("\n");
    const second = (await runSeedFull("true", "production")).logs.join("\n");
    const pick = (out: string) => out.split("\n").find((l) => l.includes("password (generated")) as string;
    expect(pick(first)).not.toEqual(pick(second));
  });

  it("prints the generated password even when a later seed step fails", async () => {
    const run = await runSeedFull("true", "production", { failTeam: true });
    expect(run.exitCode).toBe(1);
    expect(run.logs.filter((line) => line.includes("password (generated"))).toHaveLength(1);
  });

  it.each([
    ["too short (5 characters)", "abcde"],
    ["longer than 72 bytes", "x".repeat(73)],
    ["the old public password", "demo123"],
    ["37 two-byte characters (74 bytes)", "\u00e9".repeat(37)],
  ])("refuses a value that is %s before writing anything, names the variable and exits non-zero", async (_name, value) => {
    const run = await runSeedFull("true", "production", { password: value });
    expect(run.exitCode).toBe(1);
    expect(text(run)).toContain("SEED_DEMO_PASSWORD");
    expect(text(run)).not.toContain(value);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
    expect(prismaMock.team.create).not.toHaveBeenCalled();
  });

  it.each([
    ["exactly 6 characters", "abcdef"],
    ["exactly 72 bytes", "x".repeat(72)],
  ])("accepts a value of %s and stores a hash of it", async (_name, value) => {
    const run = await runSeedFull("true", "production", { password: value });
    expect(run.exitCode).toBeUndefined();
    expect(compareSync(value, storedHash())).toBe(true);
  });

  it("stores the generated and the configured password at bcrypt cost 12", async () => {
    await runSeedFull("true", "production");
    expect(storedHash()).toMatch(/^\$2[aby]\$12\$/);
    await runSeedFull("true", "production", { password: SECRET });
    expect(storedHash()).toMatch(/^\$2[aby]\$12\$/);
  });

  it("a gate that is not exactly true ignores even an unusable SEED_DEMO_PASSWORD", async () => {
    const run = await runSeedFull(undefined, "production", { password: "abc" });
    expect(run.exitCode).toBeUndefined();
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
  });

  it("an existing demo user with a changed password creates nothing, prints no password and exits 0, even with an unusable variable", async () => {
    const run = await runSeedFull("true", "production", { existingHash: OTHER_HASH, password: "abc" });
    expect(run.exitCode).toBeUndefined();
    expect(run.logs.join("\n")).toContain("already exists");
    expect(text(run)).not.toContain("abc");
    for (const mock of [prismaMock.user.create, prismaMock.user.update, prismaMock.session.deleteMany, prismaMock.team.create]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("an existing demo user with the old password and no variable is left unchanged and the seed warns, naming the risk and the variable", async () => {
    const run = await runSeedFull("true", "production", { existingHash: LEGACY_HASH });
    expect(run.exitCode).toBeUndefined();
    const out = run.logs.join("\n");
    expect(out).toContain("WARNING");
    expect(out).toContain("SEED_DEMO_PASSWORD");
    expect(out).toContain("administrator");
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(prismaMock.session.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it("an existing demo user with the old password and the variable gets the new password and loses its sessions, without the value in the output", async () => {
    const run = await runSeedFull("true", "production", { existingHash: LEGACY_HASH, password: SECRET });
    expect(run.exitCode).toBeUndefined();
    const update = prismaMock.user.update.mock.calls[0][0];
    expect(update.where).toEqual({ id: "u0" });
    expect(compareSync(SECRET, update.data.passwordHash)).toBe(true);
    expect(update.data.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    // the password change and the session delete are one atomic write
    expect(writes.inTransaction.sort()).toEqual(["deleteMany", "update"]);
    expect(writes.standalone).toEqual([]);
    expect(prismaMock.session.deleteMany).toHaveBeenCalledWith({ where: { userId: "u0" } });
    expect(text(run)).not.toContain(SECRET);
    expect(run.logs.join("\n")).toContain("deleted its sessions");
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it("an existing demo user with the old password and an unusable variable fails without changing anything", async () => {
    const run = await runSeedFull("true", "production", { existingHash: LEGACY_HASH, password: "abc" });
    expect(run.exitCode).toBe(1);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(prismaMock.session.deleteMany).not.toHaveBeenCalled();
  });

  it("an existing demo user with the old password and the old password as the variable fails without changing anything", async () => {
    const run = await runSeedFull("true", "production", { existingHash: LEGACY_HASH, password: "demo123" });
    expect(run.exitCode).toBe(1);
    expect(text(run)).toContain("SEED_DEMO_PASSWORD");
    expect(text(run)).not.toContain("demo123");
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(prismaMock.session.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    ["ACTIVE", "ADMIN", "anyone can sign in as an administrator"],
    ["ACTIVE", "USER", "anyone can sign in as this user (role USER)"],
    ["DISABLED", "ADMIN", "the user is DISABLED and cannot sign in now"],
    ["PENDING", "USER", "the user is PENDING and cannot sign in now"],
  ])("the warning for a %s %s demo user with the old password says what is true", async (status, role, sentence) => {
    const run = await runSeedFull("true", "production", { existingHash: LEGACY_HASH, role, status });
    const warning = run.logs.find((line) => line.includes("WARNING")) as string;
    expect(warning).toContain(`role ${role}, status ${status}`);
    expect(warning).toContain(sentence);
    if (status !== "ACTIVE") expect(warning).not.toContain("anyone can sign in as");
    expect(warning).toContain("SEED_DEMO_DATA");
    expect(warning).toContain("disable the user");
    expect(warning).not.toContain("delete the user");
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it("an existing demo user with another password is never changed, whatever the variable says", async () => {
    await runSeedFull("true", "production", { existingHash: OTHER_HASH, password: SECRET });
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(prismaMock.session.deleteMany).not.toHaveBeenCalled();
  });
});
