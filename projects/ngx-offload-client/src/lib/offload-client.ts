import { isPlatformBrowser } from '@angular/common';
import {
  assertInInjectionContext,
  computed,
  DestroyRef,
  DOCUMENT,
  effect,
  inject,
  Injectable,
  Injector,
  PLATFORM_ID,
  Signal,
  signal,
  untracked,
} from '@angular/core';
import { OFFLOAD_CLIENT_CONFIG } from './config';
import { encodeBody } from './core/body';
import {
  BODYLESS_METHODS,
  CacheMode,
  errorMessage,
  HttpMethod,
  InvalidateTarget,
  IDEMPOTENT_METHODS,
  isTerminal,
  OffloadEvent,
  ResponseType,
  SAFE_METHODS,
  WorkerRequest,
} from './core/protocol';
import { OffloadError } from './offload-error';
import { OffloadParams, withParams } from './params';
import { OffloadRetry, resolveRetry } from './retry';
import { createTransport, OffloadListener, Transport } from './transport';

const DESTROYED_MESSAGE = 'OffloadClient has been destroyed';

export interface OffloadRequest {
  /** Absolute, or relative to `baseUrl` / the document base URI. */
  url: string;
  method?: HttpMethod;
  /**
   * Query parameters, appended to `url`. Keys are sorted and `null`/`undefined` values are
   * dropped, so the same parameters always produce the same URL and the same cache key.
   */
  params?: OffloadParams;
  /** Merged over the configured default headers. */
  headers?: Record<string, string>;
  /**
   * A string, Blob, ArrayBuffer or typed array is sent as-is; a FormData or URLSearchParams is
   * encoded first, on the main thread, because neither can be posted to the worker; anything else
   * is JSON-encoded inside the worker. Must be structured-cloneable, or one of those two.
   */
  body?: unknown;
  credentials?: RequestCredentials;
  /** Defaults to `'json'`. */
  responseType?: ResponseType;
  /**
   * IndexedDB key for this response. Defaults to `"GET <absolute url>"` for GET requests; other
   * methods are only cached when a key is given. `false` disables caching.
   */
  cacheKey?: string | false;
  /**
   * How this request uses the cache: revalidate in the background (`'default'`), skip the cached
   * copy (`'reload'`), serve only what is cached (`'only-if-cached'`), or bypass it entirely
   * (`'no-store'`).
   */
  cacheMode?: CacheMode;
  /** Overrides the configured `ttl` for this request. */
  ttl?: number | null;
  /** Overrides the configured `timeout` for this request. `null` waits indefinitely. */
  timeout?: number | null;
  /**
   * Retry policy for this request, as a number of extra attempts or a full policy. Overrides the
   * configured default, including for methods that are not idempotent.
   */
  retry?: OffloadRetry;
}

/** Every cached GET response whose URL starts with `prefix`, for invalidating a whole collection. */
export interface OffloadUrlPrefix {
  /** URL prefix, resolved against `baseUrl` exactly like a request URL. */
  prefix: string;
}

const ABORTED = 'The request was aborted';

export interface OffloadRequestOptions {
  /** Cancels the request. The promise rejects with an `OffloadError`. */
  signal?: AbortSignal;
}

export interface OffloadResourceOptions {
  /** Injector whose `DestroyRef` cancels the resource. Needed outside an injection context. */
  injector?: Injector;
  /** Skip automatic cleanup; call `destroy()` yourself. */
  manualCleanup?: boolean;
}

/**
 * - `idle`: nothing requested (server-side rendering, or destroyed before starting).
 * - `loading`: a request is in flight. `value` may already hold cached or previous data.
 * - `resolved`: the latest network response has been delivered.
 * - `error`: the latest request failed. `value` keeps any data delivered earlier.
 */
export type OffloadStatus = 'idle' | 'loading' | 'resolved' | 'error';

export type OffloadSource = 'cache' | 'network';

