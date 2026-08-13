import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Ambient per-request identity, carried on an AsyncLocalStorage.
 *
 * The alternative — threading a context object through every service and
 * repository signature down to the posting layer — would touch every method in
 * the codebase to serve logging and auditing, which are cross-cutting by
 * nature. The store is read-mostly and written exactly once per request, at the
 * middleware boundary.
 *
 * Note what is deliberately *not* here: nothing financial. Amounts, accounts and
 * balances are always explicit arguments. If losing the ambient context could
 * change how much money moves, this would be the wrong mechanism.
 */

export interface RequestContext {
  /** Correlates HTTP log lines, audit rows and ledger entry metadata. */
  requestId: string;
  ip?: string;
  userAgent?: string;
  /** Populated by the auth guard once the token is verified. */
  userId?: string;
  actorType?: 'USER' | 'ADMIN' | 'SYSTEM' | 'PROVIDER' | 'ANONYMOUS';
}

const storage = new AsyncLocalStorage<RequestContext>();

export const REQUEST_ID_HEADER = 'x-request-id';

export function runWithRequestContext<T>(
  context: RequestContext,
  fn: () => T,
): T {
  return storage.run(context, fn);
}

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

/** Mutates the active context. Used by the auth guard to attach the caller. */
export function setContextUser(
  userId: string,
  actorType: RequestContext['actorType'] = 'USER',
): void {
  const store = storage.getStore();
  if (store) {
    store.userId = userId;
    store.actorType = actorType;
  }
}

/**
 * Accepts a caller-supplied request id, but only when it looks like one.
 *
 * An id that ends up in log lines and audit rows is untrusted input like any
 * other: unbounded, newline-bearing values are how log-injection works.
 */
export function normaliseRequestId(value: unknown): string {
  if (typeof value === 'string' && /^[\w.:-]{8,128}$/.test(value)) {
    return value;
  }
  return randomUUID();
}
