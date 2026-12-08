import Storage from "expo-sqlite/kv-store";
import type { KVAdapter } from "./kv.ts";

/** Native KVAdapter backed by persistent device key-value storage. */
export function createKVAdapter(): KVAdapter {
  return {
    getItem: (key) => Storage.getItemSync(key),
    setItem: (key, value) => Storage.setItemSync(key, value),
    removeItem: (key) => {
      Storage.removeItemSync(key);
    },
    clear: () => {
      Storage.clearSync();
    },
  };
}
