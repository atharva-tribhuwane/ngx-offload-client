import {
  Component,
  createEnvironmentInjector,
  EnvironmentInjector,
  inject,
  input,
  PLATFORM_ID,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { OFFLOAD_CLIENT_CONFIG, provideOffloadClient } from './config';
import { OffloadEvent } from './core/protocol';
import { OffloadClient } from './offload-client';
import { OffloadError } from './offload-error';

// jsdom has no Worker, so these run through the main-thread fallback transport.
describe('OffloadClient', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  function setup(...providers: unknown[]) {
    TestBed.configureTestingModule({ providers: providers as never[] });
    return TestBed.inject(OffloadClient);
  }

  function create<T>(client: OffloadClient, url = '/items') {
    return TestBed.runInInjectionContext(() => client.resource<T>({ url }));
  }

  it('loads data into signals', async () => {
    const res = create<{ ok: boolean }>(setup());
    expect(res.status()).toBe('loading');
    expect(res.isLoading()).toBe(true);

    await vi.waitFor(() => expect(res.status()).toBe('resolved'));
    expect(res.value()).toEqual({ ok: true });
    expect(res.source()).toBe('network');
    expect(res.error()).toBeUndefined();
  });

  it('reports when the value was fetched and whether there is one', async () => {
    fetchMock.mockResolvedValue(new Response('null'));
    const res = create(setup());
    expect(res.hasValue()).toBe(false);
    expect(res.updatedAt()).toBeUndefined();

    await vi.waitFor(() => expect(res.status()).toBe('resolved'));

    // A response of `null` is data, even though `value()` reads falsy.
    expect(res.hasValue()).toBe(true);
    expect(res.updatedAt()).toBeCloseTo(Date.now(), -3);
  });

  it('keeps a default when the config passes that field as undefined', () => {
    setup(provideOffloadClient({ maxEntries: undefined, dbName: undefined, ttl: null }));
    const config = TestBed.inject(OFFLOAD_CLIENT_CONFIG);

    expect(config.maxEntries).toBe(200);
    expect(config.dbName).toBe('ngx-offload-client');
    // `null` is a value, not a missing one.
    expect(config.ttl).toBeNull();
  });

  it('resolves URLs against baseUrl and merges headers', async () => {
    const client = setup(
      provideOffloadClient({ baseUrl: 'https://api.test/v1/', headers: () => ({ a: '1' }) }),
    );
    TestBed.runInInjectionContext(() =>
      client.resource({ url: '/items', headers: { b: '2' }, credentials: 'include' }),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test/v1/items',
      expect.objectContaining({ headers: { a: '1', b: '2' }, credentials: 'include' }),
    );
  });

  it('appends query parameters and caches by the full url', async () => {
    const client = setup();
    TestBed.runInInjectionContext(() =>
      client.resource({ url: '/items', params: { q: 'shoes', page: 2, archived: null } }),
    );

    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:3000/items?page=2&q=shoes');
  });

  it('rejects a body on a method that cannot carry one', () => {
    const client = setup();
    const res = TestBed.runInInjectionContext(() =>
      client.resource({ url: '/items', body: { a: 1 } }),
    );

    expect(res.status()).toBe('error');
    expect(res.error()?.message).toMatch(/cannot have a body/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends HEAD and OPTIONS requests', async () => {
    const client = setup();
    TestBed.runInInjectionContext(() => client.resource({ url: '/items', method: 'HEAD' }));
    TestBed.runInInjectionContext(() => client.resource({ url: '/items', method: 'OPTIONS' }));

    expect(fetchMock.mock.calls.map((call: unknown[]) => (call[1] as RequestInit).method)).toEqual([
      'HEAD',
      'OPTIONS',
    ]);
  });

  it('applies the configured retry policy to idempotent methods only', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const client = setup(provideOffloadClient({ retry: { attempts: 1, delay: 10 } }));

    TestBed.runInInjectionContext(() => client.resource({ url: '/items' }));
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockClear();
    TestBed.runInInjectionContext(() =>
      client.resource({ url: '/items', method: 'POST', body: {} }),
    );
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    TestBed.runInInjectionContext(() =>
      client.resource({ url: '/items', method: 'POST', body: {}, retry: 1 }),
    );
    await vi.runAllTimersAsync();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('exposes HTTP failures as OffloadError', async () => {
    fetchMock.mockResolvedValue(new Response('denied', { status: 403 }));
    const res = create(setup());

    await vi.waitFor(() => expect(res.status()).toBe('error'));
    expect(res.error()).toBeInstanceOf(OffloadError);
    expect(res.error()?.status).toBe(403);
    expect(res.error()?.body).toBe('denied');
  });

  it('reports request setup failures instead of throwing', () => {
    const client = setup(
      provideOffloadClient({
        headers: () => {
          throw new Error('no token');
        },
      }),
    );
    const res = create(client);
    expect(res.status()).toBe('error');
    expect(res.error()?.message).toBe('no token');
  });

  it('reload() aborts the in-flight request and ignores its result', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      signals.push(init.signal!);
      return new Response(String(signals.length));
    });
    const res = create<number>(setup());
    res.reload();

    expect(signals[0].aborted).toBe(true);
    await vi.waitFor(() => expect(res.status()).toBe('resolved'));
    expect(res.value()).toBe(2);
  });

  it('cancels the request when the owning injector is destroyed', () => {
    const client = setup();
    const injector = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      signal = init.signal!;
      return new Promise(() => {});
    });

    const res = client.resource({ url: '/items' }, { injector });
    injector.destroy();

    expect(signal?.aborted).toBe(true);
    expect(res.status()).toBe('idle');
  });

  it('requires an injection context unless an injector or manualCleanup is given', () => {
    const client = setup();
    expect(() => client.resource({ url: '/items' })).toThrow();

    const res = client.resource({ url: '/items' }, { manualCleanup: true });
    res.destroy();
  });

  it('stays idle on the server', () => {
    const res = create(setup({ provide: PLATFORM_ID, useValue: 'server' }));
    expect(res.status()).toBe('idle');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not start a new transport after the injector is destroyed', async () => {
    const client = setup();
    const res = client.resource({ url: '/items' }, { manualCleanup: true });
    await vi.waitFor(() => expect(res.status()).toBe('resolved'));
    fetchMock.mockClear();

    TestBed.resetTestingModule();
    res.reload();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status()).toBe('error');
  });

  it('rejects clearCache() after the injector is destroyed instead of claiming success', async () => {
    const client = setup();
    TestBed.resetTestingModule();

    await expect(client.clearCache()).rejects.toThrow(/destroyed/);
  });

  it('encodes a FormData body into a cloneable Blob before posting it', async () => {
    const body = new FormData();
    body.append('name', 'ada');
    const client = setup();

    TestBed.runInInjectionContext(() => client.resource({ url: '/upload', method: 'POST', body }));

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const sent = fetchMock.mock.calls[0][1].body as Blob;
    expect(sent).toBeInstanceOf(Blob);
    expect(sent.type).toMatch(/^multipart\/form-data;\s*boundary=/);
    // The whole point: FormData itself throws DataCloneError on postMessage, a Blob does not.
    expect(() => structuredClone(sent)).not.toThrow();
    expect(await sent.text()).toContain('name="name"');
  });

  it('encodes a URLSearchParams body the way fetch would have', async () => {
    const client = setup();

    TestBed.runInInjectionContext(() =>
      client.resource({
        url: '/token',
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'refresh_token' }),
      }),
    );

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const sent = fetchMock.mock.calls[0][1].body as Blob;
    expect(sent.type).toMatch(/^application\/x-www-form-urlencoded/);
    expect(await sent.text()).toBe('grant_type=refresh_token');
  });

  describe('reconnecting', () => {
    /** Off by default, so every test here asks for it. */
    function setupWithRetry(...providers: unknown[]) {
      return setup(provideOffloadClient({ retryOnReconnect: true }), ...providers);
    }

    it('reloads a failed resource when the browser comes back online', async () => {
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
      const res = create(setupWithRetry());
      await vi.waitFor(() => expect(res.status()).toBe('error'));

      fetchMock.mockResolvedValue(new Response('{"ok":true}'));
      window.dispatchEvent(new Event('online'));

      await vi.waitFor(() => expect(res.status()).toBe('resolved'));
    });

    it('leaves an HTTP failure alone: the server answered, and will answer the same', async () => {
      fetchMock.mockResolvedValue(new Response('denied', { status: 401 }));
      const res = create(setupWithRetry());
      await vi.waitFor(() => expect(res.status()).toBe('error'));

      window.dispatchEvent(new Event('online'));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.error()?.status).toBe(401);
    });

    it('never re-sends a POST that may already have reached the server', async () => {
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
      const client = setupWithRetry();
      const res = TestBed.runInInjectionContext(() =>
        client.resource({ url: '/orders', method: 'POST', body: { id: 1 } }),
      );
      await vi.waitFor(() => expect(res.status()).toBe('error'));

      window.dispatchEvent(new Event('online'));

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('goes by the method of the request a reactive resource last sent', async () => {
      const method = signal<'GET' | 'POST'>('POST');
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
      const client = setupWithRetry();
      const res = TestBed.runInInjectionContext(() =>
        client.resource(() => ({ url: '/items', method: method() })),
      );
      TestBed.tick();
      await vi.waitFor(() => expect(res.status()).toBe('error'));

      method.set('GET');
      TestBed.tick();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(res.status()).toBe('error'));

      window.dispatchEvent(new Event('online'));

      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('leaves resources that did not fail alone', async () => {
      const res = create(setupWithRetry());
      await vi.waitFor(() => expect(res.status()).toBe('resolved'));

      window.dispatchEvent(new Event('online'));

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('is off unless it is asked for', async () => {
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
      const res = create(setup());
      await vi.waitFor(() => expect(res.status()).toBe('error'));

      window.dispatchEvent(new Event('online'));

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('stops watching a destroyed resource', async () => {
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
      const client = setupWithRetry();
      const res = client.resource({ url: '/items' }, { manualCleanup: true });
      await vi.waitFor(() => expect(res.status()).toBe('error'));

      res.destroy();
      window.dispatchEvent(new Event('online'));

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('a reactive request', () => {
    it('fetches again when a signal it reads changes', async () => {
      const client = setup();
      const id = signal(1);
      const res = TestBed.runInInjectionContext(() =>
        client.resource(() => ({ url: `/items/${id()}` })),
      );
      await vi.waitFor(() => expect(res.status()).toBe('resolved'));

      id.set(2);
      TestBed.tick();

      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(fetchMock.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        'http://localhost:3000/items/1',
        'http://localhost:3000/items/2',
      ]);
    });

    it('makes its first request for the value it has when the effect first runs', async () => {
      const client = setup();
      const id = signal(1);
      const res = TestBed.runInInjectionContext(() =>
        client.resource(() => ({ url: `/items/${id()}` })),
      );
      // Nothing is sent from the field initializer, so the resource is loading but silent.
      expect(res.isLoading()).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();

      id.set(2);
      TestBed.tick();

      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('http://localhost:3000/items/2');
    });

    // The README's example. Reading a required input from a field initializer throws NG0950, so
    // the request must not be read until Angular has set the inputs.
    it('works in a component whose factory reads a required input', async () => {
      @Component({ template: '' })
      class ProductComponent {
        private readonly client = inject(OffloadClient);
        readonly id = input.required<string>();
        readonly product = this.client.resource<{ ok: boolean }>(() => ({
          url: `/api/products/${this.id()}`,
        }));
      }
      setup();

      const fixture = TestBed.createComponent(ProductComponent);
      fixture.componentRef.setInput('id', '7');
      fixture.detectChanges();

      await vi.waitFor(() => expect(fixture.componentInstance.product.status()).toBe('resolved'));
      expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('http://localhost:3000/api/products/7');
    });

    it('does not fetch again when nothing it reads changed', async () => {
      const client = setup();
      const id = signal(1);
      const unrelated = signal('x');
      TestBed.runInInjectionContext(() => client.resource(() => ({ url: `/items/${id()}` })));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      unrelated.set('y');
      id.set(1);
      TestBed.tick();

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('keeps the previous value while the next request is in flight', async () => {
      const client = setup();
      fetchMock.mockResolvedValueOnce(new Response('{"ok":true}'));
      const id = signal(1);
      const res = TestBed.runInInjectionContext(() =>
        client.resource<{ ok: boolean }>(() => ({ url: `/items/${id()}` })),
      );
      await vi.waitFor(() => expect(res.value()).toEqual({ ok: true }));

      fetchMock.mockImplementation(() => new Promise(() => {}));
      id.set(2);
      TestBed.tick();

      expect(res.isLoading()).toBe(true);
      expect(res.value()).toEqual({ ok: true });
    });

    it('ends in error when the factory throws, and recovers once it stops throwing', async () => {
      const client = setup();
      const item = signal<{ slug: string } | null>(null);
      const res = TestBed.runInInjectionContext(() =>
        client.resource(() => ({ url: `/items/${item()!.slug}` })),
      );
      TestBed.tick();

      expect(res.status()).toBe('error');
      expect(res.error()?.message).toMatch(/slug/);
      expect(fetchMock).not.toHaveBeenCalled();

      item.set({ slug: 'a' });
      TestBed.tick();

      await vi.waitFor(() => expect(res.status()).toBe('resolved'));
      expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('http://localhost:3000/items/a');
    });

    it('needs an injection context even with manualCleanup', () => {
      const client = setup();

      expect(() => client.resource(() => ({ url: '/items' }), { manualCleanup: true })).toThrow();
    });
  });

  describe('invalidate()', () => {
    /**
     * The main-thread fallback has no cache, so its `invalidate` is a no-op. Standing a stub in
     * its place is the only way to see which target the client resolved.
     */
    function stubTransport(client: OffloadClient) {
      const invalidate = vi.fn(async () => {});
      (client as unknown as { transportInstance: unknown }).transportInstance = {
        invalidate,
        destroy: () => {},
      };
      return invalidate;
    }

    it('resolves a request to its cache key', async () => {
      const client = setup(provideOffloadClient({ baseUrl: 'https://api.test' }));
      const invalidate = stubTransport(client);

      await client.invalidate({ url: '/items', params: { page: 2 } });

      expect(invalidate).toHaveBeenCalledWith({ key: 'GET https://api.test/items?page=2' });
    });

    it('resolves a prefix against baseUrl', async () => {
      const client = setup(provideOffloadClient({ baseUrl: 'https://api.test' }));
      const invalidate = stubTransport(client);

      await client.invalidate({ prefix: '/items' });

      expect(invalidate).toHaveBeenCalledWith({ prefix: 'GET https://api.test/items' });
    });

    it('refuses a request that is not cached', async () => {
      const client = setup();

      await expect(client.invalidate({ url: '/items', cacheKey: false })).rejects.toThrow(
        /not cached/,
      );
    });

    it('does nothing on the server', async () => {
      const client = setup({ provide: PLATFORM_ID, useValue: 'server' });

      await expect(client.invalidate({ url: '/items' })).resolves.toBeUndefined();
    });

    it('rejects after the injector is destroyed instead of claiming success', async () => {
      const client = setup();
      TestBed.resetTestingModule();

      await expect(client.invalidate({ url: '/items' })).rejects.toThrow(/destroyed/);
    });
  });

  describe('prefetch()', () => {
    it('reports success and failure without throwing', async () => {
      const client = setup();
      await expect(client.prefetch({ url: '/items' })).resolves.toBe(true);

      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
      await expect(client.prefetch({ url: '/items' })).resolves.toBe(false);
    });

    it('makes no request on the server', async () => {
      const client = setup({ provide: PLATFORM_ID, useValue: 'server' });

      await expect(client.prefetch({ url: '/items' })).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('request()', () => {
    it('resolves with the network response', async () => {
      await expect(setup().request<{ ok: boolean }>({ url: '/items' })).resolves.toEqual({
        ok: true,
      });
    });

    it('rejects with an OffloadError', async () => {
      fetchMock.mockResolvedValue(new Response('denied', { status: 403 }));

      await expect(setup().request({ url: '/items' })).rejects.toMatchObject({
        name: 'OffloadError',
        status: 403,
      });
    });

    it('rejects when the given signal aborts, and cancels the request', async () => {
      const client = setup();
      const controller = new AbortController();
      let requestSignal: AbortSignal | undefined;
      fetchMock.mockImplementation((_url: string, init: RequestInit) => {
        requestSignal = init.signal!;
        return new Promise(() => {});
      });

      const pending = client.request({ url: '/items' }, { signal: controller.signal });
      controller.abort();

      await expect(pending).rejects.toThrow(/aborted/);
      expect(requestSignal?.aborted).toBe(true);
    });

    it('still honours an abort after a cached copy has arrived', async () => {
      const client = setup();
      const abort = vi.fn();
      // The fallback transport has no cache, so stand in one that delivers a CACHE_HIT first.
      (client as unknown as { transportInstance: unknown }).transportInstance = {
        send: (_request: unknown, listener: (event: OffloadEvent) => void) => {
          listener({ type: 'CACHE_HIT', payload: { ok: false }, storedAt: 1 });
          return abort;
        },
        destroy: () => {},
      };
      const controller = new AbortController();

      const pending = client.request({ url: '/items' }, { signal: controller.signal });
      controller.abort();

      await expect(pending).rejects.toThrow(/aborted/);
      expect(abort).toHaveBeenCalled();
    });

    it('rejects immediately when the signal is already aborted', async () => {
      const client = setup();

      await expect(
        client.request({ url: '/items' }, { signal: AbortSignal.abort() }),
      ).rejects.toThrow(/aborted/);
    });

    it('rejects on the server instead of making a request', async () => {
      const client = setup({ provide: PLATFORM_ID, useValue: 'server' });

      await expect(client.request({ url: '/items' })).rejects.toThrow(/server/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
