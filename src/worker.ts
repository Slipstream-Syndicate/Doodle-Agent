import type { AppConfig } from "./config/loadConfig";
import { processDueIntake } from "./intake/worker";
import { processDueOutbox } from "./routing/outbox";

export interface BackgroundWorker {
  /** Run one pass now (also what the timer calls). Overlapping calls share one pass. */
  tick(): Promise<void>;
  /** Stop scheduling and wait for the pass in progress, bounded by `timeoutMs`. */
  stop(timeoutMs?: number): Promise<void>;
}

/**
 * The single background loop: retries queued async reviews and pending email/callback
 * deliveries whose backoff has elapsed. The first pass runs immediately, which is what
 * resumes work left over from a crash or deploy.
 */
export function startWorker(config: AppConfig): BackgroundWorker {
  let current: Promise<void> | null = null;
  let stopped = false;

  const tick = (): Promise<void> => {
    if (current) return current;
    current = (async () => {
      try {
        await processDueIntake(config);
        await processDueOutbox(config);
      } catch (error) {
        console.error("Background worker pass failed:", error);
      } finally {
        current = null;
      }
    })();
    return current;
  };

  const timer = setInterval(() => {
    if (!stopped) void tick();
  }, config.worker.pollIntervalMs);
  timer.unref();
  void tick();

  return {
    tick,
    async stop(timeoutMs = 10_000) {
      stopped = true;
      clearInterval(timer);
      if (current) {
        await Promise.race([current, new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())]);
      }
    },
  };
}