export interface OffloadResource<T> {
  readonly value: Signal<T | undefined>;
  readonly status: Signal<OffloadStatus>;
  readonly error: Signal<OffloadError | undefined>;
  /** Where the current `value` came from. */
  readonly source: Signal<OffloadSource | undefined>;
  /** When the current `value` was fetched, as epoch milliseconds. */
  readonly updatedAt: Signal<number | undefined>;
  readonly isLoading: Signal<boolean>;
  /** Whether `value()` holds data. Distinguishes "nothing yet" from a response of `undefined`. */
  readonly hasValue: Signal<boolean>;
  /** Re-runs the request, cancelling one in flight. Keeps the current value until new data arrives. */
  reload(): void;
  /** Cancels any in-flight request and stops updates. */
  destroy(): void;
}

@Injectable({ providedIn: 'root' })
export class OffloadClient {
  private readonly config = inject(OFFLOAD_CLIENT_CONFIG);
  private readonly document = inject(DOCUMENT);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private transportInstance: Transport | null = null;
  private destroyed = false;

  /** Resources watched for a reconnect. A closure, so it holds no reference to the generic. */
  private readonly live = new Set<() => void>();

  private readonly retryFailed = () => {
    for (const retry of this.live) retry();
  };

  constructor() {
    const view = this.isBrowser ? this.document.defaultView : null;
    const watching = view !== null && this.config.retryOnReconnect;
    if (watching) view.addEventListener('online', this.retryFailed);

    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      if (watching) view.removeEventListener('online', this.retryFailed);
      this.live.clear();
      this.transportInstance?.destroy();
      this.transportInstance = null;
    });
  }

  /**
   * Fetches `request` in the background and exposes the result as signals. Cached data (if any) is
   * delivered first, then replaced by the network response.
   *
   * Pass a function to make the request reactive: it is re-read whenever a signal it touched
   * changes, and the resource fetches again, keeping the previous value until new data arrives.
   *
   * Must be called in an injection context unless `injector` is given — or, for a static request,
   * `manualCleanup`. On the server the resource stays `idle`.
   */
  resource<T = unknown>(
    request: OffloadRequest | (() => OffloadRequest),
    options: OffloadResourceOptions = {},
  ): OffloadResource<T> {
    const compute = typeof request === 'function' ? computed(request) : null;
    let injector = options.injector;
    if (!injector && (compute || !options.manualCleanup)) {
      assertInInjectionContext(this.resource);
      injector = inject(Injector);
    }

    // The method of the request last sent, which for a reactive request can change between runs.
    let method: HttpMethod = 'GET';
    const start = this.isBrowser
      ? (listener: OffloadListener) => {
          let next: OffloadRequest;
          try {
            next = compute ? untracked(compute) : (request as OffloadRequest);
          } catch (err) {
            // A factory that throws (e.g. reading a field of a null signal) must end in `error`,
            // not leave the resource loading forever.
            listener({ type: 'ERROR', error: { message: errorMessage(err) } });
            return () => {};
          }
          method = next.method ?? 'GET';
          return this.send(next, listener);
        }
      : null;
    const ref: OffloadResourceRef<T> = new OffloadResourceRef<T>(
      start,
      () => this.live.delete(retryOnReconnect),
      // A request factory usually reads component inputs, and a field initializer runs before
      // Angular has set them, so reading an `input.required()` there throws NG0950. The effect
      // below runs after they are set, and makes the first request from there.
      compute !== null,
    );
    const retryOnReconnect = () => {
      // Only a read: a POST or PATCH that may have reached the server before the connection
      // dropped must not be sent a second time behind the caller's back.
      if (!SAFE_METHODS.includes(method)) return;
      // Only a failure the connection could explain. An HTTP status means the server answered —
      // a 401 or a 404 will answer the same way again, and reloading every one of them on every
      // reconnect is a burst of requests that cannot succeed.
      const error = ref.error();
      if (ref.status() !== 'error' || error === undefined || error.status !== undefined) return;
      ref.reload();
    };
    if (this.config.retryOnReconnect) this.live.add(retryOnReconnect);

    if (compute) {
      // `computed` returns the same object until a dependency changes, so comparing against the
      // request the resource is running on covers both the first run and a later change. The
      // first comparison is against `null`, which `compute()` never returns.
      let running: OffloadRequest | null = null;
      effect(
        () => {
          let next: OffloadRequest | null;
          try {
            next = compute();
          } catch {
            // reload() reads it again and reports the error on the resource.
            next = null;
          }
          if (next !== null && next === running) return;
          running = next;
          untracked(() => ref.reload());
        },
        { injector },
      );
    }

    if (!options.manualCleanup) injector!.get(DestroyRef).onDestroy(() => ref.destroy());
    return ref;
  }

  /**
   * Runs `request` once and resolves with the response, for code that wants a promise instead of
   * signals: a route guard, a resolver, a form submit.
   *
   * Caching works exactly as it does for `resource()`, but the promise settles only on the final
   * result, so a cached copy is not delivered separately. Rejects with an `OffloadError`, and on
   * the server, where no request is made at all.
   */
  request<T = unknown>(request: OffloadRequest, options: OffloadRequestOptions = {}): Promise<T> {
    if (!this.isBrowser) {
      return Promise.reject(
        new OffloadError({ message: 'OffloadClient.request() is not available on the server' }),
      );
    }
    // `addEventListener` never fires on a signal that has already aborted.
    if (options.signal?.aborted) return Promise.reject(new OffloadError({ message: ABORTED }));

    return new Promise<T>((resolve, reject) => {
      // Aborted once the promise settles, which is also how the abort listener is removed.
      const finished = new AbortController();
      let cached: T | undefined;

      const abort = this.send(request, (event) => {
        // Only a terminal event ends the request. Closing on CACHE_HIT would remove the caller's
        // abort listener while the network request was still running.
        if (isTerminal(event)) finished.abort();
        switch (event.type) {
          case 'CACHE_HIT':
            // Kept in case the network comes back unchanged and sends no payload of its own.
            cached = event.payload as T;
            break;
          case 'CACHE_ONLY':
          case 'FRESH_DATA':
            resolve(event.payload as T);
            break;
          case 'NOT_MODIFIED':
            resolve(cached as T);
            break;
          case 'ERROR':
            reject(new OffloadError(event.error));
            break;
        }
      });

      options.signal?.addEventListener(
        'abort',
        () => {
          abort();
          reject(new OffloadError({ message: ABORTED }));
        },
        { once: true, signal: finished.signal },
      );
    });
  }

  /**
   * Warms the cache for a request the user is likely to make next, e.g. on hover over a link, so
   * the next screen renders from disk instead of waiting for the network.
   *
   * Nothing is delivered anywhere and nothing is thrown: the promise resolves to whether the
   * request succeeded. A fresh cached copy is left alone instead of being revalidated, so
   * prefetching the same target repeatedly costs one request, not one per call.
   *
   * Success does not guarantee a cache entry: a request with no cache key, or one running on the
   * main-thread fallback, has nowhere to store the response.
   */
  async prefetch(request: OffloadRequest): Promise<boolean> {
    if (!this.isBrowser) return false;
    try {
      await this.request({ ...request, cacheMode: 'only-if-cached' });
      return true;
    } catch {
      // Not cached, or no longer fresh enough; fetch it for real.
    }
    return this.request(request).then(
      () => true,
      () => false,
    );
  }

  /**
   * Removes cached responses, so the next request for them goes to the network. Use it after a
   * mutation, where dropping the whole cache would be too much.
   *
   * Pass the same request shape you would pass to `resource()` to drop that one entry, or a
   * `{ prefix }` to drop every GET response cached under a URL — `{ prefix: '/api/users' }`
   * covers `/api/users`, `/api/users/7` and `/api/users?page=2`.
   *
   * Resolves once the entries are gone, and rejects if they could not be removed — including
   * when the client has already been destroyed, for the same reason as `clearCache()`: code that
   * invalidates after a mutation must not be told stale data is gone while it is still there.
   *
   * On the server it resolves immediately: there is no cache there.
   */
  async invalidate(target: OffloadRequest | OffloadUrlPrefix): Promise<void> {
    if (!this.isBrowser) return;
    if (this.destroyed) throw new Error(DESTROYED_MESSAGE);
    // `async` so that an unresolvable target rejects the promise rather than throwing at the
    // call site, where nobody is expecting it.
    return this.transport.invalidate(this.resolveTarget(target));
  }

  /**
   * Deletes every cached response, e.g. on logout. Resolves once the cache is empty, and rejects
   * if it could not be emptied — including when the client has already been destroyed, since a
   * logout flow that treats a resolved promise as "the cache is gone" would be wrong.
   *
   * On the server it resolves immediately: there is no cache there to clear.
   */
  clearCache(): Promise<void> {
    if (!this.isBrowser) return Promise.resolve();
    if (this.destroyed) return Promise.reject(new Error(DESTROYED_MESSAGE));
    return this.transport.clearCache();
  }

  private resolveTarget(target: OffloadRequest | OffloadUrlPrefix): InvalidateTarget {
    // Only GET keys are generated from a URL; anything else is cached under a key its caller
    // chose, which a URL prefix cannot match.
    if ('prefix' in target) return { prefix: `GET ${this.resolveUrl(target.prefix)}` };
    const { cacheKey } = this.resolveRequest(target);
    if (cacheKey === null) {
      throw new Error('This request is not cached, so there is nothing to invalidate.');
    }
    return { key: cacheKey };
  }

  private get transport(): Transport {
    return (this.transportInstance ??= createTransport({
      dbName: this.config.dbName,
      maxEntries: this.config.maxEntries,
    }));
  }

  private send(request: OffloadRequest, listener: OffloadListener): () => void {
    if (this.destroyed) {
      // Only reachable from a `manualCleanup` resource that outlived the injector: starting a
      // worker here would leave one running with nothing left to terminate it.
      listener({ type: 'ERROR', error: { message: DESTROYED_MESSAGE } });
      return () => {};
    }
    try {
      return this.transport.send(this.resolveRequest(request), listener);
    } catch (err) {
      listener({
        type: 'ERROR',
        error: { message: errorMessage(err) },
      });
      return () => {};
    }
  }

  private resolveRequest(request: OffloadRequest): WorkerRequest {
    const method = request.method ?? 'GET';
    if (request.body !== undefined && BODYLESS_METHODS.includes(method)) {
      throw new Error(
        `A ${method} request cannot have a body. Use \`params\` to send data in the query string.`,
      );
    }
    const url = withParams(this.resolveUrl(request.url), request.params);
    const defaultHeaders =
      typeof this.config.headers === 'function' ? this.config.headers() : this.config.headers;
    let cacheKey: string | null = null;
    if (request.cacheKey !== false) {
      cacheKey = request.cacheKey ?? (method === 'GET' ? `GET ${url}` : null);
    }
    return {
      url,
      method,
      headers: { ...defaultHeaders, ...request.headers },
      // FormData and URLSearchParams cannot be posted to the worker, so they are encoded here.
      body: encodeBody(request.body),
      credentials: request.credentials ?? this.config.credentials,
      responseType: request.responseType ?? 'json',
      cacheKey,
      cacheMode: request.cacheMode ?? 'default',
      ttl: request.ttl !== undefined ? request.ttl : this.config.ttl,
      timeout: request.timeout !== undefined ? request.timeout : this.config.timeout,
      retry: resolveRetry(
        request.retry !== undefined
          ? request.retry
          : // Repeating a POST or a PATCH can create a second order, so the configured default
            // only covers methods that are safe to repeat.
            IDEMPOTENT_METHODS.includes(method)
            ? this.config.retry
            : 0,
      ),
    };
  }

  /** The worker runs from a Blob URL, so every URL must be made absolute on the main thread. */
  private resolveUrl(url: string): string {
    if (/^[a-z][a-z\d+.-]*:/i.test(url)) return url;
    const { baseUrl } = this.config;
    const joined =
      baseUrl && !url.startsWith('//')
        ? `${baseUrl.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`
        : url;
    return new URL(joined, this.document.baseURI).href;
  }
}

