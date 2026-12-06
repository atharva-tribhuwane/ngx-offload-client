import { IdbCache } from './idb-cache';

describe('IdbCache', () => {
  it('ignores responses from requests that started before clear()', async () => {
    const tx = { store: { put: vi.fn(async () => 'k') }, done: Promise.resolve() };
    const db = { clear: vi.fn(async () => {}), transaction: vi.fn(() => tx) };
    const cache = new IdbCache(db as never, 0);

    const startedBeforeClear = Date.now() - 1;
    await cache.clear();
    await cache.put({ key: 'k', text: 'previous user', storedAt: startedBeforeClear });
    expect(tx.store.put).not.toHaveBeenCalled();

    await cache.put({ key: 'k', text: 'next user', storedAt: Date.now() + 1 });
    expect(tx.store.put).toHaveBeenCalledTimes(1);
  });
});
