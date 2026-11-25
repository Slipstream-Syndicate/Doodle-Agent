import { loadConfig } from "./config/loadConfig";
import { closeDb, getDb } from "./db";
import { createServer } from "./server";
import { startWorker } from "./worker";

/** Load .env if present (Node's built-in loader; real environment variables win). */
function loadEnvFile(): void {
  try {
    process.loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function main(): void {
  loadEnvFile();

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    // Configuration problems are the most common self-hosting failure. Print the reason
    // plainly and exit rather than dumping a stack trace at an operator.
    console.error(`\nConfiguration error:\n${(error as Error).message}\n`);
    process.exit(1);
  }

  getDb();

  if (!config.smtp.host) {
    console.warn("SMTP_HOST is not set: feedback emails will be written to the log, not sent.");
  }
  if (config.trustProxyHops === 0 && process.env.NODE_ENV === "production") {
    console.warn(
      "TRUST_PROXY_HOPS is 0: client IPs are taken from the socket. If this runs behind a reverse proxy, " +
        "set TRUST_PROXY_HOPS to the number of proxies or every client will share one rate-limit bucket."
    );
  }

  // Resumes anything left in the queue/outbox from a crash or deploy, then keeps retrying.
  const worker = startWorker(config);

  const app = createServer(config);
  const server = app.listen(config.port, () => {
    console.log(
      `AI review response agent listening on port ${config.port}\n` +
        `  client:   ${config.client.productName}\n` +
        `  provider: ${config.client.llm.provider} (${config.client.llm.model})\n` +
        `  intake:   ${config.intakeApiKeys.length} API key(s)` +
        `${config.client.intake.allowPublicSubmissions ? ", public review form enabled" : ""}\n` +
        `  admin:    http://localhost:${config.port}/admin`
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down.`);
    // Don't hang forever on a stuck keep-alive connection.
    setTimeout(() => process.exit(1), 15_000).unref();

    server.close(() => {
      // In-flight work that does not finish is safe: it is still queued and resumes on boot.
      void worker.stop(10_000).finally(() => {
        closeDb();
        process.exit(0);
      });
    });
    server.closeIdleConnections();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main();