class OffloadResourceRef<T> implements OffloadResource<T> {
  private readonly _value = signal<T | undefined>(undefined);
  private readonly _status = signal<OffloadStatus>('idle');
  private readonly _error = signal<OffloadError | undefined>(undefined);
  private readonly _source = signal<OffloadSource | undefined>(undefined);
  private readonly _updatedAt = signal<number | undefined>(undefined);

  readonly value = this._value.asReadonly();
  readonly status = this._status.asReadonly();
  readonly error = this._error.asReadonly();
  readonly source = this._source.asReadonly();
  readonly updatedAt = this._updatedAt.asReadonly();
  readonly isLoading = computed(() => this._status() === 'loading');
  // A value has landed exactly when something set the time it landed at.
  readonly hasValue = computed(() => this._updatedAt() !== undefined);

  /** Identifies the in-flight request; events from superseded requests are ignored. */
  private current: object | null = null;
  private abort: (() => void) | null = null;
  private destroyed = false;

  constructor(
    private readonly start: ((listener: OffloadListener) => () => void) | null,
    private readonly onDestroyed?: () => void,
    /** For a reactive resource, whose first request is made by its effect instead. */
    deferStart = false,
  ) {
    // The request is still coming, so report it as loading from the first read rather than
    // leaving `isLoading()` false until the effect runs.
    if (deferStart) this._status.set(start ? 'loading' : 'idle');
    else this.reload();
  }

