import {
  CacheMode,
  errorMessage,
  InvalidateTarget,
  OffloadEvent,
  ResponseType,
  RetryPolicy,
  SerializedError,
  WorkerRequest,
} from './protocol';

/**
 * IndexedDB version of the cache. Bump when the stored shape changes: the worker's upgrade wipes
 * all stores, which is acceptable because everything in there can be re-fetched. Shared with the
 * main thread, which edits the same database when there is no worker to do it.
 */
export const CACHE_DB_VERSION = 1;
export const CACHE_STORE = 'entries';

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
  /** Removes one entry, for an entry this code wrote and can no longer read. */
  delete(key: string): Promise<void>;
  /**
   * Removes what the application asked to be removed, and remembers when, so that a response
   * fetched before the call cannot be written back afterwards.
   */
  invalidate(target: InvalidateTarget): Promise<void>;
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
  const mode: CacheMode = request.cacheMode ?? 'default';
  const cacheKey = cache && mode !== 'no-store' ? request.cacheKey : null;
  const startedAt = Date.now();

  let cachedText: string | undefined;
  if (cache && cacheKey !== null && mode !== 'reload') {
    const entry = await cache.get(cacheKey).catch(() => undefined);
    // An expired entry is skipped but left in place: `ttl` is per request, so "expired" is only
    // true for this reader, and a screen with a short ttl must not delete what a screen with a
    // longer one would still show offline. It costs nothing either way — the request below
    // overwrites it under the same key, and if that request fails, keeping it is the point.
    if (entry && !isExpired(entry, request.ttl)) {
      try {
        const payload = parseBody(entry.text, request.responseType);
        cachedText = entry.text;
        send({
          type: mode === 'only-if-cached' ? 'CACHE_ONLY' : 'CACHE_HIT',
          payload,
          storedAt: entry.storedAt,
        });
      } catch {
        // Corrupt entry; drop it and fall through to the network.
        await cache.delete(cacheKey).catch(() => undefined);
      }
    }
  }

  if (mode === 'only-if-cached') {
    if (cachedText === undefined) {
      // The same status a proxy returns when it is told not to go to the origin.
      send({
        type: 'ERROR',
        error: { message: 'No cached response for this request', status: 504 },
      });
    }
    return;
  }

  let text: string;
  const retry = request.retry ?? null;
  const maxAttempts = 1 + Math.max(0, retry?.attempts ?? 0);

  for (let attempt = 1; ; attempt++) {
    const outcome = await attemptFetch(request, signal);
    if (outcome.kind === 'ok') {
      text = outcome.text;
      break;
    }
    // A caller's abort is final: no retry, and nothing left to report.
    if (signal.aborted) return;

    if (retry && attempt < maxAttempts && isRetryable(outcome, retry)) {
      await sleep(backoffDelay(attempt, outcome, retry), signal);
      if (signal.aborted) return;
      continue;
    }
    send({ type: 'ERROR', error: outcome.error });
    return;
  }

  try {
    if (text === cachedText) {
      send({ type: 'NOT_MODIFIED' });
    } else {
      send({ type: 'FRESH_DATA', payload: parseBody(text, request.responseType) });
    }
  } catch (err) {
    send({ type: 'ERROR', error: { message: errorMessage(err) } });
    return;
  }

  // Written after delivery so a slow or failing cache never delays or breaks the response.
  if (cache && cacheKey !== null) {
    await cache.put({ key: cacheKey, text, storedAt: startedAt }).catch(() => undefined);
  }
}

type Attempt =
  | { kind: 'ok'; text: string }
  | { kind: 'http'; status: number; retryAfter: number | null; error: SerializedError }
  | { kind: 'failed'; timedOut: boolean; error: SerializedError };

/** One pass over the network. Never throws; an abort surfaces as `failed`. */
async function attemptFetch(request: WorkerRequest, signal: AbortSignal): Promise<Attempt> {
  const timeout = request.timeout ?? null;
  const deadline = timeout !== null && timeout > 0 ? startDeadline(signal, timeout) : null;
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: buildHeaders(request),
      body: encodeBody(request.body),
      credentials: request.credentials,
      signal: deadline?.signal ?? signal,
    });
    // Reading the body is part of the request as far as a timeout is concerned: a response that
    // never finishes streaming is just as stuck as one that never arrives.
    const text = await response.text();
    if (response.ok) return { kind: 'ok', text };
    return {
      kind: 'http',
      status: response.status,
      retryAfter: parseRetryAfter(response.headers.get('Retry-After')),
      error: {
        message: `HTTP ${response.status} ${response.statusText}`.trim(),
        status: response.status,
        statusText: response.statusText,
        body: text,
      },
    };
  } catch (err) {
    const timedOut = deadline?.state.timedOut ?? false;
    return {
      kind: 'failed',
      timedOut,
      error: { message: timedOut ? `Request timed out after ${timeout} ms` : errorMessage(err) },
    };
  } finally {
    deadline?.release();
  }
}

type FailedAttempt = Exclude<Attempt, { kind: 'ok' }>;

function isRetryable(outcome: FailedAttempt, retry: RetryPolicy): boolean {
  // A connection that was refused or a request that ran out of time can succeed on a second try;
  // a 404 or a 401 will not, so only the configured statuses come back.
  return outcome.kind === 'failed' || retry.statuses.includes(outcome.status);
}

function backoffDelay(attempt: number, outcome: FailedAttempt, retry: RetryPolicy): number {
  // `Retry-After` is the server telling us when it will be ready; prefer it over guessing.
  const serverDelay = outcome.kind === 'http' ? outcome.retryAfter : null;
  const delay = serverDelay ?? retry.delay * 2 ** (attempt - 1);
  return Math.min(delay, retry.maxDelay);
}

/** Resolves after `ms`, or as soon as `signal` aborts, so teardown never waits out a backoff. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** `Retry-After` is either a number of seconds or an HTTP date. Returns milliseconds. */
function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

/**
 * An abort signal that follows `signal` and also aborts after `timeout` ms. The original signal is
 * left untouched, so a timeout stays distinguishable from a caller's abort.
 */
function startDeadline(signal: AbortSignal, timeout: number) {
  const controller = new AbortController();
  if (signal.aborted) controller.abort();
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });

  const state = { timedOut: false };
  const timer = setTimeout(() => {
    state.timedOut = true;
    controller.abort();
  }, timeout);

  return {
    signal: controller.signal,
    state,
    release: () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    },
  };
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
