import { isPlatformBrowser } from '@angular/common';
import {
  assertInInjectionContext,
  computed,
  DestroyRef,
  DOCUMENT,
  inject,
  Injectable,
  Injector,
  PLATFORM_ID,
  Signal,
  signal,
} from '@angular/core';
import { OFFLOAD_CLIENT_CONFIG } from './config';
import { encodeBody } from './core/body';
import { HttpMethod, isTerminal, OffloadEvent, ResponseType, WorkerRequest } from './core/protocol';
import { OffloadError } from './offload-error';
import { createTransport, OffloadListener, Transport } from './transport';

const DESTROYED_MESSAGE = 'OffloadClient has been destroyed';

export interface OffloadRequest {
  /** Absolute, or relative to `baseUrl` / the document base URI. */
  url: string;
  method?: HttpMethod;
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
  /** Overrides the configured `ttl` for this request. */
  ttl?: number | null;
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
  readonly isLoading: Signal<boolean>;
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

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.transportInstance?.destroy();
      this.transportInstance = null;
    });
  }

  /**
   * Fetches `request` in the background and exposes the result as signals. Cached data (if any) is
   * delivered first, then replaced by the network response.
   *
   * Must be called in an injection context unless `injector` or `manualCleanup` is given. On the
   * server the resource stays `idle`.
   */
  resource<T = unknown>(
    request: OffloadRequest,
    options: OffloadResourceOptions = {},
  ): OffloadResource<T> {
    let destroyRef: DestroyRef | undefined;
    if (!options.manualCleanup) {
      if (!options.injector) assertInInjectionContext(this.resource);
      destroyRef = options.injector?.get(DestroyRef) ?? inject(DestroyRef);
    }

    const start = this.isBrowser
      ? (listener: OffloadListener) => this.send(request, listener)
      : null;
    const ref = new OffloadResourceRef<T>(start);
    destroyRef?.onDestroy(() => ref.destroy());
    return ref;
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
        error: { message: err instanceof Error ? err.message : String(err) },
      });
      return () => {};
    }
  }

  private resolveRequest(request: OffloadRequest): WorkerRequest {
    const method = request.method ?? 'GET';
    const url = this.resolveUrl(request.url);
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
      ttl: request.ttl !== undefined ? request.ttl : this.config.ttl,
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

  readonly value = this._value.asReadonly();
  readonly status = this._status.asReadonly();
  readonly error = this._error.asReadonly();
  readonly source = this._source.asReadonly();
  readonly isLoading = computed(() => this._status() === 'loading');

  /** Identifies the in-flight request; events from superseded requests are ignored. */
  private current: object | null = null;
  private abort: (() => void) | null = null;
  private destroyed = false;

  constructor(private readonly start: ((listener: OffloadListener) => () => void) | null) {
    this.reload();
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
  }

  private cancel(): void {
    this.current = null;
    this.abort?.();
    this.abort = null;
  }

  private handle(event: OffloadEvent): void {
    switch (event.type) {
      case 'CACHE_HIT':
        this._value.set(event.payload as T);
        this._source.set('cache');
        break;
      case 'FRESH_DATA':
        this._value.set(event.payload as T);
        this._source.set('network');
        this._status.set('resolved');
        break;
      case 'NOT_MODIFIED':
        this._source.set('network');
        this._status.set('resolved');
        break;
      case 'ERROR':
        this._error.set(new OffloadError(event.error));
        this._status.set('error');
        break;
    }
  }
}
