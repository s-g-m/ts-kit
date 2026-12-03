import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorLevels, ErrorTypes, isAppError } from "../base/errs/errs.ts";
import {
  CodeDBInvalidTransaction,
  CodeDBUnavailable,
  type CollectionDB,
  MemoryCollectionDB,
} from "./db.ts";
import { createCollectionDB as createWebDB } from "./web.ts";

const sqliteMock = vi.hoisted(() => ({ openDatabaseAsync: vi.fn() }));
vi.mock("expo-sqlite", () => sqliteMock);

const { createCollectionDB: createNativeDB } = await import("./expo.ts");

const TEST_DB = "kit-test";
const TEST_COLLECTION = "items";
const TEST_OTHER_COLLECTION = "meta";
const CONCURRENT_WRITERS = 20;

describe("db", () => {
  beforeEach(() => {
    sqliteMock.openDatabaseAsync.mockReset();
    vi.unstubAllGlobals();
  });

  const tests: { name: string; open: () => CollectionDB }[] = [
    { name: "memory", open: () => new MemoryCollectionDB() },
    {
      name: "web",
      open: () => {
        vi.stubGlobal("indexedDB", createFakeIndexedDB().factory);
        return createWebDB({
          name: TEST_DB,
          collections: [TEST_COLLECTION, TEST_OTHER_COLLECTION],
        });
      },
    },
    {
      name: "expo",
      open: () => {
        sqliteMock.openDatabaseAsync.mockResolvedValue(createSqliteHandle());
        return createNativeDB({ name: TEST_DB });
      },
    },
  ];

  describe.each(tests)("$name contract", ({ open }) => {
    const collections = [TEST_COLLECTION, TEST_OTHER_COLLECTION];

    it("counts records and limits list in key order", async () => {
      const db = open();
      expect(await db.count(TEST_COLLECTION)).toBe(0);
      for (const key of ["b", "c", "a"]) {
        await db.put(TEST_COLLECTION, key, key);
      }

      expect(await db.count(TEST_COLLECTION)).toBe(3);
      expect((await db.list(TEST_COLLECTION, { limit: 2 })).map((row) => row.key)).toEqual([
        "a",
        "b",
      ]);
      expect(await db.list(TEST_COLLECTION, { limit: 0 })).toEqual([]);
      expect(await db.list(TEST_COLLECTION, { limit: 10 })).toHaveLength(3);
    });

    it("commits every write of a transaction and returns its result", async () => {
      const db = open();
      const result = await db.transaction(collections, async (tx) => {
        await tx.put(TEST_COLLECTION, "a", 1);
        await tx.put(TEST_OTHER_COLLECTION, "total", 1);
        return tx.count(TEST_COLLECTION);
      });

      expect(result).toBe(1);
      expect(await db.get(TEST_COLLECTION, "a")).toBe(1);
      expect(await db.get(TEST_OTHER_COLLECTION, "total")).toBe(1);
    });

    it("rolls back every write when the callback rejects", async () => {
      const db = open();
      await db.put(TEST_COLLECTION, "kept", 1);
      const failure = new Error("boom");

      await expect(
        db.transaction(collections, async (tx) => {
          await tx.put(TEST_COLLECTION, "a", 1);
          await tx.delete(TEST_COLLECTION, "kept");
          await tx.put(TEST_OTHER_COLLECTION, "total", 1);
          throw failure;
        }),
      ).rejects.toBe(failure);

      expect(await db.list(TEST_COLLECTION)).toEqual([{ key: "kept", value: 1 }]);
      expect(await db.count(TEST_OTHER_COLLECTION)).toBe(0);
    });

    it("rolls back when a failed write was caught by the callback", async () => {
      const db = open();
      const unstorable: { self?: unknown } = {};
      unstorable.self = unstorable;

      await expect(
        db.transaction([TEST_COLLECTION], async (tx) => {
          await tx.put(TEST_COLLECTION, "a", 1);
          await tx.put(TEST_COLLECTION, "b", unstorable).catch(() => undefined);
        }),
      ).rejects.toThrow();

      expect(await db.count(TEST_COLLECTION)).toBe(0);
    });

    it("rejects collections that were not declared", async () => {
      const db = open();

      await expect(
        db.transaction([TEST_COLLECTION], (tx) => tx.put(TEST_OTHER_COLLECTION, "total", 1)),
      ).rejects.toMatchObject({ code: CodeDBInvalidTransaction });

      expect(await db.count(TEST_OTHER_COLLECTION)).toBe(0);
    });
  });

  it.each(tests.filter((test) => test.name !== "web"))(
    "serializes concurrent read-modify-write transactions in $name",
    async ({ open }) => {
      const db = open();
      const increment = () =>
        db.transaction([TEST_COLLECTION], async (tx) => {
          const current = (await tx.get<number>(TEST_COLLECTION, "n")) ?? 0;
          await tx.put(TEST_COLLECTION, "n", current + 1);
        });

      const writes = Array.from({ length: CONCURRENT_WRITERS }, increment);
      await Promise.all([...writes, db.put(TEST_COLLECTION, "other", true)]);

      expect(await db.get(TEST_COLLECTION, "n")).toBe(CONCURRENT_WRITERS);
      expect(await db.get(TEST_COLLECTION, "other")).toBe(true);
    },
  );

  it("propagates a web commit failure that happens after the write request succeeded", async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal("indexedDB", fake.factory);
    const db = createWebDB({ name: TEST_DB, collections: [TEST_COLLECTION] });
    fake.failNextCommit();

    await expect(db.put(TEST_COLLECTION, "a", 1)).rejects.toMatchObject({
      code: CodeDBUnavailable,
      type: ErrorTypes.ServiceUnavailable,
    });
    expect(await db.get(TEST_COLLECTION, "a")).toBeNull();
  });

  it("supports put, get, list, delete, and clear in MemoryCollectionDB", async () => {
    const db = new MemoryCollectionDB();
    await db.put(TEST_COLLECTION, "b", { n: 2 });
    await db.put(TEST_COLLECTION, "a", { n: 1 });
    await db.put("other", "x", { n: 9 });

    expect(await db.get<{ n: number }>(TEST_COLLECTION, "a")).toEqual({ n: 1 });
    expect(await db.get(TEST_COLLECTION, "missing")).toBeNull();
    expect(await db.list<{ n: number }>(TEST_COLLECTION)).toEqual([
      { key: "a", value: { n: 1 } },
      { key: "b", value: { n: 2 } },
    ]);

    await db.delete(TEST_COLLECTION, "a");
    expect(await db.get(TEST_COLLECTION, "a")).toBeNull();

    await db.clear(TEST_COLLECTION);
    expect(await db.list(TEST_COLLECTION)).toEqual([]);
    expect(await db.get<{ n: number }>("other", "x")).toEqual({ n: 9 });
  });

  it("opens native DB lazily, retries on failure, and performs CRUD", async () => {
    const fakeDb = createSqliteHandle();

    sqliteMock.openDatabaseAsync
      .mockRejectedValueOnce(new Error("locked"))
      .mockResolvedValue(fakeDb);

    const db = createNativeDB({ name: TEST_DB });

    let caught: unknown;
    try {
      await db.get(TEST_COLLECTION, "k1");
    } catch (err) {
      caught = err;
    }
    expect(isAppError(caught)).toBe(true);
    if (isAppError(caught)) {
      expect(caught.code).toBe(CodeDBUnavailable);
      expect(caught.type).toBe(ErrorTypes.ServiceUnavailable);
      expect(caught.level).toBe(ErrorLevels.Error);
    }

    await db.put(TEST_COLLECTION, "k2", { label: "two" });
    await db.put(TEST_COLLECTION, "k1", { label: "one" });

    expect(await db.get<{ label: string }>(TEST_COLLECTION, "k1")).toEqual({ label: "one" });
    expect(await db.list<{ label: string }>(TEST_COLLECTION)).toEqual([
      { key: "k1", value: { label: "one" } },
      { key: "k2", value: { label: "two" } },
    ]);

    await db.delete(TEST_COLLECTION, "k1");
    expect(await db.get(TEST_COLLECTION, "k1")).toBeNull();

    await db.clear(TEST_COLLECTION);
    expect(await db.list(TEST_COLLECTION)).toEqual([]);
    await db.close?.();
    expect(sqliteMock.openDatabaseAsync).toHaveBeenCalledTimes(2);
  });

  it("opens web DB lazily and performs CRUD", async () => {
    vi.stubGlobal("indexedDB", createFakeIndexedDB().factory);

    const db = createWebDB({ name: TEST_DB, collections: [TEST_COLLECTION] });
    await db.put(TEST_COLLECTION, "k2", { label: "two" });
    await db.put(TEST_COLLECTION, "k1", { label: "one" });

    expect(await db.get<{ label: string }>(TEST_COLLECTION, "k1")).toEqual({ label: "one" });
    expect(await db.get(TEST_COLLECTION, "missing")).toBeNull();
    expect(await db.list<{ label: string }>(TEST_COLLECTION)).toEqual([
      { key: "k1", value: { label: "one" } },
      { key: "k2", value: { label: "two" } },
    ]);

    await db.delete(TEST_COLLECTION, "k1");
    expect(await db.get(TEST_COLLECTION, "k1")).toBeNull();

    await db.clear(TEST_COLLECTION);
    expect(await db.list(TEST_COLLECTION)).toEqual([]);
    await db.close?.();
  });

  it("rejects with DB_UNAVAILABLE when indexedDB is missing", async () => {
    vi.stubGlobal("indexedDB", undefined);

    const db = createWebDB({ name: TEST_DB, collections: [TEST_COLLECTION] });
    let caught: unknown;
    try {
      await db.get(TEST_COLLECTION, "k1");
    } catch (err) {
      caught = err;
    }

    expect(isAppError(caught)).toBe(true);
    if (isAppError(caught)) {
      expect(caught.code).toBe(CodeDBUnavailable);
      expect(caught.type).toBe(ErrorTypes.ServiceUnavailable);
    }
  });
});

