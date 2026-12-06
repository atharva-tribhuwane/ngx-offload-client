/// <reference lib="webworker" />
/*
 * Worker entry point. Not compiled by ng-packagr: scripts/build-worker.mjs bundles it (with idb)
 * into offload-worker.source.ts, which the library starts from a Blob URL.
 */
import { executeRequest, ResponseCache } from '../core/execute-request';
import { MainToWorker, OffloadEvent, WorkerRequest, WorkerToMain } from '../core/protocol';
import { openIdbCache } from './idb-cache';

let cachePromise: Promise<ResponseCache | null> = Promise.resolve(null);
const controllers = new Map<number, AbortController>();

addEventListener('message', (event: MessageEvent<MainToWorker>) => {
  const message = event.data;
  switch (message.type) {
    case 'CONFIGURE':
      cachePromise = openIdbCache(message.dbName, message.maxEntries);
      break;
    case 'REQUEST':
      void handleRequest(message.id, message.request);
      break;
    case 'ABORT':
      controllers.get(message.id)?.abort();
      controllers.delete(message.id);
      break;
    case 'CLEAR':
      void handleClear(message.id);
      break;
  }
});

async function handleRequest(id: number, request: WorkerRequest): Promise<void> {
  const controller = new AbortController();
  controllers.set(id, controller);
  try {
    const cache = await cachePromise;
    await executeRequest(request, cache, controller.signal, (event) => reply(id, event));
  } finally {
    controllers.delete(id);
  }
}

async function handleClear(id: number): Promise<void> {
  try {
    await (await cachePromise)?.clear();
    reply(id, { type: 'CLEARED' });
  } catch (err) {
    reply(id, {
      type: 'ERROR',
      error: { message: err instanceof Error ? err.message : String(err) },
    });
  }
}

function reply(id: number, event: OffloadEvent): void {
  const message: WorkerToMain = { ...event, id };
  postMessage(message);
}
