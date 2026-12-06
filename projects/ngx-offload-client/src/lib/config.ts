import { EnvironmentProviders, InjectionToken, makeEnvironmentProviders } from '@angular/core';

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
}

export type ResolvedOffloadClientConfig = Required<Omit<OffloadClientConfig, 'baseUrl'>> &
  Pick<OffloadClientConfig, 'baseUrl'>;

const DEFAULT_CONFIG: ResolvedOffloadClientConfig = {
  headers: {},
  credentials: 'same-origin',
  dbName: 'ngx-offload-client',
  maxEntries: 200,
  ttl: null,
};

export const OFFLOAD_CLIENT_CONFIG = new InjectionToken<ResolvedOffloadClientConfig>(
  'OFFLOAD_CLIENT_CONFIG',
  { providedIn: 'root', factory: () => DEFAULT_CONFIG },
);

/** Configures `OffloadClient`. Optional; without it the defaults apply. */
export function provideOffloadClient(config: OffloadClientConfig = {}): EnvironmentProviders {
  return makeEnvironmentProviders([
    { provide: OFFLOAD_CLIENT_CONFIG, useValue: { ...DEFAULT_CONFIG, ...config } },
  ]);
}
