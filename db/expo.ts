import { isAppError } from "../base/errs/errs.ts";
import type { CollectionDB, DBRecord, DBTransaction, ListOptions } from "./db.ts";
import {
  createSerialQueue,
  dbError,
  normalizeLimit,
  type SerialQueue,
  scopeTransaction,
} from "./internal.ts";

export interface CollectionDBOptions {
  name: string;
}

interface SqliteRow {
  key: string;
  value: string;
}

interface SqliteHandle {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params: (string | number | null)[]): Promise<unknown>;
  getAllAsync<T>(sql: string, params: (string | number | null)[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, params: (string | number | null)[]): Promise<T | null>;
  closeAsync?(): Promise<void>;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kit_store (
  collection TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (collection, key)
);
`;

// expo-sqlite shares one native connection per database name, so instances must share the queue too:
// a statement issued while another one has a transaction open would join it.
const queues = new Map<string, SerialQueue>();

function queueFor(name: string): SerialQueue {
  let queue = queues.get(name);
  if (!queue) {
    queue = createSerialQueue();
    queues.set(name, queue);
  }
  return queue;
}

async function wrapFailure<T>(message: string, task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (cause) {
    throw isAppError(cause) ? cause : dbError(message, cause);
  }
}

function sqlOperations(db: SqliteHandle): DBTransaction {
  return {
    get<T>(collection: string, key: string): Promise<T | null> {
      return wrapFailure("failed to read record", async () => {
        const row = await db.getFirstAsync<SqliteRow>(
          "SELECT key, value FROM kit_store WHERE collection = ? AND key = ?",
          [collection, key],
        );
        return row ? (JSON.parse(row.value) as T) : null;
      });
    },
    put<T>(collection: string, key: string, value: T): Promise<void> {
      return wrapFailure("failed to write record", async () => {
        await db.runAsync(
          "INSERT OR REPLACE INTO kit_store (collection, key, value) VALUES (?, ?, ?)",
          [collection, key, JSON.stringify(value)],
        );
      });
    },
    delete(collection: string, key: string): Promise<void> {
      return wrapFailure("failed to delete record", async () => {
        await db.runAsync("DELETE FROM kit_store WHERE collection = ? AND key = ?", [
          collection,
          key,
        ]);
      });
    },
    list<T>(collection: string, options?: ListOptions): Promise<DBRecord<T>[]> {
      return wrapFailure("failed to list records", async () => {
        const limit = normalizeLimit(options?.limit);
        const sql = "SELECT key, value FROM kit_store WHERE collection = ? ORDER BY key ASC";
        const rows = await db.getAllAsync<SqliteRow>(
          limit === undefined ? sql : `${sql} LIMIT ?`,
          limit === undefined ? [collection] : [collection, limit],
        );
        return rows.map((row) => ({ key: row.key, value: JSON.parse(row.value) as T }));
      });
    },
    count(collection: string): Promise<number> {
      return wrapFailure("failed to count records", async () => {
        const row = await db.getFirstAsync<{ total: number }>(
          "SELECT COUNT(*) AS total FROM kit_store WHERE collection = ?",
          [collection],
        );
        return row?.total ?? 0;
      });
    },
    clear(collection: string): Promise<void> {
      return wrapFailure("failed to clear collection", async () => {
        await db.runAsync("DELETE FROM kit_store WHERE collection = ?", [collection]);
      });
    },
  };
}

/**
 * Native CollectionDB with lazy opening and retry on open failure. Every operation goes through one
 * queue per database, so transactions never interleave with other statements.
 */
export function createCollectionDB(options: CollectionDBOptions): CollectionDB {
  let opened: Promise<SqliteHandle> | undefined;
  const exclusive = queueFor(options.name);

  const getDB = (): Promise<SqliteHandle> => {
    opened ??= import("expo-sqlite")
      .then(({ openDatabaseAsync }) => openDatabaseAsync(options.name) as Promise<SqliteHandle>)
      .then(async (db) => {
        await db.execAsync(SCHEMA_SQL);
        return db;
      })
      .catch((err: unknown) => {
        opened = undefined;
        throw dbError("failed to open database", err);
      });
    return opened;
  };

  const single = <T>(task: (operations: DBTransaction) => Promise<T>): Promise<T> =>
    exclusive(async () => task(sqlOperations(await getDB())));

  return {
    get: <T>(collection: string, key: string) => single((db) => db.get<T>(collection, key)),
    put: (collection, key, value) => single((db) => db.put(collection, key, value)),
    delete: (collection, key) => single((db) => db.delete(collection, key)),
    list: <T>(collection: string, listOptions?: ListOptions) =>
      single((db) => db.list<T>(collection, listOptions)),
    count: (collection) => single((db) => db.count(collection)),
    clear: (collection) => single((db) => db.clear(collection)),
    transaction<T>(collections: string[], run: (tx: DBTransaction) => Promise<T>): Promise<T> {
      return exclusive(async () => {
        const db = await getDB();
        await wrapFailure("failed to start transaction", () => db.execAsync("BEGIN IMMEDIATE"));
        try {
          const result = await scopeTransaction(sqlOperations(db), collections, run);
          await wrapFailure("failed to commit transaction", () => db.execAsync("COMMIT"));
          return result;
        } catch (err) {
          // The original failure matters more than a rollback of an already closed transaction.
          await db.execAsync("ROLLBACK").catch(() => undefined);
          throw err;
        }
      });
    },
    close(): Promise<void> {
      return exclusive(async () => {
        if (!opened) {
          return;
        }
        const db = await opened;
        opened = undefined;
        await db.closeAsync?.();
      });
    },
  };
}
