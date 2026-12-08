// Package hooks provides lightweight, reusable React hooks agnostic of business domains.

import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { AppError } from "../base/errs/errs.ts";
import { defaultKV, type TypedKV } from "../kv/kv.ts";

/**
 * Delays updating the returned value until delayMs has passed without changes.
 */
export function useDebounce<T>(value: T, delayMs: number): T {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedValue(value);
    }, delayMs);

    return () => {
      clearTimeout(handler);
    };
  }, [value, delayMs]);

  return debouncedValue;
}

/**
 * Invokes the callback repeatedly every delayMs. Pass null to pause.
 */
export function useInterval(callback: () => void, delayMs: number | null): void {
  const savedCallback = useRef(callback);

  useEffect(() => {
    savedCallback.current = callback;
  }, [callback]);

  useEffect(() => {
    if (delayMs === null) {
      return;
    }

    const id = setInterval(() => {
      savedCallback.current();
    }, delayMs);

    return () => clearInterval(id);
  }, [delayMs]);
}

export interface AsyncState<T> {
  data: T | null;
  error: Error | AppError | null;
  isLoading: boolean;
}

export interface UseAsyncOptions<T> {
  fn: () => Promise<T>;
  immediate?: boolean;
}

/**
 * Executes an async operation and manages loading, data, and error state.
 */
export function useAsync<T>(
  options: UseAsyncOptions<T> | (() => Promise<T>),
  immediate = true,
): AsyncState<T> & { execute: () => Promise<T | null> } {
  const asyncFn = typeof options === "function" ? options : options.fn;
  const shouldRunImmediately =
    typeof options === "function" ? immediate : (options.immediate ?? true);

  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | AppError | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(shouldRunImmediately);

  const execute = useCallback(async (): Promise<T | null> => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await asyncFn();
      setData(res);
      return res;
    } catch (err: unknown) {
      const wrapped = err instanceof Error ? err : new Error(String(err));
      setError(wrapped);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, [asyncFn]);

  useEffect(() => {
    if (shouldRunImmediately) {
      void execute();
    }
  }, [execute, shouldRunImmediately]);

  return { data, error, isLoading, execute };
}

export interface UseStorageOptions<T> {
  key: string;
  initialValue: T;
  storage?: TypedKV;
}

/**
 * Synchronizes a React state value with persistent or in-memory TypedKV.
 */
export function useStorage<T>(
  options: UseStorageOptions<T>,
): [T, (value: T | ((prev: T) => T)) => void] {
  const { key, initialValue, storage = defaultKV } = options;

  const [storedValue, setStoredValue] = useState<T>(() => {
    const item = storage.get<T>(key);
    return item !== null ? item : initialValue;
  });

  const setValue = useCallback(
    (value: T | ((prev: T) => T)) => {
      setStoredValue((prev: T) => {
        const next = typeof value === "function" ? (value as (prev: T) => T)(prev) : value;
        storage.set(key, next);
        return next;
      });
    },
    [key, storage],
  );

  return [storedValue, setValue];
}

export interface ActionState<A extends unknown[], R> {
  run: (...args: A) => Promise<R | null>;
  /** Repeats the last call with the same arguments. */
  retry: () => Promise<R | null>;
  pending: boolean;
  error: unknown;
  reset: () => void;
}

/**
 * Runs an async mutation, tracking `pending` and `error` state.
 * A failed run resolves to `null` instead of throwing so callers can handle errors via state.
 */
export function useAction<A extends unknown[], R>(
  action: (...args: A) => Promise<R>,
): ActionState<A, R> {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const lastArgs = useRef<A | null>(null);
  const actionRef = useRef(action);
  actionRef.current = action;
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async (...args: A): Promise<R | null> => {
    lastArgs.current = args;
    setPending(true);
    setError(null);
    try {
      return await actionRef.current(...args);
    } catch (err) {
      if (mounted.current) {
        setError(err);
      }
      return null;
    } finally {
      if (mounted.current) {
        setPending(false);
      }
    }
  }, []);

  const retry = useCallback(async (): Promise<R | null> => {
    return lastArgs.current ? run(...lastArgs.current) : null;
  }, [run]);

  const reset = useCallback(() => setError(null), []);

  return { run, retry, pending, error, reset };
}

export interface LoadState<T> {
  data: T | null;
  error: unknown;
  loading: boolean;
  reload: () => void;
  setData: Dispatch<SetStateAction<T | null>>;
}

function depsChanged(prev: readonly unknown[], next: readonly unknown[]): boolean {
  return prev.length !== next.length || next.some((dep, i) => !Object.is(dep, prev[i]));
}

/**
 * Loads async data on mount, when `deps` change, or on `reload`,
 * discarding responses from superseded calls.
 */
export function useLatestLoad<T>(
  load: () => Promise<T>,
  deps: readonly unknown[] = [],
): LoadState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const loadRef = useRef(load);
  loadRef.current = load;
  const sequence = useRef(0);
  const prevDeps = useRef<readonly unknown[]>(deps);
  const depsVersion = useRef(0);

  if (depsChanged(prevDeps.current, deps)) {
    prevDeps.current = deps;
    depsVersion.current += 1;
  }
  const version = depsVersion.current;

  const reload = useCallback(() => {
    const id = ++sequence.current;
    const isLatest = () => id === sequence.current;
    setLoading(true);
    setError(null);
    loadRef
      .current()
      .then((value) => {
        if (isLatest()) {
          setData(value);
        }
      })
      .catch((err: unknown) => {
        if (isLatest()) {
          setError(err);
        }
      })
      .finally(() => {
        if (isLatest()) {
          setLoading(false);
        }
      });
  }, []);

  useEffect(() => {
    void version;
    reload();
    return () => {
      sequence.current += 1;
    };
  }, [reload, version]);

  return { data, error, loading, reload, setData };
}
