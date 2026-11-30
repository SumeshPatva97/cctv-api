import { logger } from '../../common/logger';
import { isGatewayError } from './errors';

/**
 * Work that must not delay (or fail) the HTTP request that triggered it: provisioning a gateway
 * path after a camera change, kicking viewers after a revocation. Tasks are tracked so that
 * shutdown and tests can wait for them (`settleBackground`).
 */

const pending = new Set<Promise<void>>();

/** Log-safe description of a failure: gateway errors carry fixed messages, others only their name. */
export function describeFailure(error: unknown): { kind: string; operation?: string } {
  if (isGatewayError(error)) return { kind: `gateway_${error.kind}`, operation: error.operation };
  return { kind: error instanceof Error ? error.name : 'unknown' };
}

export function runInBackground(task: string, work: () => Promise<unknown>): void {
  const promise: Promise<void> = (async () => {
    try {
      await work();
    } catch (error) {
      // Never log the error object itself: it could carry request data of a failed call.
      logger.warn({ task, failure: describeFailure(error) }, 'background task failed');
    }
  })();
  pending.add(promise);
  void promise.finally(() => pending.delete(promise));
}

/** Resolves when every background task started so far (and any they started) has finished. */
export async function settleBackground(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}

/** Runs `worker` over `items` with at most `limit` in flight. Rejections are the worker's business. */
export async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (item !== undefined) await worker(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
}
