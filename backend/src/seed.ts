import { PrismaClient } from "@prisma/client";
import { hashSync } from "bcrypt";
import { randomUUID } from "node:crypto";
import { hashValue } from "./utils/id.js";

const prisma = new PrismaClient();

async function main() {
  if (process.env.SEED_DEMO_DATA !== "true") {
    console.log(
      "Skipping demo seed: the demo data is created only when SEED_DEMO_DATA is exactly true, in every environment. Set SEED_DEMO_DATA=true to create it.",
    );
    return;
  }

  const existingUser = await prisma.user.findUnique({ where: { email: "demo@telerithm.dev" } });
  if (existingUser) {
    console.log("Seed data already exists, skipping.");
    return;
  }

  const user = await prisma.user.create({
    data: {
      email: "demo@telerithm.dev",
      passwordHash: hashSync("demo123", 12),
      name: "Demo User",
      role: "ADMIN",
    },
  });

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
  // The masked form the Settings list shows (`lf_****a7c1`, what sourceKeyHint
  // returns for a key of this shape). Not imported from the team service so the
  // seed does not load the server configuration.
  const keyHint = `lf_****${apiKey.slice(-4)}`;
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
