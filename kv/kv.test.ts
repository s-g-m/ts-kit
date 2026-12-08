import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryKVAdapter, TypedKV } from "./kv.ts";
import { createKVAdapter as createWebKV } from "./web.ts";

const kvStore = vi.hoisted(() => {
  const data = new Map<string, string>();
  return {
    data,
    getItemSync: vi.fn((key: string) => data.get(key) ?? null),
    setItemSync: vi.fn((key: string, value: string) => {
      data.set(key, value);
    }),
    removeItemSync: vi.fn((key: string) => {
      data.delete(key);
    }),
    clearSync: vi.fn(() => {
      data.clear();
    }),
  };
});

vi.mock("expo-sqlite/kv-store", () => ({ default: kvStore }));

const { createKVAdapter: createNativeKV } = await import("./expo.ts");

const TEST_PREFIX = "app";

describe("kv", () => {
  let memoryAdapter: MemoryKVAdapter;
  let kv: TypedKV;

  beforeEach(() => {
    memoryAdapter = new MemoryKVAdapter();
    kv = new TypedKV({ adapter: memoryAdapter, prefix: TEST_PREFIX });
    kvStore.data.clear();
    vi.clearAllMocks();
  });

  it("stores and retrieves primitive values across types", () => {
    const tests: { name: string; key: string; value: unknown }[] = [
      { name: "string", key: "name", value: "Alice" },
      { name: "number", key: "count", value: 42 },
      { name: "boolean", key: "active", value: true },
      { name: "object", key: "user", value: { id: "u1", roles: ["admin", "operator"] } },
    ];

    for (const tt of tests) {
      kv.set(tt.key, tt.value);
      expect(kv.get(tt.key), tt.name).toEqual(tt.value);
    }
  });

  it("returns fallback or null when key is missing", () => {
    expect(kv.get("unset")).toBeNull();
    expect(kv.get("unset", "default_val")).toBe("default_val");
    expect(kv.get<number>("unset_num", 100)).toBe(100);
  });

  it("applies prefix to underlying keys and supports removal and clear", () => {
    kv.set("token", "xyz");
    kv.set("theme", "dark");

    expect(memoryAdapter.getItem(`${TEST_PREFIX}:token`)).toBe("xyz");

    kv.remove("token");
    expect(kv.get("token")).toBeNull();
    expect(kv.get("theme")).toBe("dark");

    kv.clear();
    expect(kv.get("theme")).toBeNull();
  });

  it("falls back to memory in web KV adapter when window is unavailable", () => {
    const adapter = createWebKV();
    adapter.setItem("k1", "v1");

    expect(adapter.getItem("k1")).toBe("v1");
    adapter.removeItem("k1");
    expect(adapter.getItem("k1")).toBeNull();
  });

  it("delegates operations in native KV adapter to device key-value store", () => {
    const adapter = createNativeKV();
    adapter.setItem("theme", "dark");
    expect(adapter.getItem("theme")).toBe("dark");

    adapter.removeItem("theme");
    expect(adapter.getItem("theme")).toBeNull();

    adapter.setItem("lang", "es");
    adapter.clear();
    expect(adapter.getItem("lang")).toBeNull();
  });
});
