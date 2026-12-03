import { type KVAdapter, MemoryKVAdapter } from "./kv.ts";

const KV_PROBE_KEY = "__kit_kv_probe__";
const KV_PROBE_VALUE = "1";

function getBrowserStorage(): Storage | null {
  if (typeof window === "undefined" || !window.localStorage) {
    return null;
  }
  try {
    window.localStorage.setItem(KV_PROBE_KEY, KV_PROBE_VALUE);
    window.localStorage.removeItem(KV_PROBE_KEY);
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Browser KVAdapter backed by persistent web storage with an automatic in-memory fallback. */
export function createKVAdapter(): KVAdapter {
  const fallback = new MemoryKVAdapter();

  return {
    getItem(key: string): string | null {
      const storage = getBrowserStorage();
      if (!storage) {
        return fallback.getItem(key);
      }
      try {
        return storage.getItem(key);
      } catch {
        return fallback.getItem(key);
      }
    },

    setItem(key: string, value: string): void {
      const storage = getBrowserStorage();
      if (!storage) {
        fallback.setItem(key, value);
        return;
      }
      try {
        storage.setItem(key, value);
      } catch {
        fallback.setItem(key, value);
      }
    },

    removeItem(key: string): void {
      const storage = getBrowserStorage();
      if (!storage) {
        fallback.removeItem(key);
        return;
      }
      try {
        storage.removeItem(key);
      } catch {
        fallback.removeItem(key);
      }
    },

    clear(): void {
      const storage = getBrowserStorage();
      if (!storage) {
        fallback.clear();
        return;
      }
      try {
        storage.clear();
      } catch {
        fallback.clear();
      }
    },
  };
}
