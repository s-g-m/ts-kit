import { newError } from "../base/errs/errs.ts";
import { CodeLockUnavailable, type ExclusiveLock, type LockHandlers } from "./lock.ts";

function unavailable(message: string, cause: unknown) {
  const err = newError(CodeLockUnavailable, message).serviceUnavailable();
  err.wrap(cause);
  return err;
}

/**
 * ExclusiveLock across the tabs of one origin over the Web Locks API. The browser releases the lock
 * when its tab closes or crashes, so the next one in line takes over. Needs a secure context.
 */
export function createExclusiveLock(): ExclusiveLock {
  return {
    acquire(name: string, handlers: LockHandlers): () => void {
      const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
      let released = false;
      let free: (() => void) | undefined;
      const waiting = new AbortController();

      if (!locks) {
        queueMicrotask(() => {
          if (!released) {
            handlers.onError?.(unavailable("web locks are not available", null));
          }
        });
        return () => {
          released = true;
        };
      }

      // Resolves when the holder releases, which is what frees the lock.
      const hold = (): Promise<void> => {
        if (released) {
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          free = resolve;
          handlers.onAcquired();
        });
      };

      const request = async () => {
        // First try without waiting, only to learn whether somebody else holds it.
        const busy = await locks.request(name, { ifAvailable: true }, async (lock) => {
          if (!lock) {
            return true;
          }
          await hold();
          return false;
        });
        if (!busy || released) {
          return;
        }
        handlers.onBusy?.();
        await locks.request(name, { signal: waiting.signal }, hold);
      };

      request().catch((cause: unknown) => {
        if (!released) {
          handlers.onError?.(unavailable("failed to request the lock", cause));
        }
      });

      return () => {
        released = true;
        if (free) {
          free();
        } else {
          waiting.abort();
        }
      };
    },
  };
}
