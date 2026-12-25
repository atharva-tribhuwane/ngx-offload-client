import { dedupeKey, Emit, InflightRequests } from './inflight';
import { OffloadEvent, WorkerRequest } from './protocol';

function request(overrides: Partial<WorkerRequest> = {}): WorkerRequest {
  return {
    url: 'https://api.test/items',
    method: 'GET',
    headers: {},
    credentials: 'same-origin',
    responseType: 'json',
    cacheKey: null,
    ttl: null,
    ...overrides,
  };
}

describe('dedupeKey', () => {
  it('matches requests that must return the same thing', () => {
    expect(dedupeKey(request())).toBe(dedupeKey(request()));
    expect(dedupeKey(request({ headers: { a: '1', b: '2' } }))).toBe(
      dedupeKey(request({ headers: { b: '2', a: '1' } })),
    );
  });

  it('separates requests that may not', () => {
    expect(dedupeKey(request({ url: 'https://api.test/other' }))).not.toBe(dedupeKey(request()));
    expect(dedupeKey(request({ responseType: 'text' }))).not.toBe(dedupeKey(request()));
    expect(dedupeKey(request({ credentials: 'include' }))).not.toBe(dedupeKey(request()));
    expect(dedupeKey(request({ headers: { Authorization: 'Bearer a' } }))).not.toBe(
      dedupeKey(request({ headers: { Authorization: 'Bearer b' } })),
    );
  });

  it('separates requests whose cache handling differs', () => {
    // The group's creator decides what happens to the response, so these must never share one.
    expect(dedupeKey(request({ cacheMode: 'no-store' }))).not.toBe(dedupeKey(request()));
    expect(dedupeKey(request({ cacheMode: 'only-if-cached' }))).not.toBe(dedupeKey(request()));
    expect(dedupeKey(request({ cacheMode: 'reload' }))).not.toBe(dedupeKey(request()));
    expect(dedupeKey(request({ cacheKey: 'other' }))).not.toBe(dedupeKey(request()));
    expect(dedupeKey(request({ ttl: 1_000 }))).not.toBe(dedupeKey(request()));
    expect(dedupeKey(request({ timeout: 1_000 }))).not.toBe(dedupeKey(request()));
    expect(
      dedupeKey(request({ retry: { attempts: 1, delay: 1, maxDelay: 1, statuses: [] } })),
    ).not.toBe(dedupeKey(request()));
  });

  it('ignores the order keys were written in', () => {
    expect(dedupeKey({ ...request(), ttl: null, cacheMode: 'default' })).toBe(
      dedupeKey({ cacheMode: 'default', ...request(), ttl: null }),
    );
  });

  it('refuses to share anything that writes', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      expect(dedupeKey(request({ method }))).toBeNull();
    }
  });
});

