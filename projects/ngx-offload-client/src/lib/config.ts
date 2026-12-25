import { EnvironmentProviders, InjectionToken, makeEnvironmentProviders } from '@angular/core';
import { OffloadRetry } from './retry';

export interface OffloadClientConfig {
  /** Prefix for relative request URLs. Defaults to the document's base URI. */
  baseUrl?: string;
  /**
   * Headers sent with every request. Pass a function to compute them per request, e.g. to attach
   * a fresh auth token. Requests made by this library do not pass through HttpClient interceptors.
   */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Default `credentials` mode for fetch. Defaults to `'same-origin'`. */
  credentials?: RequestCredentials;
  /** IndexedDB database name. Defaults to `'ngx-offload-client'`. */
  dbName?: string;
  /** Max cached responses; the oldest are evicted first. `0` disables the limit. Defaults to `200`. */
  maxEntries?: number;
  /** Default max age of cached data in ms. `null` (default) means cached data never expires. */
  ttl?: number | null;
  /**
   * Default timeout in ms, applied to every request. `null` (default) waits indefinitely, which is
   * what `fetch` does on its own.
   */
  timeout?: number | null;
  /**
   * Default retry policy. Applied only to idempotent requests (GET, HEAD, OPTIONS, PUT, DELETE),
   * so a POST is never sent twice without being asked for. Defaults to no retries.
   */
  retry?: OffloadRetry;
  /**
   * Reload resources that failed as soon as the browser reports it is back online. Only a read
   * (`GET`, `HEAD`, `OPTIONS`) that failed without an HTTP response is reloaded. Defaults to
   * `false`, so 1.0's behaviour is unchanged until it is asked for.
   */
  retryOnReconnect?: boolean;
}

export type ResolvedOffloadClientConfig = Required<Omit<OffloadClientConfig, 'baseUrl'>> &
  Pick<OffloadClientConfig, 'baseUrl'>;

const DEFAULT_CONFIG: ResolvedOffloadClientConfig = {
  headers: {},
  credentials: 'same-origin',
  dbName: 'ngx-offload-client',
  maxEntries: 200,
  ttl: null,
  timeout: null,
  retry: 0,
  retryOnReconnect: false,
};

export const OFFLOAD_CLIENT_CONFIG = new InjectionToken<ResolvedOffloadClientConfig>(
  'OFFLOAD_CLIENT_CONFIG',
  { providedIn: 'root', factory: () => DEFAULT_CONFIG },
);

/** Configures `OffloadClient`. Optional; without it the defaults apply. */
export function provideOffloadClient(config: OffloadClientConfig = {}): EnvironmentProviders {
  // Spreading `{ maxEntries: undefined }` would erase the default (turning eviction off), so
  // fields left `undefined` are dropped first. `null` is a real value for `ttl` and `timeout`.
  const given = Object.fromEntries(
    Object.entries(config).filter(([, value]) => value !== undefined),
  );
  return makeEnvironmentProviders([
    { provide: OFFLOAD_CLIENT_CONFIG, useValue: { ...DEFAULT_CONFIG, ...given } },
  ]);
}
