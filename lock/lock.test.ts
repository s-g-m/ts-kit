import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorTypes, newError } from "../base/errs/errs.ts";
import {
  CodeLockUnavailable,
  createHandoffLock,
  type ExclusiveLock,
  MemoryExclusiveLock,
} from "./lock.ts";
import { createExclusiveLock } from "./web.ts";

const TEST_LOCK = "resource-1";

describe("lock", () => {
  afterEach(() => vi.unstubAllGlobals());

  const tests: { name: string; create: () => ExclusiveLock }[] = [
    { name: "memory", create: () => new MemoryExclusiveLock() },
    {
      name: "web",
      create: () => {
        vi.stubGlobal("navigator", { locks: createFakeLockManager() });
        return createExclusiveLock();
      },
    },
  ];

  it.each(tests)("grants one holder at a time and hands over in $name", async ({ create }) => {
    const lock = create();
    const first = createHandlers();
    const second = createHandlers();
    const third = createHandlers();

    const releaseFirst = lock.acquire(TEST_LOCK, first);
    await vi.waitFor(() => expect(first.onAcquired).toHaveBeenCalledTimes(1));
    const releaseSecond = lock.acquire(TEST_LOCK, second);
    const releaseThird = lock.acquire(TEST_LOCK, third);
    await vi.waitFor(() => expect(third.onBusy).toHaveBeenCalledTimes(1));
    expect(second.onBusy).toHaveBeenCalledTimes(1);
    expect(second.onAcquired).not.toHaveBeenCalled();

    // Leaving the line must not grant the lock later.
    releaseSecond();
    releaseFirst();
    await vi.waitFor(() => expect(third.onAcquired).toHaveBeenCalledTimes(1));
    expect(second.onAcquired).not.toHaveBeenCalled();
    releaseThird();
  });

  it.each(tests)("ignores a request released before being granted in $name", async ({ create }) => {
    const lock = create();
    const gone = createHandlers();
    const next = createHandlers();

    lock.acquire(TEST_LOCK, gone)();
    const release = lock.acquire(TEST_LOCK, next);

    await vi.waitFor(() => expect(next.onAcquired).toHaveBeenCalledTimes(1));
    expect(gone.onAcquired).not.toHaveBeenCalled();
    release();
  });

  it("keeps the lock across a handoff and frees it when nobody asks again", async () => {
    const shared = new MemoryExclusiveLock();
    const tab = createHandoffLock(shared);
    const screen = createHandlers();
    const nextScreen = createHandlers();
    const otherTab = createHandlers();

    const releaseScreen = tab.acquire(TEST_LOCK, screen);
    await vi.waitFor(() => expect(screen.onAcquired).toHaveBeenCalledTimes(1));
    const releaseOther = shared.acquire(TEST_LOCK, otherTab);
    releaseScreen();
    const releaseNext = tab.acquire(TEST_LOCK, nextScreen);
    await vi.waitFor(() => expect(nextScreen.onAcquired).toHaveBeenCalledTimes(1));
    expect(otherTab.onAcquired).not.toHaveBeenCalled();

    releaseNext();
    await vi.waitFor(() => expect(otherTab.onAcquired).toHaveBeenCalledTimes(1));
    releaseOther();
  });

  it("does not grant the lock without Web Locks", async () => {
    vi.stubGlobal("navigator", {});
    const handlers = createHandlers();

    createExclusiveLock().acquire(TEST_LOCK, handlers);

    await vi.waitFor(() => expect(handlers.onError).toHaveBeenCalledTimes(1));
    expect(handlers.onError.mock.calls[0]?.[0]).toMatchObject({
      code: CodeLockUnavailable,
      type: ErrorTypes.ServiceUnavailable,
    });
    expect(handlers.onAcquired).not.toHaveBeenCalled();
  });

  it("does not hand off a failed lock acquisition to the next caller", async () => {
    let attempts = 0;
    const flaky: ExclusiveLock = {
      acquire(_name, handlers) {
        attempts += 1;
        if (attempts === 1) {
          handlers.onError?.(newError(CodeLockUnavailable, "transient").serviceUnavailable());
        } else {
          handlers.onAcquired();
        }
        return () => undefined;
      },
    };
    const lock = createHandoffLock(flaky);
    const first = createHandlers();
    const releaseFirst = lock.acquire("match-1", first);
    releaseFirst();

    const second = createHandlers();
    const releaseSecond = lock.acquire("match-1", second);
    await Promise.resolve();

    expect(attempts).toBe(2);
    expect(first.onError).toHaveBeenCalledTimes(1);
    expect(second.onAcquired).toHaveBeenCalledTimes(1);
    expect(second.onError).not.toHaveBeenCalled();
    releaseSecond();
  });
});

function createHandlers() {
  return { onAcquired: vi.fn(), onBusy: vi.fn(), onError: vi.fn() };
}

type LockTask = (lock: object | null) => Promise<unknown>;

/** Minimal Web Locks manager: one holder per name, `ifAvailable` and abortable waiting. */
function createFakeLockManager() {
  const held = new Set<string>();
  const waiting: { name: string; start: () => void }[] = [];

  const grant = async (name: string, task: LockTask) => {
    held.add(name);
    try {
      return await task({});
    } finally {
      held.delete(name);
      const index = waiting.findIndex((entry) => entry.name === name);
      if (index !== -1) {
        waiting.splice(index, 1)[0]?.start();
      }
    }
  };

  return {
    request: async (
      name: string,
      options: { ifAvailable?: boolean; signal?: AbortSignal },
      task: LockTask,
    ) => {
      await Promise.resolve();
      if (!held.has(name)) {
        return grant(name, task);
      }
      if (options.ifAvailable) {
        return task(null);
      }
      return new Promise((resolve, reject) => {
        const entry = { name, start: () => resolve(grant(name, task)) };
        waiting.push(entry);
        options.signal?.addEventListener("abort", () => {
          const index = waiting.indexOf(entry);
          if (index !== -1) {
            waiting.splice(index, 1);
            reject(new DOMException("aborted", "AbortError"));
          }
        });
      });
    },
  };
}
