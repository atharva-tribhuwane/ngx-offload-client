import { IdbCache } from './idb-cache';
import type { CacheEntry } from '../core/execute-request';

/** Minimal stand-in for the `idb` transaction API used by `IdbCache`. */
function fakeDb(entries: CacheEntry[] = []) {
  const rows = new Map(entries.map((entry) => [entry.key, entry]));
  const byStoredAt = () => [...rows.values()].sort((a, b) => a.storedAt - b.storedAt);

  const openCursor = async () => {
    const ordered = byStoredAt();
    let index = -1;
    const cursor = {
      get value() {
        return ordered[index];
      },
      async delete() {
        rows.delete(ordered[index].key);
      },
      async continue() {
        return ++index < ordered.length ? cursor : undefined;
      },
    };
    return cursor.continue();
  };

  /** Walks the store in key order, honouring an `IDBKeyRange` when one is given. */
  const openKeyRangeCursor = async (range?: { lower: string; upper: string }) => {
    const ordered = [...rows.keys()]
      .sort()
      .filter((key) => !range || (key >= range.lower && key <= range.upper));
    let index = -1;
    const cursor = {
      async delete() {
        rows.delete(ordered[index]);
      },
      async continue() {
        return ++index < ordered.length ? cursor : undefined;
      },
    };
    return cursor.continue();
  };

  const store = {
    put: vi.fn(async (entry: CacheEntry) => rows.set(entry.key, entry)),
    count: async () => rows.size,
    index: () => ({ openCursor }),
    openCursor: openKeyRangeCursor,
  };

  return {
    rows,
    db: {
      clear: vi.fn(async () => rows.clear()),
      delete: vi.fn(async (_store: string, key: string) => void rows.delete(key)),
      transaction: vi.fn(() => ({ store, done: Promise.resolve() })),
    },
    store,
  };
}

const entry = (key: string, storedAt: number): CacheEntry => ({ key, text: key, storedAt });

beforeAll(() => {
  // jsdom has no IndexedDB, so `IdbCache` has no IDBKeyRange to build its prefix range from.
  if (typeof IDBKeyRange === 'undefined') {
    vi.stubGlobal('IDBKeyRange', { bound: (lower: string, upper: string) => ({ lower, upper }) });
  }
});

describe('IdbCache', () => {
  it('ignores responses from requests that started before clear()', async () => {
    const { db, store } = fakeDb();
    const cache = new IdbCache(db as never, 0);

    const startedBeforeClear = Date.now() - 1;
    await cache.clear();
    await cache.put({ key: 'k', text: 'previous user', storedAt: startedBeforeClear });
    expect(store.put).not.toHaveBeenCalled();

    await cache.put({ key: 'k', text: 'next user', storedAt: Date.now() + 1 });
    expect(store.put).toHaveBeenCalledTimes(1);
  });

  it('evicts the oldest entries once the limit is exceeded', async () => {
    const { db, rows } = fakeDb([entry('a', 10), entry('b', 20), entry('c', 30)]);
    const cache = new IdbCache(db as never, 3);

    await cache.put(entry('d', 40));

    expect([...rows.keys()]).toEqual(['b', 'c', 'd']);
  });

  it('does not evict the entry it just wrote, even when it is the oldest', async () => {
    const { db, rows } = fakeDb([entry('a', 20), entry('b', 30), entry('c', 40)]);
    const cache = new IdbCache(db as never, 3);

    // `storedAt` is the request's start time, so a slow response can be the oldest entry.
    await cache.put(entry('slow', 10));

    expect([...rows.keys()].sort()).toEqual(['b', 'c', 'slow']);
  });

  it('deletes every entry under a key prefix', async () => {
    const { db, rows } = fakeDb([
      entry('GET /api/users', 10),
      entry('GET /api/users/7', 20),
      entry('GET /api/users?page=2', 30),
      entry('GET /api/userstats', 40),
      entry('GET /api/orders', 50),
    ]);
    const cache = new IdbCache(db as never, 0);

    await cache.invalidate({ prefix: 'GET /api/users' });

    // `userstats` also starts with the prefix: a prefix is a string prefix, not a path segment.
    expect([...rows.keys()]).toEqual(['GET /api/orders']);
  });

  it('ignores a response fetched before the entry it writes was invalidated', async () => {
    const { db, store } = fakeDb();
    const cache = new IdbCache(db as never, 0);

    const startedBeforeInvalidate = Date.now() - 1;
    await cache.invalidate({ key: 'GET /api/users/7' });
    await cache.put({ key: 'GET /api/users/7', text: 'stale', storedAt: startedBeforeInvalidate });
    expect(store.put).not.toHaveBeenCalled();

    // An unrelated key, and a later request for the same one, are untouched.
    await cache.put({ key: 'GET /api/orders', text: 'other', storedAt: startedBeforeInvalidate });
    await cache.put({ key: 'GET /api/users/7', text: 'fresh', storedAt: Date.now() + 1 });
    expect(store.put).toHaveBeenCalledTimes(2);
  });

  it('ignores a response fetched before its prefix was invalidated', async () => {
    const { db, store } = fakeDb();
    const cache = new IdbCache(db as never, 0);

    const startedBeforeInvalidate = Date.now() - 1;
    await cache.invalidate({ prefix: 'GET /api/users' });
    await cache.put({
      key: 'GET /api/users?page=2',
      text: 'stale',
      storedAt: startedBeforeInvalidate,
    });
    expect(store.put).not.toHaveBeenCalled();

    await cache.put({ key: 'GET /api/orders', text: 'other', storedAt: startedBeforeInvalidate });
    expect(store.put).toHaveBeenCalledTimes(1);
  });

  it('forgets invalidated targets once the whole cache is cleared', async () => {
    const { db, store } = fakeDb();
    const cache = new IdbCache(db as never, 0);

    await cache.invalidate({ key: 'k' });
    await cache.clear();
    await cache.put({ key: 'k', text: 'after the clear', storedAt: Date.now() + 1 });

    expect(store.put).toHaveBeenCalledTimes(1);
  });

  it('leaves everything alone when no key matches', async () => {
    const { db, rows } = fakeDb([entry('GET /api/orders', 10)]);
    const cache = new IdbCache(db as never, 0);

    await cache.invalidate({ prefix: 'GET /api/users' });

    expect([...rows.keys()]).toEqual(['GET /api/orders']);
  });
});
