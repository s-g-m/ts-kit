// Package db provides a portable asynchronous collection database contract for Web and Mobile.

import { createSerialQueue, normalizeLimit, scopeTransaction } from "./internal.ts";

export const CodeDBUnavailable = "DB_UNAVAILABLE";
/** An operation used a collection outside its transaction, or ran after the transaction ended. */
export const CodeDBInvalidTransaction = "DB_INVALID_TRANSACTION";

export interface DBRecord<T = unknown> {
  key: string;
  value: T;
}

export interface ListOptions {
  /** Maximum number of records, taken in key order; every record when omitted. */
  limit?: number;
}

/** Operations available both on the database and inside a transaction. */
export interface DBTransaction {
  get<T>(collection: string, key: string): Promise<T | null>;
  put<T>(collection: string, key: string, value: T): Promise<void>;
  delete(collection: string, key: string): Promise<void>;
  list<T>(collection: string, options?: ListOptions): Promise<DBRecord<T>[]>;
  count(collection: string): Promise<number>;
  clear(collection: string): Promise<void>;
}

/** Portable asynchronous key-value database partitioned by logical collection. */
export interface CollectionDB extends DBTransaction {
  /**
   * Runs `run` atomically over the declared collections: every write is applied when it resolves and
   * none when it rejects or any operation fails. Transactions never interleave with other writes, so
   * read-modify-write is safe under concurrency.
   *
   * Inside `run` use only `tx` (calling the database itself would deadlock) and await nothing but its
   * operations: IndexedDB commits a transaction as soon as it has no pending request.
   */
  transaction<T>(collections: string[], run: (tx: DBTransaction) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

type Collections = Map<string, Map<string, string>>;

function compareKeys(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function memoryOperations(collections: Collections): DBTransaction {
  return {
    async get<T>(collection: string, key: string): Promise<T | null> {
      const raw = collections.get(collection)?.get(key);
      return raw === undefined ? null : (JSON.parse(raw) as T);
    },
    async put<T>(collection: string, key: string, value: T): Promise<void> {
      let bucket = collections.get(collection);
      if (!bucket) {
        bucket = new Map<string, string>();
        collections.set(collection, bucket);
      }
      bucket.set(key, JSON.stringify(value));
    },
    async delete(collection: string, key: string): Promise<void> {
      collections.get(collection)?.delete(key);
    },
    async list<T>(collection: string, options?: ListOptions): Promise<DBRecord<T>[]> {
      return Array.from(collections.get(collection)?.entries() ?? [])
        .sort(([a], [b]) => compareKeys(a, b))
        .slice(0, normalizeLimit(options?.limit))
        .map(([key, raw]) => ({ key, value: JSON.parse(raw) as T }));
    },
    async count(collection: string): Promise<number> {
      return collections.get(collection)?.size ?? 0;
    },
    async clear(collection: string): Promise<void> {
      collections.get(collection)?.clear();
    },
  };
}

/** In-memory CollectionDB for tests and non-persistent runtimes. */
export class MemoryCollectionDB implements CollectionDB {
  private readonly collections: Collections = new Map();
  private readonly operations = memoryOperations(this.collections);
  private readonly exclusive = createSerialQueue();

  public get<T>(collection: string, key: string): Promise<T | null> {
    return this.exclusive(() => this.operations.get<T>(collection, key));
  }

  public put<T>(collection: string, key: string, value: T): Promise<void> {
    return this.exclusive(() => this.operations.put(collection, key, value));
  }

  public delete(collection: string, key: string): Promise<void> {
    return this.exclusive(() => this.operations.delete(collection, key));
  }

  public list<T>(collection: string, options?: ListOptions): Promise<DBRecord<T>[]> {
    return this.exclusive(() => this.operations.list<T>(collection, options));
  }

  public count(collection: string): Promise<number> {
    return this.exclusive(() => this.operations.count(collection));
  }

  public clear(collection: string): Promise<void> {
    return this.exclusive(() => this.operations.clear(collection));
  }

  public transaction<T>(collections: string[], run: (tx: DBTransaction) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      // Writes go to a copy that replaces the originals only on success.
      const staged: Collections = new Map(
        collections.map((name) => [name, new Map(this.collections.get(name))]),
      );
      const result = await scopeTransaction(memoryOperations(staged), collections, run);
      for (const [name, bucket] of staged) {
        this.collections.set(name, bucket);
      }
      return result;
    });
  }

  public close(): Promise<void> {
    return this.exclusive(async () => this.collections.clear());
  }
}
