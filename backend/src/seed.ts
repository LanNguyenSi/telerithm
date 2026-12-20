import { PrismaClient } from "@prisma/client";
import { compareSync } from "bcrypt";
import { randomBytes, randomUUID } from "node:crypto";
import { hashValue } from "./utils/id.js";
import { hashPasswordSync } from "./utils/password.js";
import { sourceKeyHint } from "./utils/source-key-hint.js";

const prisma = new PrismaClient();

const DEMO_EMAIL = "demo@telerithm.dev";
// The password every installation that seeded the demo user before the
// password became configurable carries; it is public in the repository.
const LEGACY_DEMO_PASSWORD = "demo123";
// Login and registration both require at least 6 characters; bcrypt reads
// only the first 72 bytes, so a longer value would silently be cut.
const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_BYTES = 72;

// Compose passes an unset ${VAR:-} as an empty string, so empty means unset.
function configuredPassword(): string | undefined {
  const value = process.env.SEED_DEMO_PASSWORD;
  return value === undefined || value === "" ? undefined : value;
}

// Throws a message that names the variable and never the value.
function assertUsablePassword(value: string): void {
  if (value.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `SEED_DEMO_PASSWORD is shorter than ${MIN_PASSWORD_LENGTH} characters, the minimum the login accepts. Nothing was written. Set a longer value or unset it to get a generated password.`,
    );
  }
  if (value === LEGACY_DEMO_PASSWORD) {
    throw new Error(
      "SEED_DEMO_PASSWORD is the old public demo password, which is published in the repository. Nothing was written. Set a different value or unset it to get a generated password.",
    );
  }
  if (Buffer.byteLength(value, "utf8") > MAX_PASSWORD_BYTES) {
    throw new Error(
      `SEED_DEMO_PASSWORD is longer than ${MAX_PASSWORD_BYTES} bytes, which bcrypt would silently cut. Nothing was written. Set a shorter value or unset it to get a generated password.`,
    );
  }
}

// What the old public password lets a stranger do, built from the stored row.
function legacyPasswordRisk(user: { role: string; status: string }): string {
  if (user.status !== "ACTIVE") {
    return `the user is ${user.status} and cannot sign in now, but anyone could sign in as soon as it is activated again`;
  }
  return user.role === "ADMIN"
    ? "anyone can sign in as an administrator"
    : `anyone can sign in as this user (role ${user.role})`;
}

async function main() {
  if (process.env.SEED_DEMO_DATA !== "true") {
    console.log(
      "Skipping demo seed: the demo data is created only when SEED_DEMO_DATA is exactly true, in every environment. Set SEED_DEMO_DATA=true to create it.",
    );
    return;
  }

  const existingUser = await prisma.user.findUnique({ where: { email: DEMO_EMAIL } });
  if (existingUser) {
    if (!compareSync(LEGACY_DEMO_PASSWORD, existingUser.passwordHash)) {
      console.log("Seed data already exists, skipping.");
      return;
    }
    const replacement = configuredPassword();
    if (replacement === undefined) {
      console.warn(
        `WARNING: the demo user ${DEMO_EMAIL} (role ${existingUser.role}, status ${existingUser.status}) still has the old public password that is published in the repository, so ${legacyPasswordRisk(existingUser)}. Set SEED_DEMO_PASSWORD (at least ${MIN_PASSWORD_LENGTH} characters) together with SEED_DEMO_DATA=true and restart the backend to replace it, or unset SEED_DEMO_DATA and have an administrator disable the user (PUT /api/v1/admin/users/:id with {"disabled": true}). Nothing was changed.`,
      );
      return;
    }
    assertUsablePassword(replacement);
    await prisma.$transaction([
      prisma.user.update({
        where: { id: existingUser.id },
        data: { passwordHash: hashPasswordSync(replacement) },
      }),
      prisma.session.deleteMany({ where: { userId: existingUser.id } }),
    ]);
    console.log(
      `Replaced the old public password of ${DEMO_EMAIL} with the value of SEED_DEMO_PASSWORD and deleted its sessions.`,
    );
    return;
  }

  const fromEnv = configuredPassword();
  if (fromEnv !== undefined) assertUsablePassword(fromEnv);
  const password = fromEnv ?? randomBytes(18).toString("base64url");

  const user = await prisma.user.create({
    data: {
      email: DEMO_EMAIL,
      passwordHash: hashPasswordSync(password),
      name: "Demo User",
      role: "ADMIN",
    },
  });
  // Printed as soon as the row exists: a later failing step must not leave an
  // account whose password nobody saw. A value from the environment is never printed.
  if (fromEnv === undefined) {
    console.log(
      `Demo user ${user.email} password (generated, shown only now, also in the container log): ${password}`,
    );
  } else {
    console.log(`Demo user ${user.email} password: taken from SEED_DEMO_PASSWORD`);
  }

  const team = await prisma.team.create({
    data: {
      name: "Demo Team",
      slug: "demo-team",
      members: {
        create: { userId: user.id, role: "OWNER" },
      },
    },
  });

  const apiKey = `lf_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const keyHint = sourceKeyHint(apiKey);
  const source = await prisma.logSource.create({
    data: {
      teamId: team.id,
      name: "demo-api",
      type: "HTTP",
      config: { endpoint: "/api/v1/ingest/:sourceId" },
      retentionDays: 7,
      apiKeyHash: hashValue(apiKey),
      keyHint,
    },
  });

  const rule = await prisma.alertRule.create({
    data: {
      teamId: team.id,
      name: "Spike in payment errors",
      description: "Triggers when payment errors exceed threshold",
      // A rule query is a case-insensitive substring of the log message, not SQL.
      // "Payment failed" is the message scripts/seed-demo-logs.ts writes.
      query: "Payment failed",
      queryType: "SQL",
      condition: "GREATER_THAN",
      threshold: 10,
      enabled: true,
    },
  });

  await prisma.alertIncident.create({
    data: {
      ruleId: rule.id,
      status: "OPEN",
      severity: "HIGH",
      message: "Payment error rate is elevated",
    },
  });

  console.log("Seed data created:");
  console.log(`  User: ${user.email}`);
  console.log(`  Team: ${team.slug}`);
  console.log(`  Source: ${source.name} (${source.id})`);
  console.log(`  API Key: ${keyHint} (rotate the key in Settings to get a usable one)`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
