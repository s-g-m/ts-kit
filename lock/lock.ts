// Package lock provides a named exclusive lock, used to let a single context own a shared resource.

import type { AppError } from "../base/errs/errs.ts";

export const CodeLockUnavailable = "LOCK_UNAVAILABLE";

export interface LockHandlers {
  /** The lock is held by this request until it is released. */
  onAcquired(): void;
  /** Someone else holds the lock; this request waits in line and takes over when it is free. */
  onBusy?(): void;
  /** Exclusivity cannot be guaranteed; the lock is not granted. */
  onError?(error: AppError): void;
}

export interface ExclusiveLock {
  /** Requests the named lock; the returned function releases it or leaves the line. */
  acquire(name: string, handlers: LockHandlers): () => void;
}

interface Request {
  handlers: LockHandlers;
}

/** In-process ExclusiveLock for tests; instances shared by several consumers compete as tabs do. */
export class MemoryExclusiveLock implements ExclusiveLock {
  private readonly lines = new Map<string, Request[]>();

  public acquire(name: string, handlers: LockHandlers): () => void {
    const line = this.lines.get(name) ?? [];
    this.lines.set(name, line);
    const request: Request = { handlers };
    line.push(request);
    const isHolder = () => line[0] === request;
    queueMicrotask(() => {
      if (isHolder()) {
        handlers.onAcquired();
      } else if (line.includes(request)) {
        handlers.onBusy?.();
      }
    });

    return () => {
      const index = line.indexOf(request);
      if (index === -1) {
        return;
      }
      line.splice(index, 1);
      const next = line[0];
      if (index === 0 && next) {
        queueMicrotask(() => {
          if (line[0] === next) {
            next.handlers.onAcquired();
          }
        });
      }
    };
  }
}

interface Holding {
  handlers?: LockHandlers;
  /** Last outcome reported by the underlying lock, replayed to whoever inherits the request. */
  outcome?: (handlers: LockHandlers) => void;
  failed?: boolean;
  release: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Wraps a lock so that releasing and requesting the same name again in the same task keeps it, as
 * when one screen replaces another: waiting contexts do not take over in between.
 */
export function createHandoffLock(lock: ExclusiveLock): ExclusiveLock {
  const released = new Map<string, Holding>();

  const request = (name: string, handlers: LockHandlers): Holding => {
    const holding: Holding = { handlers, release: () => undefined };
    const report = (outcome: (target: LockHandlers) => void, failed = false) => {
      holding.outcome = outcome;
      holding.failed = failed;
      if (holding.handlers) {
        outcome(holding.handlers);
      }
    };
    holding.release = lock.acquire(name, {
      onAcquired: () => report((target) => target.onAcquired()),
      onBusy: () => report((target) => target.onBusy?.()),
      onError: (error) => report((target) => target.onError?.(error), true),
    });
    return holding;
  };

  const inherit = (holding: Holding, handlers: LockHandlers): Holding => {
    clearTimeout(holding.timer);
    holding.handlers = handlers;
    queueMicrotask(() => {
      if (holding.handlers === handlers) {
        holding.outcome?.(handlers);
      }
    });
    return holding;
  };

  return {
    acquire(name: string, handlers: LockHandlers): () => void {
      const previous = released.get(name);
      released.delete(name);
      const holding = previous ? inherit(previous, handlers) : request(name, handlers);

      return () => {
        if (holding.handlers !== handlers) {
          return;
        }
        holding.handlers = undefined;
        if (holding.failed) {
          holding.release();
          return;
        }
        released.set(name, holding);
        holding.timer = setTimeout(() => {
          if (released.get(name) === holding) {
            released.delete(name);
          }
          holding.release();
        });
      };
    },
  };
}
