import { createEnvironmentInjector, EnvironmentInjector, PLATFORM_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideOffloadClient } from './config';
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
});
