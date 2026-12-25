import { DBSchema, IDBPDatabase, openDB } from 'idb';
import { CacheEntry, ResponseCache } from '../core/execute-request';

/**
 * Bump when the stored shape changes. The upgrade wipes all stores, which is acceptable
 * because everything in here can be re-fetched.
 */
const DB_VERSION = 1;
const STORE = 'entries';

interface OffloadCacheSchema extends DBSchema {
  entries: { key: string; value: CacheEntry; indexes: { storedAt: number } };
}

/** Opens the cache, or resolves to `null` when IndexedDB is unavailable (e.g. some private modes). */
export async function openIdbCache(
  dbName: string,
  maxEntries: number,
): Promise<ResponseCache | null> {
  try {
    const db = await openDB<OffloadCacheSchema>(dbName, DB_VERSION, {
      upgrade(db) {
        for (const name of Array.from(db.objectStoreNames)) {
          db.deleteObjectStore(name);
        }
        db.createObjectStore(STORE, { keyPath: 'key' }).createIndex('storedAt', 'storedAt');
      },
      blocking() {
        // A newer version was opened in another tab; close so its upgrade isn't blocked.
        db.close();
      },
    });
    return new IdbCache(db, maxEntries);
  } catch {
    return null;
  }
}

export class IdbCache implements ResponseCache {
  private clearedAt = 0;

  constructor(
    private readonly db: IDBPDatabase<OffloadCacheSchema>,
    private readonly maxEntries: number,
  ) {}

  get(key: string): Promise<CacheEntry | undefined> {
    return this.db.get(STORE, key);
  }

  async put(entry: CacheEntry): Promise<void> {
    // Fetched by a request that started before the last clear(), e.g. one in flight at logout.
    if (entry.storedAt <= this.clearedAt) return;
    const tx = this.db.transaction(STORE, 'readwrite');
    await tx.store.put(entry);
    if (this.maxEntries > 0) {
      let excess = (await tx.store.count()) - this.maxEntries;
      let cursor = await tx.store.index('storedAt').openCursor();
      while (cursor && excess > 0) {
        // `storedAt` is when the request started, so the entry just written is not necessarily
        // the newest one in the index. Skipping it keeps a write from evicting itself.
        if (cursor.value.key !== entry.key) {
          await cursor.delete();
          excess--;
        }
        cursor = await cursor.continue();
      }
    }
    await tx.done;
  }

  delete(key: string): Promise<void> {
    return this.db.delete(STORE, key);
  }

  clear(): Promise<void> {
    this.clearedAt = Date.now();
    return this.db.clear(STORE);
  }
}
