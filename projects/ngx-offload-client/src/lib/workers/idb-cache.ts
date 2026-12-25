import { DBSchema, IDBPDatabase, openDB } from 'idb';
import { CacheEntry, ResponseCache } from '../core/execute-request';
import { invalidationCovers, InvalidateTarget } from '../core/protocol';

/**
 * Bump when the stored shape changes. The upgrade wipes all stores, which is acceptable
 * because everything in here can be re-fetched.
 */
const DB_VERSION = 1;
const STORE = 'entries';

/**
 * How many invalidated targets to remember. One timestamp is enough for `clear()`, which covers
 * every key at once, but `invalidate()` needs one per target. The oldest record is dropped first:
 * it is the one least likely to still have a request in flight behind it.
 */
const REMEMBERED_INVALIDATIONS = 100;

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
  /** When each invalidated key, and each invalidated prefix, was last asked to go away. */
  private readonly invalidatedKeys = new Map<string, number>();
  private readonly invalidatedPrefixes = new Map<string, number>();

  constructor(
    private readonly db: IDBPDatabase<OffloadCacheSchema>,
    private readonly maxEntries: number,
  ) {}

  get(key: string): Promise<CacheEntry | undefined> {
    return this.db.get(STORE, key);
  }

  async put(entry: CacheEntry): Promise<void> {
    if (this.isStale(entry)) return;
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

  invalidate(target: InvalidateTarget): Promise<void> {
    if ('key' in target) {
      this.remember(this.invalidatedKeys, target.key);
      return this.delete(target.key);
    }
    this.remember(this.invalidatedPrefixes, target.prefix);
    return this.deletePrefix(target.prefix);
  }

  clear(): Promise<void> {
    // Covers every key, so the per-target records have nothing left to say.
    this.clearedAt = Date.now();
    this.invalidatedKeys.clear();
    this.invalidatedPrefixes.clear();
    return this.db.clear(STORE);
  }

  private async deletePrefix(prefix: string): Promise<void> {
    // `\uffff` is above every character a key can continue with, so the range covers exactly the
    // keys that start with `prefix`.
    const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
    const tx = this.db.transaction(STORE, 'readwrite');
    let cursor = await tx.store.openCursor(range);
    while (cursor) {
      await cursor.delete();
      cursor = await cursor.continue();
    }
    await tx.done;
  }

  /**
   * Whether this response was fetched by a request that started before the cache, or this entry,
   * was emptied — one in flight at logout, or at an invalidation after a mutation. Writing it
   * would put back exactly what was just taken away, and serve it to the next reader.
   */
  private isStale(entry: CacheEntry): boolean {
    if (entry.storedAt <= this.clearedAt) return true;
    const invalidatedAt = this.invalidatedKeys.get(entry.key);
    if (invalidatedAt !== undefined && entry.storedAt <= invalidatedAt) return true;
    for (const [prefix, at] of this.invalidatedPrefixes) {
      if (entry.storedAt <= at && invalidationCovers({ prefix }, entry.key)) return true;
    }
    return false;
  }

  private remember(records: Map<string, number>, target: string): void {
    // Re-inserted so the map stays in order of when each target was last invalidated.
    records.delete(target);
    records.set(target, Date.now());
    if (records.size > REMEMBERED_INVALIDATIONS) {
      records.delete(records.keys().next().value!);
    }
  }
}
