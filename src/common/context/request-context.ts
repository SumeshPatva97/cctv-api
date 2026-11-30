import { AsyncLocalStorage } from 'node:async_hooks';
import type { Principal } from '../auth/principal';

/**
 * Per-request ambient context (AsyncLocalStorage). Lets deep layers — notably `audit.record`
 * — know who is acting and for which request without threading `req` everywhere.
 */
export type RequestContext = {
  requestId: string;
  ipAddress: string | null;
  userAgent: string | null;
  /** Set by `requireAuth` once the caller is authenticated. */
  principal: Principal | null;
};

const storage = new AsyncLocalStorage<RequestContext>();

export const requestContext = {
  run<T>(context: RequestContext, fn: () => T): T {
    return storage.run(context, fn);
  },
  get(): RequestContext | undefined {
    return storage.getStore();
  },
  setPrincipal(principal: Principal | null): void {
    const store = storage.getStore();
    if (store) store.principal = principal;
  },
};
