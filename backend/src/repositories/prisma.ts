import { PrismaClient } from "@prisma/client";
import { config } from "../config/index.js";
import { createChildLogger } from "../logger.js";
import { describeUnhandledError } from "../utils/error-log.js";

const log = createChildLogger("prisma");

export const prisma = new PrismaClient({
  datasourceUrl: config.databaseUrl,
  log:
    config.nodeEnv === "development"
      ? [
          { emit: "event", level: "query" },
          { emit: "event", level: "error" },
        ]
      : [{ emit: "event", level: "error" }],
});

// The Prisma client's error event is a plain object (message, target, timestamp,
// attributes), not an Error, so the logger's error reducer does not recognise it.
// Reduce it here with the same helper, so the line keeps only the named fields
// and its message ends at its first `://`.
prisma.$on("error" as never, (e: unknown) => {
  log.error(describeUnhandledError(e), "Prisma error");
});

export async function connectDatabase(): Promise<void> {
  await prisma.$connect();
  log.info("PostgreSQL connected");
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
  log.info("PostgreSQL disconnected");
}
