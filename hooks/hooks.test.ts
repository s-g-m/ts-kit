// @vitest-environment happy-dom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MemoryKVAdapter, TypedKV } from "../kv/kv.ts";
import {
  useAction,
  useAsync,
  useDebounce,
  useInterval,
  useLatestLoad,
  useStorage,
} from "./hooks.ts";

describe("hooks", () => {
  it("debounces rapid value changes", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ val }: { val: string }) => useDebounce(val, 200), {
      initialProps: { val: "initial" },
    });

    expect(result.current).toBe("initial");

    rerender({ val: "updated" });
    expect(result.current).toBe("initial");

    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(result.current).toBe("initial");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe("updated");

    vi.useRealTimers();
  });

  it("executes interval callbacks and pauses when delay is null", () => {
    vi.useFakeTimers();
    const callback = vi.fn();

    const { rerender } = renderHook(
      ({ delay }: { delay: number | null }) => useInterval(callback, delay),
      {
        initialProps: { delay: 100 as number | null },
      },
    );

    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(callback).toHaveBeenCalledTimes(3);

    rerender({ delay: null });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(callback).toHaveBeenCalledTimes(3);

    vi.useRealTimers();
  });

  it("tracks async execution success and failure states", async () => {
    const successOp = vi.fn().mockResolvedValue("success data");
    const { result: okResult } = renderHook(() => useAsync({ fn: successOp, immediate: true }));

    expect(okResult.current.isLoading).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });

    expect(okResult.current.isLoading).toBe(false);
    expect(okResult.current.data).toBe("success data");
    expect(okResult.current.error).toBeNull();

    const error = new Error("operation failed");
    const failOp = vi.fn().mockRejectedValue(error);
    const { result: errResult } = renderHook(() => useAsync({ fn: failOp, immediate: true }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(errResult.current.isLoading).toBe(false);
    expect(errResult.current.data).toBeNull();
    expect(errResult.current.error).toEqual(error);
  });

  it("synchronizes state with TypedKV", () => {
    const memoryAdapter = new MemoryKVAdapter();
    const storage = new TypedKV({ adapter: memoryAdapter });

    const { result } = renderHook(() =>
      useStorage({ key: "theme", initialValue: "dark", storage }),
    );

    expect(result.current[0]).toBe("dark");

    act(() => {
      result.current[1]("light");
    });

    expect(result.current[0]).toBe("light");
    expect(storage.get("theme")).toBe("light");
  });

  it("tracks mutation state, retries last arguments, and resets error in useAction", async () => {
    const err = new Error("boom");
    const op = vi
      .fn<(name: string) => Promise<string>>()
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce("ok");

    const { result } = renderHook(() => useAction(op));
    expect(result.current.pending).toBe(false);
    expect(result.current.error).toBeNull();

    let res: string | null = "unset";
    await act(async () => {
      res = await result.current.run("alice");
    });
    expect(res).toBeNull();
    expect(result.current.error).toBe(err);
    expect(result.current.pending).toBe(false);

    await act(async () => {
      res = await result.current.retry();
    });
    expect(op).toHaveBeenLastCalledWith("alice");
    expect(res).toBe("ok");
    expect(result.current.error).toBeNull();

    act(() => {
      result.current.reset();
    });
    expect(result.current.error).toBeNull();
  });

  it("discards stale responses and reloads when deps change in useLatestLoad", async () => {
    const resolvers: Array<(value: string) => void> = [];
    const { result, rerender } = renderHook(
      ({ filter }: { filter: string }) =>
        useLatestLoad(
          () =>
            new Promise<string>((resolve) => {
              resolvers.push(resolve);
            }),
          [filter],
        ),
      { initialProps: { filter: "a" } },
    );

    expect(result.current.loading).toBe(true);
    expect(resolvers).toHaveLength(1);

    rerender({ filter: "b" });
    expect(resolvers).toHaveLength(2);

    await act(async () => {
      resolvers[1]?.("second");
      await Promise.resolve();
    });
    expect(result.current.data).toBe("second");
    expect(result.current.loading).toBe(false);

    await act(async () => {
      resolvers[0]?.("stale-first");
      await Promise.resolve();
    });
    expect(result.current.data).toBe("second");
  });
});