  reload(): void {
    if (this.destroyed || !this.start) return;
    this.cancel();
    this._status.set('loading');
    this._error.set(undefined);
    const token = {};
    this.current = token;
    const abort = this.start((event) => {
      if (this.current !== token) return;
      if (isTerminal(event)) {
        this.current = null;
        this.abort = null;
      }
      this.handle(event);
    });
    // start() may already have delivered a terminal event synchronously.
    if (this.current === token) this.abort = abort;
  }

  destroy(): void {
    this.destroyed = true;
    this.cancel();
    if (this._status() === 'loading') this._status.set('idle');
    this.onDestroyed?.();
  }

  private cancel(): void {
    this.current = null;
    this.abort?.();
    this.abort = null;
  }

  private deliver(value: T, source: OffloadSource, updatedAt: number): void {
    this._value.set(value);
    this._source.set(source);
    this._updatedAt.set(updatedAt);
  }

  private handle(event: OffloadEvent): void {
    switch (event.type) {
      case 'CACHE_HIT':
        this.deliver(event.payload as T, 'cache', event.storedAt);
        break;
      case 'CACHE_ONLY':
        this.deliver(event.payload as T, 'cache', event.storedAt);
        this._status.set('resolved');
        break;
      case 'FRESH_DATA':
        this.deliver(event.payload as T, 'network', Date.now());
        this._status.set('resolved');
        break;
      case 'NOT_MODIFIED':
        // The cached value is confirmed current, so it counts as fetched now.
        this._source.set('network');
        this._updatedAt.set(Date.now());
        this._status.set('resolved');
        break;
      case 'ERROR':
        this._error.set(new OffloadError(event.error));
        this._status.set('error');
        break;
    }
  }
}
