/*
 * Message protocol shared by the main thread and the offload worker.
 * Everything here must stay structured-cloneable.
 */

export type HttpMethod = 'GET' | 'HEAD' | 'OPTIONS' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Methods that fetch rejects a body on. */
export const BODYLESS_METHODS: readonly HttpMethod[] = ['GET', 'HEAD'];

/**
 * Methods that can be repeated without changing the result beyond the first call, and so are safe
 * to retry without the caller asking for it, and to send again when there is no way to tell
 * whether the first attempt went out.
 */
export const IDEMPOTENT_METHODS: readonly HttpMethod[] = [
  'GET',
  'HEAD',
  'OPTIONS',
  'PUT',
  'DELETE',
];

/** Methods that only read, so two identical ones in flight can share a single response. */
export const SAFE_METHODS: readonly HttpMethod[] = ['GET', 'HEAD', 'OPTIONS'];

/** Statuses that are worth another attempt: a queue was full, not a request that was wrong. */
export const DEFAULT_RETRY_STATUSES: readonly number[] = [408, 425, 429, 500, 502, 503, 504];

/** A retry policy with every field filled in, ready to be sent to the worker. */
export interface RetryPolicy {
  /** Extra attempts after the first. */
  attempts: number;
  /** Delay before the first retry in ms; doubles with each further attempt. */
  delay: number;
  /** Upper bound for the backoff delay, and for a `Retry-After` header, in ms. */
  maxDelay: number;
  /** HTTP statuses worth retrying. Network failures and timeouts are always retried. */
  statuses: readonly number[];
}

export type ResponseType = 'json' | 'text';

/**
 * How a request uses the cache.
 *
 * - `default`: serve the cached copy, then revalidate over the network.
 * - `reload`: ignore the cached copy, fetch, then store the result.
 * - `only-if-cached`: serve the cached copy and never touch the network.
 * - `no-store`: neither read nor write the cache.
 */
export type CacheMode = 'default' | 'reload' | 'only-if-cached' | 'no-store';

/** A fully resolved request, ready to be executed by the worker. */
export interface WorkerRequest {
  /** Absolute URL. Relative URLs cannot be resolved inside a Blob worker. */
  url: string;
  method: HttpMethod;
  headers: Record<string, string>;
  body?: unknown;
  credentials: RequestCredentials;
  responseType: ResponseType;
  /** `null` disables caching for this request. */
  cacheKey: string | null;
  /** Max age of a cached entry in milliseconds. `null` means it never expires. */
  ttl: number | null;
  /** Abort the request after this many milliseconds. `null` (or absent) waits indefinitely. */
  timeout?: number | null;
  /** Retry policy. `null` (or absent) means a single attempt. */
  retry?: RetryPolicy | null;
  /** How this request uses the cache. Absent means `'default'`. */
  cacheMode?: CacheMode;
}

export interface SerializedError {
  message: string;
  status?: number;
  statusText?: string;
  /** Raw response body of a failed HTTP request. */
  body?: string;
}

/** Which cache entries an `INVALIDATE` removes: one exact key, or every key under a prefix. */
export type InvalidateTarget = { key: string } | { prefix: string };

/** Whether invalidating `target` covers the entry stored under `cacheKey`. */
export function invalidationCovers(target: InvalidateTarget, cacheKey: string | null): boolean {
  if (cacheKey === null) return false;
  return 'key' in target ? cacheKey === target.key : cacheKey.startsWith(target.prefix);
}

export type MainToWorker =
  | { type: 'CONFIGURE'; dbName: string; maxEntries: number }
  | { type: 'REQUEST'; id: number; request: WorkerRequest }
  | { type: 'ABORT'; id: number }
  | { type: 'CLEAR'; id: number }
  | ({ type: 'INVALIDATE'; id: number } & InvalidateTarget);

export type OffloadEvent =
  /** Cached data is available; a network request is still in flight. */
  | { type: 'CACHE_HIT'; payload: unknown; storedAt: number }
  /** The network returned data that differs from the cache (or there was no cache). */
  | { type: 'FRESH_DATA'; payload: unknown }
  /** The network returned exactly what was already delivered from the cache. */
  | { type: 'NOT_MODIFIED' }
  /** Cached data was served without going to the network, for `only-if-cached`. */
  | { type: 'CACHE_ONLY'; payload: unknown; storedAt: number }
  | { type: 'ERROR'; error: SerializedError }
  | { type: 'CLEARED' };

/** `READY` is posted once, when the worker script starts, before it can send any request. */
export type WorkerToMain = (OffloadEvent & { id: number }) | { type: 'READY' };

/** The message to report for a thrown value, which is not always an `Error`. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Events after which no further events are sent for the same id. */
export function isTerminal(event: OffloadEvent): boolean {
  return event.type !== 'CACHE_HIT';
}
