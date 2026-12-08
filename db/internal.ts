// Helpers shared by the CollectionDB implementations; not part of the public API.

import { newError } from "../base/errs/errs.ts";
import {
  CodeDBInvalidTransaction,
  CodeDBUnavailable,
  type DBTransaction,
  type ListOptions,
} from "./db.ts";

/** Storage failure of a platform database, keeping its cause. */
export function dbError(message: string, cause: unknown) {
  const err = newError(CodeDBUnavailable, message).serviceUnavailable();
  err.wrap(cause);
  return err;
}

export type SerialQueue = <T>(task: () => Promise<T>) => Promise<T>;

/** Runs tasks one at a time in call order; a failed task does not stop the queue. */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task);
    tail = result.catch(() => undefined);
    return result;
  };
}

export function normalizeLimit(limit: number | undefined): number | undefined {
  if (limit === undefined || !Number.isFinite(limit)) {
    return undefined;
  }
  return Math.max(0, Math.floor(limit));
}

/**
 * Runs a transaction callback with the same rules on every platform: only declared collections,
 * no use after it ends, and any failed operation fails the whole transaction.
 */
export async function scopeTransaction<T>(
  operations: DBTransaction,
  collections: string[],
  run: (tx: DBTransaction) => Promise<T>,
): Promise<T> {
  const pending: Promise<unknown>[] = [];
  let failure: { cause: unknown } | undefined;
  let finished = false;

  const guard = <R>(collection: string, operation: () => Promise<R>): Promise<R> => {
    if (finished || !collections.includes(collection)) {
      const reason = finished ? "transaction already finished" : "collection not in transaction";
      return Promise.reject(
        newError(CodeDBInvalidTransaction, `${reason}: ${collection}`).internal(),
      );
    }
    const result = operation();
    pending.push(
      result.catch((cause: unknown) => {
        failure ??= { cause };
      }),
    );
    return result;
  };

  const tx: DBTransaction = {
    get: <R>(collection: string, key: string) =>
      guard(collection, () => operations.get<R>(collection, key)),
    put: (collection, key, value) =>
      guard(collection, () => operations.put(collection, key, value)),
    delete: (collection, key) => guard(collection, () => operations.delete(collection, key)),
    list: <R>(collection: string, options?: ListOptions) =>
      guard(collection, () => operations.list<R>(collection, options)),
    count: (collection) => guard(collection, () => operations.count(collection)),
    clear: (collection) => guard(collection, () => operations.clear(collection)),
  };

  try {
    const result = await run(tx);
    await Promise.all(pending);
    if (failure) {
      throw failure.cause;
    }
    return result;
  } finally {
    finished = true;
    // Nothing may still be running when the caller commits or rolls back.
    await Promise.all(pending);
  }
}
