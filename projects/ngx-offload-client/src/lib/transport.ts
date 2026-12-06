import { executeRequest } from './core/execute-request';
import {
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
      const { id, ...rest } = event.data;
      const offloadEvent = rest as OffloadEvent;
      const entry = this.pending.get(id);
      if (!entry) return;
      if (isTerminal(offloadEvent)) this.pending.delete(id);
      entry.listener(offloadEvent);
    });
    // A blocked worker (e.g. by CSP) reports here, not by throwing in the constructor.
    this.worker.addEventListener('error', () => this.switchToMainThread());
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

  clearCache(): Promise<void> {
    if (this.fallback) return this.fallback.clearCache();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        listener: (event) =>
          event.type === 'ERROR' ? reject(new Error(event.error.message)) : resolve(),
      });
      this.post({ type: 'CLEAR', id });
    });
  }

  destroy(): void {
    this.fallback?.destroy();
    this.pending.clear();
    this.worker.terminate();
    URL.revokeObjectURL(this.scriptUrl);
  }

  /** Runs pending and future requests on the main thread, without caching. */
  private switchToMainThread(): void {
    if (this.fallback) return;
    this.worker.terminate();
    URL.revokeObjectURL(this.scriptUrl);
    const fallback = (this.fallback = new MainThreadTransport());
    for (const [id, entry] of this.pending) {
      if (!entry.request) {
        this.pending.delete(id);
        entry.listener({ type: 'CLEARED' });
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

  async clearCache(): Promise<void> {}

  destroy(): void {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
}