/** expo-sqlite handle over a real in-memory SQLite, so BEGIN/COMMIT/ROLLBACK behave as on device. */
function createSqliteHandle() {
  const sqlite = new DatabaseSync(":memory:");
  return {
    execAsync: async (sql: string) => sqlite.exec(sql),
    runAsync: async (sql: string, params: (string | number | null)[]) =>
      sqlite.prepare(sql).run(...params),
    getFirstAsync: async <T>(sql: string, params: (string | number | null)[]) =>
      (sqlite.prepare(sql).get(...params) as T | undefined) ?? null,
    getAllAsync: async <T>(sql: string, params: (string | number | null)[]) =>
      sqlite.prepare(sql).all(...params) as T[],
    closeAsync: async () => sqlite.close(),
  };
}

type Stores = Map<string, Map<string, unknown>>;

/** Minimal IndexedDB: transactions work on a copy that is applied on completion. */
function createFakeIndexedDB() {
  const stores: Stores = new Map();
  let commitFailure = false;

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req = {
      result: undefined as T,
      error: null,
      onsuccess: null,
      onerror: null,
    } as unknown as IDBRequest<T>;
    queueMicrotask(() => {
      (req as { result: T }).result = executor();
      req.onsuccess?.(new Event("success"));
    });
    return req;
  }

  function makeCursorRequest(data: Map<string, unknown>) {
    const entries = Array.from(data.entries()).sort(([a], [b]) => (a < b ? -1 : 1));
    let index = 0;
    const req = {
      result: null,
      error: null,
      onsuccess: null,
      onerror: null,
    } as unknown as IDBRequest<IDBCursorWithValue | null>;
    const advance = () => {
      queueMicrotask(() => {
        const entry = entries[index++];
        const cursor = entry ? { key: entry[0], value: entry[1], continue: advance } : null;
        (req as { result: unknown }).result = cursor;
        req.onsuccess?.(new Event("success"));
      });
    };
    advance();
    return req;
  }

  function makeObjectStore(data: Map<string, unknown>): IDBObjectStore {
    return {
      get: (key: IDBValidKey) => makeRequest(() => data.get(String(key))),
      put: (value: unknown, key?: IDBValidKey) => {
        // Throws synchronously for unstorable values, as DataCloneError does.
        JSON.stringify(value);
        return makeRequest(() => {
          data.set(String(key), value);
          return key as IDBValidKey;
        });
      },
      delete: (key: IDBValidKey) =>
        makeRequest(() => {
          data.delete(String(key));
        }),
      count: () => makeRequest(() => data.size),
      clear: () =>
        makeRequest(() => {
          data.clear();
        }),
      openCursor: () => makeCursorRequest(data),
    } as unknown as IDBObjectStore;
  }

  function settle(transaction: IDBTransaction, staged: Stores, mode: IDBTransactionMode) {
    if (mode === "readwrite" && commitFailure) {
      commitFailure = false;
      transaction.onabort?.(new Event("abort"));
      return;
    }
    if (mode === "readwrite") {
      for (const [name, data] of staged) {
        stores.set(name, data);
      }
    }
    transaction.oncomplete?.(new Event("complete"));
  }

  function makeTransaction(names: string[], mode: IDBTransactionMode): IDBTransaction {
    const staged: Stores = new Map(names.map((name) => [name, new Map(stores.get(name))]));
    let aborted = false;
    const transaction = {
      error: null,
      oncomplete: null,
      onabort: null,
      objectStore: (name: string) => makeObjectStore(staged.get(name) ?? new Map()),
      abort: () => {
        aborted = true;
        queueMicrotask(() => transaction.onabort?.(new Event("abort")));
      },
    } as unknown as IDBTransaction;
    // A macrotask runs after every pending request, as the automatic commit does.
    setTimeout(() => {
      if (!aborted) {
        settle(transaction, staged, mode);
      }
    });
    return transaction;
  }

  const factory = {
    open: () => {
      const db = {
        objectStoreNames: { contains: (name: string) => stores.has(name) },
        createObjectStore: (name: string) => {
          stores.set(name, new Map<string, unknown>());
        },
        transaction: (names: string[], mode: IDBTransactionMode) => makeTransaction(names, mode),
        close: vi.fn(),
      } as unknown as IDBDatabase;

      const req = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      } as unknown as IDBOpenDBRequest;

      queueMicrotask(() => {
        req.onupgradeneeded?.(new Event("upgradeneeded") as IDBVersionChangeEvent);
        req.onsuccess?.(new Event("success"));
      });
      return req;
    },
  };

  return {
    factory,
    failNextCommit: () => {
      commitFailure = true;
    },
  };
}
