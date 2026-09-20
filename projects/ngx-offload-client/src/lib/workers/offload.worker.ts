/// <reference lib="webworker" />
import { openDB } from 'idb';

type RequestBody = {
  apiUrl: string;
  cacheKey: string;
  APIMethod: 'GET' | 'POST';
  storeName:string;
};

// Initialize or open the IndexedDB database in the worker thread
const dbPromise = openDB('ngx-offload-cache-db', 1, {
  upgrade(db) {
    if (!db.objectStoreNames.contains('api-cache')) {
      db.createObjectStore('api-cache');
    }
  },
});

addEventListener('message', async (event: MessageEvent<RequestBody>) => {
  const { apiUrl, cacheKey, APIMethod } = event.data;

  try {
    const db = await dbPromise;

    // 1. Instant Cache Check: If data exists in IndexedDB, send it
    const cachedData = await db.get('api-cache', cacheKey);
    if (cachedData) {
      postMessage({ type: 'CACHE_HIT', payload: cachedData });
    }

    // 2. Offloaded Fetch & Heavy JSON Parsing
    const response = await fetch(apiUrl, { method: APIMethod });
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const freshData = await response.json();

    // 3. Update the IndexedDB store in the background
    await db.put('api-cache', freshData, cacheKey);

    // 4. Send the fresh payload to the main thread
    postMessage({ type: 'FRESH_DATA', payload: freshData });

  } catch (err) {
    postMessage({
      type: 'ERROR',
      error: err instanceof Error ? err.message : String(err)
    });
  }
});