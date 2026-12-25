import { OffloadEvent, WorkerRequest } from './core/protocol';
import { createTransport } from './transport';

class FakeWorker extends EventTarget {
  static last: FakeWorker;
  readonly posted: unknown[] = [];
  readonly terminate = vi.fn();

  constructor() {
    super();
    FakeWorker.last = this;
  }

  postMessage(message: unknown) {
    this.posted.push(message);
  }
}

const request: WorkerRequest = {
  url: 'https://api.test/items',
  method: 'GET',
  headers: {},
  credentials: 'same-origin',
  responseType: 'json',
  cacheKey: 'GET https://api.test/items',
  ttl: null,
};

describe('WorkerTransport', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[1]')),
    );
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('runs pending and later requests on the main thread when the worker fails to load', async () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });
    const pending: OffloadEvent[] = [];
    transport.send(request, (e) => pending.push(e));

    FakeWorker.last.dispatchEvent(new Event('error'));
    const later: OffloadEvent[] = [];
    transport.send(request, (e) => later.push(e));

    const fresh = [{ type: 'FRESH_DATA', payload: [1] }];
    await vi.waitFor(() => expect(later).toEqual(fresh));
    expect(pending).toEqual(fresh);
    expect(FakeWorker.last.terminate).toHaveBeenCalled();
    // A fresh call has nothing to clear: the fallback has no cache of its own.
    await expect(transport.clearCache()).resolves.toBeUndefined();
  });

  it('does not repeat a pending POST on the main thread when a running worker dies', async () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });
    const read: OffloadEvent[] = [];
    const write: OffloadEvent[] = [];
    transport.send(request, (e) => read.push(e));
    transport.send({ ...request, method: 'POST', body: '{}', cacheKey: null }, (e) =>
      write.push(e),
    );

    FakeWorker.last.dispatchEvent(Object.assign(new Event('message'), { data: { type: 'READY' } }));
    FakeWorker.last.dispatchEvent(new Event('error'));

    await vi.waitFor(() => expect(read).toEqual([{ type: 'FRESH_DATA', payload: [1] }]));
    expect(write).toEqual([
      { type: 'ERROR', error: { message: expect.stringContaining('may already have been sent') } },
    ]);
    // Only the GET went out again.
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('re-sends a pending POST when the worker never started, e.g. blocked by CSP', async () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });
    const write: OffloadEvent[] = [];
    transport.send({ ...request, method: 'POST', body: '{}', cacheKey: null }, (e) =>
      write.push(e),
    );

    // No READY first: the script never ran, so the POST cannot have reached the network.
    FakeWorker.last.dispatchEvent(new Event('error'));

    await vi.waitFor(() => expect(write).toEqual([{ type: 'FRESH_DATA', payload: [1] }]));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a pending clearCache() when the transport is destroyed', async () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });
    const cleared = transport.clearCache();

    transport.destroy();

    await expect(cleared).rejects.toThrow(/destroyed/);
  });

  it('delivers a CLEARED reply to the caller that asked for it', async () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });
    const cleared = transport.clearCache();

    const clear = FakeWorker.last.posted.at(-1) as { id: number };
    FakeWorker.last.dispatchEvent(
      Object.assign(new Event('message'), { data: { type: 'CLEARED', id: clear.id } }),
    );

    await expect(cleared).resolves.toBeUndefined();
  });

  it('recovers on the main thread when a worker reply cannot be deserialized', async () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });
    const events: OffloadEvent[] = [];
    transport.send(request, (e) => events.push(e));

    FakeWorker.last.dispatchEvent(new Event('messageerror'));

    await vi.waitFor(() => expect(events).toEqual([{ type: 'FRESH_DATA', payload: [1] }]));
  });

  it('posts an exact key and a prefix as INVALIDATE messages', () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });

    void transport.invalidate({ key: 'GET https://api.test/items' });
    void transport.invalidate({ prefix: 'GET https://api.test/' });

    expect(FakeWorker.last.posted.slice(1)).toEqual([
      { type: 'INVALIDATE', id: 1, key: 'GET https://api.test/items' },
      { type: 'INVALIDATE', id: 2, prefix: 'GET https://api.test/' },
    ]);
  });

  it('reports a cache operation the dying worker never ran', async () => {
    const transport = createTransport({ dbName: 'db', maxEntries: 0 });
    const cleared = transport.clearCache();
    const invalidated = transport.invalidate({ prefix: 'GET /api/' });

    FakeWorker.last.dispatchEvent(new Event('error'));

    // The entries are still in IndexedDB, so neither call may claim to have succeeded.
    await expect(cleared).rejects.toThrow(/stopped before the cache operation ran/);
    await expect(invalidated).rejects.toThrow(/stopped before the cache operation ran/);
  });
});
