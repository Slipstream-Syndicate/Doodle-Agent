import dotenv from "dotenv";
dotenv.config();

import { loadConfig } from "./config/loadConfig";
import { getDb } from "./db";
import { resumePendingIntake } from "./intake/worker";
import { createServer } from "./server";

function main(): void {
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

  // Anything still queued was accepted but never answered -- finish it before serving.
  void resumePendingIntake(config).catch((error) => {
    console.error("Failed to resume the intake queue:", error);
  });

  const app = createServer(config);
  const server = app.listen(config.port, () => {
    console.log(
      `AI review response agent listening on port ${config.port}\n` +
        `  client:   ${config.client.productName}\n` +
        `  provider: ${config.client.llm.provider} (${config.client.llm.model})\n` +
        `  admin:    http://localhost:${config.port}/admin`
    );
  });

  const shutdown = (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down.`);
    server.close(() => process.exit(0));
    // Don't hang forever on a stuck keep-alive connection.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main();