describe('InflightRequests', () => {
  const fresh: OffloadEvent = { type: 'FRESH_DATA', payload: [1] };
  /** A shareable request that writes the cache entry `k`. */
  const shared = request({ cacheKey: 'k' });
  /** A request that is never shared, because it writes. */
  const unshareable = request({ method: 'POST' });

  function collect() {
    const events: OffloadEvent[] = [];
    const emit: Emit = (event) => events.push(event);
    return { events, emit };
  }

  it('runs one request for several listeners and fans out its events', async () => {
    const inflight = new InflightRequests();
    const run = vi.fn(async (_signal: AbortSignal, emit: Emit) => {
      await Promise.resolve();
      emit({ type: 'CACHE_HIT', payload: [0], storedAt: 1 });
      emit(fresh);
    });
    const first = collect();
    const second = collect();

    inflight.join(shared, run, first.emit);
    inflight.join(shared, run, second.emit);
    await vi.waitFor(() => expect(first.events).toHaveLength(2));

    expect(run).toHaveBeenCalledTimes(1);
    expect(second.events).toEqual(first.events);
    expect(inflight.size).toBe(0);
  });

  it('replays the cached copy to a listener that joins later', async () => {
    const inflight = new InflightRequests();
    const cached: OffloadEvent = { type: 'CACHE_HIT', payload: [0], storedAt: 1 };
    let deliver: Emit | undefined;
    const run = async (_signal: AbortSignal, emit: Emit) => {
      deliver = emit;
      await new Promise(() => {});
    };

    const first = collect();
    inflight.join(shared, run, first.emit);
    deliver!(cached);

    // Joins after the cache hit went out; the terminal NOT_MODIFIED carries no payload.
    const late = collect();
    inflight.join(shared, run, late.emit);
    deliver!({ type: 'NOT_MODIFIED' });

    expect(late.events).toEqual([cached, { type: 'NOT_MODIFIED' }]);
    expect(first.events).toEqual([cached, { type: 'NOT_MODIFIED' }]);
  });

  it('reports a run that throws instead of leaving listeners waiting', async () => {
    const inflight = new InflightRequests();
    const run = async () => {
      throw new Error('IndexedDB exploded');
    };
    const first = collect();
    const second = collect();

    inflight.join(shared, run, first.emit);
    inflight.join(shared, run, second.emit);
    await vi.waitFor(() => expect(first.events).toHaveLength(1));

    expect(first.events).toEqual([{ type: 'ERROR', error: { message: 'IndexedDB exploded' } }]);
    expect(inflight.size).toBe(0);
  });

  it('starts a new request once the previous one is done', async () => {
    const inflight = new InflightRequests();
    const run = vi.fn(async (_signal: AbortSignal, emit: Emit) => emit(fresh));

    inflight.join(shared, run, collect().emit);
    inflight.join(shared, run, collect().emit);

    expect(run).toHaveBeenCalledTimes(2);
  });

  it('never shares a request that writes', async () => {
    const inflight = new InflightRequests();
    const run = vi.fn(async (_signal: AbortSignal, emit: Emit) => {
      await Promise.resolve();
      emit(fresh);
    });

    inflight.join(unshareable, run, collect().emit);
    inflight.join(unshareable, run, collect().emit);

    expect(run).toHaveBeenCalledTimes(2);
    expect(inflight.size).toBe(0);
  });

  it('aborts the shared request only when the last listener leaves', async () => {
    const inflight = new InflightRequests();
    let signal: AbortSignal | undefined;
    const run = async (s: AbortSignal) => {
      signal = s;
      await new Promise(() => {});
    };

    const leaveFirst = inflight.join(shared, run, collect().emit);
    const leaveSecond = inflight.join(shared, run, collect().emit);

    leaveFirst();
    expect(signal?.aborted).toBe(false);
    expect(inflight.size).toBe(1);

    leaveSecond();
    expect(signal?.aborted).toBe(true);
    expect(inflight.size).toBe(0);
  });

  it('stops a later request from joining one that was unshared', async () => {
    const inflight = new InflightRequests();
    const previousUser: OffloadEvent = { type: 'CACHE_HIT', payload: ['secret'], storedAt: 1 };
    let deliver: Emit | undefined;
    const run = vi.fn(async (_signal: AbortSignal, emit: Emit) => {
      deliver = emit;
      await new Promise(() => {});
    });

    const before = collect();
    inflight.join(shared, run, before.emit);
    deliver!(previousUser);

    // What `clearCache()` does on logout, while that request is still in flight.
    inflight.unshare(() => true);
    const after = collect();
    inflight.join(shared, run, after.emit);

    // A second request was started rather than the first one being joined, so nothing the first
    // one fetched reaches the second.
    expect(run).toHaveBeenCalledTimes(2);
    expect(after.events).toEqual([]);
    // The request that was already running is left alone, for the listener that asked for it.
    expect(before.events).toEqual([previousUser]);
  });

  it('unshares only the requests the invalidation covers', () => {
    const inflight = new InflightRequests();
    const run = async () => void (await new Promise(() => {}));
    inflight.join(request({ cacheKey: 'GET /api/users/7' }), run, collect().emit);
    inflight.join(request({ cacheKey: 'GET /api/orders' }), run, collect().emit);
    expect(inflight.size).toBe(2);

    inflight.unshare((cacheKey) => cacheKey === 'GET /api/users/7');

    expect(inflight.size).toBe(1);
  });

  it('stops delivering to a listener that has left', async () => {
    const inflight = new InflightRequests();
    let deliver: Emit | undefined;
    const run = async (_signal: AbortSignal, emit: Emit) => {
      deliver = emit;
      await new Promise(() => {});
    };
    const staying = collect();
    const leaving = collect();

    inflight.join(shared, run, staying.emit);
    inflight.join(shared, run, leaving.emit)();

    deliver!(fresh);
    expect(staying.events).toEqual([fresh]);
    expect(leaving.events).toEqual([]);
  });
});
