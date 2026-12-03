// Package kv provides platform-agnostic, typed key-value contracts and an in-memory adapter.

export interface KVAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

export interface TypedKVOptions {
  adapter?: KVAdapter;
  prefix?: string;
}

export class MemoryKVAdapter implements KVAdapter {
  private readonly entries = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.entries.set(key, value);
  }

  public removeItem(key: string): void {
    this.entries.delete(key);
  }

  public clear(): void {
    this.entries.clear();
  }
}

export class TypedKV {
  private readonly adapter: KVAdapter;
  private readonly prefix: string;

  constructor(options?: TypedKVOptions) {
    this.adapter = options?.adapter ?? new MemoryKVAdapter();
    this.prefix = options?.prefix ? `${options.prefix}:` : "";
  }

  public get<T>(key: string, fallback: T): T;
  public get<T>(key: string): T | null;
  public get<T>(key: string, fallback?: T): T | null {
    const raw = this.adapter.getItem(this.buildKey(key));
    if (raw === null || raw === undefined) {
      return fallback !== undefined ? fallback : null;
    }

    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  }

  public set<T>(key: string, value: T): void {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    this.adapter.setItem(this.buildKey(key), serialized);
  }

  public remove(key: string): void {
    this.adapter.removeItem(this.buildKey(key));
  }

  public clear(): void {
    this.adapter.clear();
  }

  private buildKey(key: string): string {
    return `${this.prefix}${key}`;
  }
}

export const defaultKV = new TypedKV();
