import { executeRequest } from './core/execute-request';
import {
  IDEMPOTENT_METHODS,
  InvalidateTarget,
  isTerminal,
  MainToWorker,
  OffloadEvent,
  WorkerRequest,
  WorkerToMain,
} from './core/protocol';
import { OFFLOAD_WORKER_SOURCE } from './workers/offload-worker.source';

export type OffloadListener = (event: OffloadEvent) => void;

export interface Transport {
  /** Starts a request. Returns a function that aborts it. */
  send(request: WorkerRequest, listener: OffloadListener): () => void;
  /** Removes one cache entry, or every entry under a key prefix. */
  invalidate(target: InvalidateTarget): Promise<void>;
  clearCache(): Promise<void>;
  destroy(): void;
}

export interface TransportOptions {
  dbName: string;
  maxEntries: number;
}

/** Uses a Blob-URL worker when possible, otherwise runs requests on the main thread without caching. */
export function createTransport(options: TransportOptions): Transport {
  if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined') {
    try {
      return new WorkerTransport(options);
    } catch {
      // e.g. a CSP without `worker-src blob:` that throws synchronously.
    }
  }
  return new MainThreadTransport();
}

interface Pending {
  listener: OffloadListener;
  /** Unset for CLEAR. */
  request?: WorkerRequest;
  /** Set once the request has been re-sent through the fallback. */
  abort?: () => void;
}

class WorkerTransport implements Transport {
  private readonly scriptUrl: string;
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private fallback: MainThreadTransport | null = null;
  private nextId = 1;
  /** Set by the worker's READY message. Until then it has not run, so nothing has been sent. */
  private started = false;

  constructor(options: TransportOptions) {
    this.scriptUrl = URL.createObjectURL(
      new Blob([OFFLOAD_WORKER_SOURCE], { type: 'text/javascript' }),
    );
    try {
      this.worker = new Worker(this.scriptUrl);
    } catch (err) {
      URL.revokeObjectURL(this.scriptUrl);
      throw err;
    }
    this.worker.addEventListener('message', (event: MessageEvent<WorkerToMain>) => {
      if (event.data.type === 'READY') {
        this.started = true;
        return;
      }
      const { id, ...rest } = event.data;
      const offloadEvent = rest as OffloadEvent;
      const entry = this.pending.get(id);
      if (!entry) return;
      if (isTerminal(offloadEvent)) this.pending.delete(id);
      entry.listener(offloadEvent);
    });
    // A blocked worker (e.g. by CSP) reports here, not by throwing in the constructor.
    this.worker.addEventListener('error', () => this.switchToMainThread());
    // A reply that fails to deserialize is lost, and with it the only event the resource was
    // waiting for, so treat it like a dead worker and re-run everything on the main thread.
    this.worker.addEventListener('messageerror', () => this.switchToMainThread());
    this.post({ type: 'CONFIGURE', dbName: options.dbName, maxEntries: options.maxEntries });
  }

  send(request: WorkerRequest, listener: OffloadListener): () => void {
    if (this.fallback) return this.fallback.send(request, listener);
    const id = this.nextId++;
    this.pending.set(id, { listener, request });
    try {
      this.post({ type: 'REQUEST', id, request });
    } catch (err) {
      // e.g. DataCloneError for a non-cloneable body.
      this.pending.delete(id);
      throw err;
    }
    return () => {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.abort) entry.abort();
      else this.post({ type: 'ABORT', id });
    };
  }

  invalidate(target: InvalidateTarget): Promise<void> {
    if (this.fallback) return this.fallback.invalidate(target);
    return this.cacheOp((id) => ({ type: 'INVALIDATE', id, ...target }));
  }

  clearCache(): Promise<void> {
    if (this.fallback) return this.fallback.clearCache();
    return this.cacheOp((id) => ({ type: 'CLEAR', id }));
  }

  /** Sends a cache message and resolves when the worker reports back. */
  private cacheOp(build: (id: number) => MainToWorker): Promise<void> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        listener: (event) =>
          event.type === 'ERROR' ? reject(new Error(event.error.message)) : resolve(),
      });
      this.post(build(id));
    });
  }

  destroy(): void {
    this.fallback?.destroy();
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      // A request listener belongs to a resource that is being torn down too, but a cache
      // operation is awaited by application code that would otherwise never be resumed.
      if (!entry.request) {
        entry.listener({
          type: 'ERROR',
          error: { message: 'The offload transport was destroyed before the operation finished' },
        });
      }
    }
    this.worker.terminate();
    URL.revokeObjectURL(this.scriptUrl);
  }

  /**
   * Runs future requests on the main thread, without caching, and re-sends the pending ones that
   * can be repeated safely: all of them if the worker never started, otherwise only idempotent ones.
   */
  private switchToMainThread(): void {
    if (this.fallback) return;
    this.worker.terminate();
    URL.revokeObjectURL(this.scriptUrl);
    const fallback = (this.fallback = new MainThreadTransport());
    for (const [id, entry] of this.pending) {
      if (!entry.request) {
        this.pending.delete(id);
        // The worker died before it touched IndexedDB, so the entries are still there and a
        // later worker will serve them again. Reporting success would tell a logout flow that
        // the previous user's cached responses were gone when they were not.
        entry.listener({
          type: 'ERROR',
          error: { message: 'The offload worker stopped before the cache operation ran' },
        });
        continue;
      }
      if (this.started && !IDEMPOTENT_METHODS.includes(entry.request.method)) {
        // The worker was running, so it may have sent this already, and repeating a POST or
        // PATCH could place a second order. Report it and let the caller decide. A worker that
        // never started (blocked by CSP) sent nothing, so its requests are safe to re-send.
        this.pending.delete(id);
        entry.listener({
          type: 'ERROR',
          error: {
            message:
              `The offload worker stopped while a ${entry.request.method} request was in flight. ` +
              'It may already have been sent, so it was not repeated.',
          },
        });
        continue;
      }
      entry.abort = fallback.send(entry.request, (event) => {
        if (isTerminal(event)) this.pending.delete(id);
        entry.listener(event);
      });
    }
  }

  private post(message: MainToWorker): void {
    this.worker.postMessage(message);
  }
}

class MainThreadTransport implements Transport {
  private readonly controllers = new Set<AbortController>();

  send(request: WorkerRequest, listener: OffloadListener): () => void {
    const controller = new AbortController();
    this.controllers.add(controller);
    void executeRequest(request, null, controller.signal, listener).finally(() =>
      this.controllers.delete(controller),
    );
    return () => controller.abort();
  }

  // The fallback has no cache, so there is nothing to remove.
  async invalidate(_target: InvalidateTarget): Promise<void> {}

  async clearCache(): Promise<void> {}

  destroy(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
}
