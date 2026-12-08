import type { CollectionDB, DBRecord, DBTransaction, ListOptions } from "./db.ts";
import { dbError, normalizeLimit, scopeTransaction } from "./internal.ts";

export interface CollectionDBOptions {
  name: string;
  collections: string[];
  version?: number;
}

function openDatabase(options: CollectionDBOptions): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(dbError("indexedDB is not available", null));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(options.name, options.version ?? 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const collection of options.collections) {
        if (!db.objectStoreNames.contains(collection)) {
          db.createObjectStore(collection);
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(dbError("failed to open database", request.error));
  });
}

function runRequest<T>(create: () => IDBRequest<T>, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    let request: IDBRequest<T>;
    try {
      request = create();
    } catch (cause) {
      reject(dbError(message, cause));
      return;
    }
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(dbError(message, request.error));
  });
}

function listStore<T>(objectStore: IDBObjectStore, limit?: number): Promise<DBRecord<T>[]> {
  return new Promise((resolve, reject) => {
    const records: DBRecord<T>[] = [];
    if (limit === 0) {
      resolve(records);
      return;
    }
    const cursorRequest = objectStore.openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        resolve(records);
        return;
      }
      records.push({ key: String(cursor.key), value: cursor.value as T });
      if (records.length === limit) {
        resolve(records);
        return;
      }
      cursor.continue();
    };
    cursorRequest.onerror = () => reject(dbError("failed to list records", cursorRequest.error));
  });
}

function storeOperations(transaction: IDBTransaction): DBTransaction {
  const store = (collection: string) => transaction.objectStore(collection);
  return {
    async get<T>(collection: string, key: string): Promise<T | null> {
      const result = await runRequest(() => store(collection).get(key), "failed to read record");
      return result === undefined ? null : (result as T);
    },
    async put<T>(collection: string, key: string, value: T): Promise<void> {
      await runRequest(() => store(collection).put(value, key), "failed to write record");
    },
    async delete(collection: string, key: string): Promise<void> {
      await runRequest(() => store(collection).delete(key), "failed to delete record");
    },
    async list<T>(collection: string, options?: ListOptions): Promise<DBRecord<T>[]> {
      return listStore<T>(store(collection), normalizeLimit(options?.limit));
    },
    count(collection: string): Promise<number> {
      return runRequest(() => store(collection).count(), "failed to count records");
    },
    async clear(collection: string): Promise<void> {
      await runRequest(() => store(collection).clear(), "failed to clear collection");
    },
  };
}

/** Settles when the transaction is durably committed or rolled back. */
function completion(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    // Quota and other commit failures surface here, after every request already succeeded.
    transaction.onabort = () => reject(dbError("transaction aborted", transaction.error));
  });
}

/**
 * Browser CollectionDB with lazy opening and retry on open failure. Transactions are atomic and
 * serialized across tabs of the same origin; writes resolve only once committed.
 */
export function createCollectionDB(options: CollectionDBOptions): CollectionDB {
  let opened: Promise<IDBDatabase> | undefined;

  const getDB = (): Promise<IDBDatabase> => {
    opened ??= openDatabase(options).catch((err: unknown) => {
      opened = undefined;
      throw err;
    });
    return opened;
  };

  const execute = async <T>(
    collections: string[],
    mode: IDBTransactionMode,
    run: (tx: DBTransaction) => Promise<T>,
  ): Promise<T> => {
    const db = await getDB();
    let transaction: IDBTransaction;
    try {
      transaction = db.transaction(collections, mode);
    } catch (cause) {
      throw dbError("failed to start transaction", cause);
    }
    const done = completion(transaction);
    // An abort can arrive before `done` is awaited.
    done.catch(() => undefined);

    let result: T;
    try {
      result = await scopeTransaction(storeOperations(transaction), collections, run);
    } catch (err) {
      try {
        transaction.abort();
      } catch {
        // Already aborted by the failed request.
      }
      await done.catch(() => undefined);
      throw err;
    }
    await done;
    return result;
  };

  const read = <T>(collection: string, run: (tx: DBTransaction) => Promise<T>) =>
    execute([collection], "readonly", run);
  const write = <T>(collection: string, run: (tx: DBTransaction) => Promise<T>) =>
    execute([collection], "readwrite", run);

  return {
    get: <T>(collection: string, key: string) =>
      read(collection, (tx) => tx.get<T>(collection, key)),
    put: (collection, key, value) => write(collection, (tx) => tx.put(collection, key, value)),
    delete: (collection, key) => write(collection, (tx) => tx.delete(collection, key)),
    list: <T>(collection: string, listOptions?: ListOptions) =>
      read(collection, (tx) => tx.list<T>(collection, listOptions)),
    count: (collection) => read(collection, (tx) => tx.count(collection)),
    clear: (collection) => write(collection, (tx) => tx.clear(collection)),
    transaction: (collections, run) => execute(collections, "readwrite", run),
    async close(): Promise<void> {
      if (!opened) {
        return;
      }
      const db = await opened;
      opened = undefined;
      db.close();
    },
  };
}
