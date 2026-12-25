/*
 * Message protocol shared by the main thread and the offload worker.
 * Everything here must stay structured-cloneable.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Methods that can be repeated without changing the result beyond the first call, and so are safe
 * to send again when there is no way to tell whether the first attempt went out.
 */
export const IDEMPOTENT_METHODS: readonly HttpMethod[] = ['GET', 'PUT', 'DELETE'];

export type ResponseType = 'json' | 'text';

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
}

export interface SerializedError {
  message: string;
  status?: number;
  statusText?: string;
  /** Raw response body of a failed HTTP request. */
  body?: string;
}

export type MainToWorker =
  | { type: 'CONFIGURE'; dbName: string; maxEntries: number }
  | { type: 'REQUEST'; id: number; request: WorkerRequest }
  | { type: 'ABORT'; id: number }
  | { type: 'CLEAR'; id: number };

export type OffloadEvent =
  /** Cached data is available; a network request is still in flight. */
  | { type: 'CACHE_HIT'; payload: unknown; storedAt: number }
  /** The network returned data that differs from the cache (or there was no cache). */
  | { type: 'FRESH_DATA'; payload: unknown }
  /** The network returned exactly what was already delivered from the cache. */
  | { type: 'NOT_MODIFIED' }
  | { type: 'ERROR'; error: SerializedError }
  | { type: 'CLEARED' };

export type WorkerToMain = OffloadEvent & { id: number };

/** Events after which no further events are sent for the same id. */
export function isTerminal(event: OffloadEvent): boolean {
  return event.type !== 'CACHE_HIT';
}
