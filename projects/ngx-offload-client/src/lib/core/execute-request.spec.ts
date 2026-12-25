import { CacheEntry, executeRequest, ResponseCache } from './execute-request';
import { InvalidateTarget, OffloadEvent, WorkerRequest } from './protocol';

class MemoryCache implements ResponseCache {
  readonly entries = new Map<string, CacheEntry>();
  get = vi.fn(async (key: string) => this.entries.get(key));
  put = vi.fn(async (entry: CacheEntry) => void this.entries.set(entry.key, entry));
  delete = vi.fn(async (key: string) => void this.entries.delete(key));
  invalidate = vi.fn(async (target: InvalidateTarget) => {
    for (const key of [...this.entries.keys()]) {
      if ('key' in target ? key === target.key : key.startsWith(target.prefix)) {
        this.entries.delete(key);
      }
    }
  });
  clear = vi.fn(async () => this.entries.clear());
}

function request(overrides: Partial<WorkerRequest> = {}): WorkerRequest {
  return {
    url: 'https://api.test/items',
    method: 'GET',
    headers: {},
    credentials: 'same-origin',
    responseType: 'json',
    cacheKey: 'GET https://api.test/items',
    ttl: null,
    ...overrides,
  };
}

async function run(req: WorkerRequest, cache: ResponseCache | null, signal?: AbortSignal) {
  const events: OffloadEvent[] = [];
  await executeRequest(req, cache, signal ?? new AbortController().signal, (e) => events.push(e));
  return events;
}

const retry = (overrides: Partial<WorkerRequest['retry'] & object> = {}) => ({
  attempts: 2,
  delay: 100,
  maxDelay: 10_000,
  statuses: [500, 503],
  ...overrides,
});

