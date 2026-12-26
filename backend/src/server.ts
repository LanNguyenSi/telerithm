import { createApp } from "./app.js";
import { config, configWarnings } from "./config/index.js";
import { logger } from "./logger.js";
import { connectDatabase, disconnectDatabase } from "./repositories/prisma.js";
import { connectClickHouse, disconnectClickHouse } from "./repositories/clickhouse.js";
import { connectRedis, disconnectRedis } from "./repositories/redis.js";
import { AlertEvaluationWorker } from "./services/alert/alert-evaluation-worker.js";
import { IssueService } from "./services/issue/issue-service.js";

// Issue expiry (IssueService.deleteStale): issues nobody has seen for 30
// days are deleted once shortly after the start and then on the hourly
// timer; assigned issues and issues set to IGNORED are kept by the delete
// itself. The method logs its count and never rejects, so a failing run
// costs only that run.
const ISSUE_EXPIRY_FIRST_RUN_MS = 60_000;
const ISSUE_EXPIRY_INTERVAL_MS = 60 * 60_000;

async function connectWithRetry(
  name: string,
  connectFn: () => Promise<void>,
  maxRetries = 10,
  delayMs = 3000,
): Promise<void> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await connectFn();
      return;
    } catch (err) {
      if (attempt === maxRetries) throw err;
      logger.warn({ attempt, maxRetries, service: name }, `${name} not ready, retrying...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function main() {
  for (const warning of configWarnings) logger.warn(warning);

  await Promise.all([
    connectWithRetry("PostgreSQL", connectDatabase),
    connectWithRetry("ClickHouse", connectClickHouse),
    connectWithRetry("Redis", connectRedis),
  ]);

  const app = createApp();
  const alertWorker = new AlertEvaluationWorker();

  const server = app.listen(config.port, config.host, () => {
    logger.info({ port: config.port, host: config.host, env: config.nodeEnv }, "Server started");
    alertWorker.start();
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  async function shutdown(signal: string) {
    logger.info({ signal }, "Shutting down gracefully");
    alertWorker.stop();
    server.close(async () => {
      await Promise.all([disconnectDatabase(), disconnectClickHouse(), disconnectRedis()]);
      logger.info("Shutdown complete");
      process.exit(0);
    });

    setTimeout(() => {
      logger.error("Forced shutdown after timeout");
      process.exit(1);
    }, 10_000);
  }

  const selfMonitor = setInterval(() => {
    const mem = process.memoryUsage();
    logger.info(
      {
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
        rssMb: Math.round(mem.rss / 1024 / 1024),
        uptimeS: Math.round(process.uptime()),
      },
      "Process health",
    );
  }, 60_000);

  const issueService = new IssueService();
  const issueExpiryFirstRun = setTimeout(() => {
    void issueService.deleteStale();
  }, ISSUE_EXPIRY_FIRST_RUN_MS);
  const issueExpiryInterval = setInterval(() => {
    void issueService.deleteStale();
  }, ISSUE_EXPIRY_INTERVAL_MS);

  const stopTimers = () => {
    clearInterval(selfMonitor);
    clearTimeout(issueExpiryFirstRun);
    clearInterval(issueExpiryInterval);
  };

  process.on("SIGTERM", () => {
    stopTimers();
    shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    stopTimers();
    shutdown("SIGINT");
  });
}

main().catch((err) => {
  logger.fatal(err, "Failed to start server");
  process.exit(1);
});
