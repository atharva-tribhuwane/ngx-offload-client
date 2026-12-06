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
    if (entry && (request.ttl === null || Date.now() - entry.storedAt <= request.ttl)) {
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
    !ArrayBuffer.isView(body)
  );
}