describe('executeRequest', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('[1,2,3]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('delivers parsed network data when there is no cache', async () => {
    expect(await run(request(), null)).toEqual([{ type: 'FRESH_DATA', payload: [1, 2, 3] }]);
  });

  it('delivers cached data first, then fresh data, and updates the cache', async () => {
    const cache = new MemoryCache();
    cache.entries.set('GET https://api.test/items', {
      key: 'GET https://api.test/items',
      text: '[1]',
      storedAt: 5,
    });

    expect(await run(request(), cache)).toEqual([
      { type: 'CACHE_HIT', payload: [1], storedAt: 5 },
      { type: 'FRESH_DATA', payload: [1, 2, 3] },
    ]);
    expect(cache.entries.get('GET https://api.test/items')?.text).toBe('[1,2,3]');
  });

  it('reports NOT_MODIFIED when the network matches the cache', async () => {
    const cache = new MemoryCache();
    cache.entries.set('k', { key: 'k', text: '[1,2,3]', storedAt: 5 });

    const events = await run(request({ cacheKey: 'k' }), cache);
    expect(events.map((e) => e.type)).toEqual(['CACHE_HIT', 'NOT_MODIFIED']);
  });

  it('delivers falsy cached values', async () => {
    const cache = new MemoryCache();
    cache.entries.set('k', { key: 'k', text: '0', storedAt: 5 });

    const events = await run(request({ cacheKey: 'k' }), cache);
    expect(events[0]).toEqual({ type: 'CACHE_HIT', payload: 0, storedAt: 5 });
  });

  it('skips an expired cache entry without deleting it', async () => {
    const cache = new MemoryCache();
    cache.entries.set('k', { key: 'k', text: '[1]', storedAt: Date.now() - 10_000 });

    const events = await run(request({ cacheKey: 'k', ttl: 1_000 }), cache);
    expect(events.map((e) => e.type)).toEqual(['FRESH_DATA']);
    // `ttl` is per request, so another reader with a longer one may still want this entry.
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('leaves an entry a short-ttl reader skipped readable by a long-ttl one', async () => {
    const cache = new MemoryCache();
    cache.entries.set('k', { key: 'k', text: '[1]', storedAt: Date.now() - 10_000 });
    fetchMock.mockRejectedValue(new Error('offline'));

    const short = await run(request({ cacheKey: 'k', ttl: 1_000 }), cache);
    const long = await run(request({ cacheKey: 'k', ttl: 60_000 }), cache);

    expect(short.map((e) => e.type)).toEqual(['ERROR']);
    expect(long.map((e) => e.type)).toEqual(['CACHE_HIT', 'ERROR']);
  });

  it('keeps an entry that is exactly at the ttl boundary', async () => {
    const cache = new MemoryCache();
    vi.spyOn(Date, 'now').mockReturnValue(11_000);
    cache.entries.set('k', { key: 'k', text: '[1]', storedAt: 10_000 });

    const events = await run(request({ cacheKey: 'k', ttl: 1_000 }), cache);
    expect(events.map((e) => e.type)).toEqual(['CACHE_HIT', 'FRESH_DATA']);
    expect(cache.delete).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('drops corrupt cache entries and still fetches', async () => {
    const cache = new MemoryCache();
    cache.entries.set('k', { key: 'k', text: '{not json', storedAt: 5 });

    const events = await run(request({ cacheKey: 'k' }), cache);
    expect(cache.delete).toHaveBeenCalledWith('k');
    expect(events.map((e) => e.type)).toEqual(['FRESH_DATA']);
  });

  it('still fetches when the cache cannot be read', async () => {
    const cache = new MemoryCache();
    cache.get.mockRejectedValue(new Error('IndexedDB unavailable'));

    expect((await run(request(), cache)).map((e) => e.type)).toEqual(['FRESH_DATA']);
  });

  it('delivers fresh data even if the cache write fails', async () => {
    const cache = new MemoryCache();
    cache.put.mockRejectedValue(new Error('QuotaExceededError'));

    expect((await run(request(), cache)).map((e) => e.type)).toEqual(['FRESH_DATA']);
  });

  it('reports HTTP errors with status and body, without caching', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 404, statusText: 'Not Found' }));
    const cache = new MemoryCache();

    expect(await run(request(), cache)).toEqual([
      {
        type: 'ERROR',
        error: {
          message: 'HTTP 404 Not Found',
          status: 404,
          statusText: 'Not Found',
          body: 'nope',
        },
      },
    ]);
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('reports network and parse failures', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await run(request(), null)).toEqual([
      { type: 'ERROR', error: { message: 'Failed to fetch' } },
    ]);

    fetchMock.mockResolvedValueOnce(new Response('<html>'));
    expect((await run(request(), null))[0].type).toBe('ERROR');
  });

  it('aborts a request that outruns its timeout', async () => {
    vi.useFakeTimers();
    let aborted: AbortSignal | undefined;
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          aborted = init.signal!;
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );

    const events: OffloadEvent[] = [];
    const done = executeRequest(
      request({ timeout: 2_000 }),
      null,
      new AbortController().signal,
      (e) => events.push(e),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await done;

    expect(aborted?.aborted).toBe(true);
    expect(events).toEqual([
      { type: 'ERROR', error: { message: 'Request timed out after 2000 ms' } },
    ]);
    vi.useRealTimers();
  });

  it('leaves the timer off when no timeout is set', async () => {
    const timer = vi.spyOn(globalThis, 'setTimeout');
    await run(request(), null);
    expect(timer).not.toHaveBeenCalled();
    timer.mockRestore();
  });

  it('keeps a caller abort distinguishable from a timeout', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });

    expect(await run(request({ timeout: 10_000 }), null, controller.signal)).toEqual([]);
  });

  it('emits nothing once aborted', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });

    expect(await run(request(), null, controller.signal)).toEqual([]);
  });

  it('parses an empty JSON body as null and supports text responses', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await run(request(), null)).toEqual([{ type: 'FRESH_DATA', payload: null }]);

    fetchMock.mockResolvedValueOnce(new Response('hello'));
    expect(await run(request({ responseType: 'text' }), null)).toEqual([
      { type: 'FRESH_DATA', payload: 'hello' },
    ]);
  });

  it('JSON-encodes object bodies and passes strings through', async () => {
    await run(request({ method: 'POST', body: { a: 1 } }), null);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      body: '{"a":1}',
      headers: { 'Content-Type': 'application/json' },
    });

    await run(request({ method: 'POST', body: 'raw', headers: { 'x-a': '1' } }), null);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ body: 'raw', headers: { 'x-a': '1' } });
  });

  it('sends form bodies as-is and lets fetch pick the content type', async () => {
    const params = new URLSearchParams({ grant_type: 'refresh_token' });
    await run(request({ method: 'POST', body: params }), null);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ body: params, headers: {} });

    const form = new FormData();
    form.append('file', 'contents');
    await run(request({ method: 'POST', body: form }), null);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ body: form, headers: {} });
  });

  describe('retry', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    async function runWithTimers(req: WorkerRequest) {
      const events: OffloadEvent[] = [];
      const done = executeRequest(req, null, new AbortController().signal, (e) => events.push(e));
      await vi.runAllTimersAsync();
      await done;
      return events;
    }

    // Reads the delays off the fake clock. Spying on setTimeout here would save the fake one, and
    // vitest restores every spy when the file ends, leaving later files with timers that never fire.
    function retryDelays(respond: () => Promise<Response>) {
      const times: number[] = [];
      fetchMock.mockImplementation(() => {
        times.push(Date.now());
        return respond();
      });
      return () => times.slice(1).map((time, i) => time - times[i]);
    }

    it('retries a network failure and delivers the eventual success', async () => {
      fetchMock
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce(new Response('[1]'));

      expect(await runWithTimers(request({ retry: retry() }))).toEqual([
        { type: 'FRESH_DATA', payload: [1] },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('backs off exponentially, capped at maxDelay', async () => {
      const delays = retryDelays(() => Promise.reject(new TypeError('Failed to fetch')));

      await runWithTimers(request({ retry: retry({ attempts: 4, delay: 100, maxDelay: 250 }) }));

      expect(delays()).toEqual([100, 200, 250, 250]);
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('gives up after the last attempt and reports the final failure', async () => {
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

      expect(await runWithTimers(request({ retry: retry({ attempts: 1 }) }))).toEqual([
        { type: 'ERROR', error: { message: 'Failed to fetch' } },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('retries only the configured statuses', async () => {
      fetchMock.mockResolvedValue(new Response('busy', { status: 503 }));
      await runWithTimers(request({ retry: retry({ attempts: 1 }) }));
      expect(fetchMock).toHaveBeenCalledTimes(2);

      fetchMock.mockClear().mockResolvedValue(new Response('gone', { status: 404 }));
      await runWithTimers(request({ retry: retry({ attempts: 1 }) }));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('honours Retry-After, in seconds and as a date', async () => {
      const slowDown = (retryAfter: string) =>
        retryDelays(
          async () =>
            new Response('slow down', { status: 503, headers: { 'Retry-After': retryAfter } }),
        );

      let delays = slowDown('2');
      await runWithTimers(request({ retry: retry({ attempts: 1, delay: 100 }) }));
      expect(delays()).toEqual([2_000]);

      delays = slowDown(new Date(Date.now() + 3_000).toUTCString());
      await runWithTimers(request({ retry: retry({ attempts: 1, delay: 100 }) }));
      expect(delays()[0]).toBeGreaterThan(2_000);
    });

    it('stops retrying as soon as the caller aborts', async () => {
      const controller = new AbortController();
      fetchMock.mockImplementation(async () => {
        controller.abort();
        throw new TypeError('Failed to fetch');
      });

      const events: OffloadEvent[] = [];
      const done = executeRequest(request({ retry: retry() }), null, controller.signal, (e) =>
        events.push(e),
      );
      await vi.runAllTimersAsync();
      await done;

      expect(events).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('cacheMode', () => {
    function seeded() {
      const cache = new MemoryCache();
      cache.entries.set('k', { key: 'k', text: '[1]', storedAt: 5 });
      return cache;
    }

    it('reload skips the cached copy but still stores the response', async () => {
      const cache = seeded();

      const events = await run(request({ cacheKey: 'k', cacheMode: 'reload' }), cache);

      expect(events).toEqual([{ type: 'FRESH_DATA', payload: [1, 2, 3] }]);
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.entries.get('k')?.text).toBe('[1,2,3]');
    });

    it('no-store neither reads nor writes the cache', async () => {
      const cache = seeded();

      const events = await run(request({ cacheKey: 'k', cacheMode: 'no-store' }), cache);

      expect(events).toEqual([{ type: 'FRESH_DATA', payload: [1, 2, 3] }]);
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.put).not.toHaveBeenCalled();
      expect(cache.entries.get('k')?.text).toBe('[1]');
    });

    it('only-if-cached serves the cached copy and never fetches', async () => {
      const events = await run(request({ cacheKey: 'k', cacheMode: 'only-if-cached' }), seeded());

      expect(events).toEqual([{ type: 'CACHE_ONLY', payload: [1], storedAt: 5 }]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('only-if-cached reports a miss as 504 instead of fetching', async () => {
      const events = await run(
        request({ cacheKey: 'missing', cacheMode: 'only-if-cached' }),
        new MemoryCache(),
      );

      expect(events).toEqual([
        { type: 'ERROR', error: { message: 'No cached response for this request', status: 504 } },
      ]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('only-if-cached treats an expired entry as a miss', async () => {
      const cache = new MemoryCache();
      cache.entries.set('k', { key: 'k', text: '[1]', storedAt: Date.now() - 10_000 });

      const events = await run(
        request({ cacheKey: 'k', cacheMode: 'only-if-cached', ttl: 1_000 }),
        cache,
      );

      expect(events.map((e) => e.type)).toEqual(['ERROR']);
      // Still a miss for this reader, but another reader's ttl may still cover it.
      expect(cache.entries.has('k')).toBe(true);
    });
  });
});
