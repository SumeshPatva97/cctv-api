import type { Logger } from '../common/logger';

/**
 * A timer-driven job that never overlaps itself: if a pass is still running when the next tick
 * fires, that tick is skipped. Failures are logged with their class only (job errors may wrap
 * gateway calls — never log the error object) and never stop the timer.
 */
export type IntervalJob = {
  start(): void;
  /** Stops the timer and resolves once a pass that is in flight has finished. */
  stop(): Promise<void>;
  /** Runs one pass now (unless one is already running). Resolves when it finished. */
  runNow(): Promise<void>;
};

export function createIntervalJob(options: {
  name: string;
  intervalMs: number;
  logger: Logger;
  /** Run the first pass right after `start()` instead of waiting one interval. */
  runOnStart?: boolean;
  run: () => Promise<unknown>;
}): IntervalJob {
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;

  const runNow = (): Promise<void> => {
    if (running) return running;
    const pass: Promise<void> = (async () => {
      try {
        const result = await options.run();
        options.logger.debug({ job: options.name, result }, 'job pass finished');
      } catch (error) {
        options.logger.error(
          { job: options.name, failure: error instanceof Error ? error.name : 'unknown' },
          'job pass failed',
        );
      }
    })();
    running = pass;
    void pass.finally(() => {
      if (running === pass) running = null;
    });
    return pass;
  };

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => void runNow(), options.intervalMs);
      timer.unref();
      if (options.runOnStart) void runNow();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (running) await running;
    },
    runNow,
  };
}
