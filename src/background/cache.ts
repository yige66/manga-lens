import type { ProviderResult } from "../shared/contracts.js";

export interface TranslationCache {
  get(key: string): Promise<ProviderResult | undefined>;
  set(key: string, value: ProviderResult): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryTranslationCache implements TranslationCache {
  private readonly values = new Map<string, ProviderResult>();
  async get(key: string): Promise<ProviderResult | undefined> { return clone(this.values.get(key)); }
  async set(key: string, value: ProviderResult): Promise<void> { this.values.set(key, clone(value)!); }
  async delete(key: string): Promise<void> { this.values.delete(key); }
  async clear(): Promise<void> { this.values.clear(); }
}

export class IndexedDbTranslationCache implements TranslationCache {
  private readonly databaseName: string;
  private readonly storeName = "translations";
  private database?: Promise<IDBDatabase>;

  constructor(databaseName = "manga-lens") { this.databaseName = databaseName; }

  async get(key: string): Promise<ProviderResult | undefined> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(this.storeName, "readonly").objectStore(this.storeName).get(key);
      request.onsuccess = () => resolve(clone(request.result?.value));
      request.onerror = () => reject(request.error ?? new Error("IndexedDB read failed"));
    });
  }

  async set(key: string, value: ProviderResult): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const request = db.transaction(this.storeName, "readwrite").objectStore(this.storeName).put({ key, value: clone(value) });
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error("IndexedDB write failed"));
    });
  }

  async delete(key: string): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const request = db.transaction(this.storeName, "readwrite").objectStore(this.storeName).delete(key);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error("IndexedDB delete failed"));
    });
  }

  async clear(): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const request = db.transaction(this.storeName, "readwrite").objectStore(this.storeName).clear();
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error("IndexedDB clear failed"));
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.database) return this.database;
    if (typeof indexedDB === "undefined") throw new Error("IndexedDB unavailable");
    this.database = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.databaseName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(this.storeName, { keyPath: "key" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
    });
    return this.database;
  }
}

export function createTranslationCache(): TranslationCache {
  return typeof indexedDB === "undefined" ? new MemoryTranslationCache() : new IndexedDbTranslationCache();
}

function clone<T>(value: T | undefined): T | undefined {
  if (value === undefined) return undefined;
  return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value)) as T;
}
