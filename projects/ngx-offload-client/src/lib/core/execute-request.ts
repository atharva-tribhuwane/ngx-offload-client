import { OffloadEvent, ResponseType, WorkerRequest } from './protocol';

export interface CacheEntry {
  key: string;
  /** Raw response text; parsed on read so freshness can be checked with a plain string compare. */
  text: string;
  /** When the request that fetched `text` started, so a `clear()` during the request can reject it. */
  storedAt: number;
}

export interface ResponseCache {
  get(key: string): Promise<CacheEntry | undefined>;
  put(entry: CacheEntry): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

/**
 * Stale-while-revalidate request lifecycle. Runs inside the worker, or on the main thread
 * as a fallback (with `cache` set to `null`).
 *
 * Emits at most one CACHE_HIT followed by exactly one terminal event, unless aborted, in which
 * case nothing further is emitted.
 */
export async function executeRequest(
  request: WorkerRequest,
  cache: ResponseCache | null,
  signal: AbortSignal,
  emit: (event: OffloadEvent) => void,
): Promise<void> {
  const send = (event: OffloadEvent) => {
    if (!signal.aborted) emit(event);
  };
  const cacheKey = cache ? request.cacheKey : null;
  const startedAt = Date.now();

  let cachedText: string | undefined;
  if (cache && cacheKey !== null) {
    const entry = await cache.get(cacheKey).catch(() => undefined);
    // An expired entry is skipped but left in place: `ttl` is per request, so "expired" is only
    // true for this reader, and a screen with a short ttl must not delete what a screen with a
    // longer one would still show offline. It costs nothing either way — the request below
    // overwrites it under the same key, and if that request fails, keeping it is the point.
    if (entry && !isExpired(entry, request.ttl)) {
      try {
        const payload = parseBody(entry.text, request.responseType);
        cachedText = entry.text;
        send({ type: 'CACHE_HIT', payload, storedAt: entry.storedAt });
      } catch {
        // Corrupt entry; drop it and fall through to the network.
        await cache.delete(cacheKey).catch(() => undefined);
      }
    }
  }

  let text: string;
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: buildHeaders(request),
      body: encodeBody(request.body),
      credentials: request.credentials,
      signal,
    });
    text = await response.text();
    if (!response.ok) {
      send({
        type: 'ERROR',
        error: {
          message: `HTTP ${response.status} ${response.statusText}`.trim(),
          status: response.status,
          statusText: response.statusText,
          body: text,
        },
      });
      return;
    }
    if (text === cachedText) {
      send({ type: 'NOT_MODIFIED' });
    } else {
      send({ type: 'FRESH_DATA', payload: parseBody(text, request.responseType) });
    }
  } catch (err) {
    send({ type: 'ERROR', error: { message: err instanceof Error ? err.message : String(err) } });
    return;
  }

  // Written after delivery so a slow or failing cache never delays or breaks the response.
  if (cache && cacheKey !== null) {
    await cache.put({ key: cacheKey, text, storedAt: startedAt }).catch(() => undefined);
  }
}

function isExpired(entry: CacheEntry, ttl: number | null): boolean {
  return ttl !== null && Date.now() - entry.storedAt > ttl;
}

function parseBody(text: string, responseType: ResponseType): unknown {
  if (responseType === 'text') return text;
  return text === '' ? null : JSON.parse(text);
}

function buildHeaders(request: WorkerRequest): Record<string, string> {
  const headers = { ...request.headers };
  const hasContentType = Object.keys(headers).some((h) => h.toLowerCase() === 'content-type');
  if (needsJsonEncoding(request.body) && !hasContentType) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

function encodeBody(body: unknown): BodyInit | undefined {
  if (body === undefined) return undefined;
  return needsJsonEncoding(body) ? JSON.stringify(body) : (body as BodyInit);
}

function needsJsonEncoding(body: unknown): boolean {
  return (
    body !== undefined &&
    typeof body !== 'string' &&
    !(body instanceof Blob) &&
    !(body instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(body) &&
    !isFormBody(body)
  );
}

/**
 * Neither type can be posted to the worker, so the client encodes both into a `Blob` before a
 * request gets here (see `core/body.ts`). This stays as a guard: a request assembled by hand would
 * otherwise be run through `JSON.stringify`, and neither type has own enumerable properties, so
 * the body would silently go out as `{}`.
 */
function isFormBody(body: unknown): boolean {
  return (
    (typeof FormData !== 'undefined' && body instanceof FormData) ||
    (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams)
  );
}
