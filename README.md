# ngx-offload-client

> Move network requests, JSON parsing and IndexedDB caching off Angular's main thread, and get the results back as Signals.

[![npm version](https://img.shields.io/npm/v/ngx-offload-client.svg)](https://www.npmjs.com/package/ngx-offload-client)
[![CI](https://github.com/atharva-tribhuwane/ngx-offload-client/actions/workflows/ci.yml/badge.svg)](https://github.com/atharva-tribhuwane/ngx-offload-client/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

---

## Why

Angular's `HttpClient` decodes and parses responses on the main thread. With a large payload, the browser has to stop, parse the string and write it to a cache while the UI waits. The result is dropped frames, frozen animations and slow responses to input.

## How it works

`ngx-offload-client` runs the whole request lifecycle in a background **Web Worker**:

1. **Instant loading:** the worker reads the last known response from an **IndexedDB** cache and sends it to your component's signal right away.
2. **Background revalidation:** at the same time, it fetches from your API, parses the response and updates the cache, all inside the worker.
3. **No redundant updates:** if the network response is byte-for-byte identical to the cached one, the data is not sent to the main thread again.

> **What stays on the main thread:** the parsed data still has to be copied across the thread boundary by `postMessage`. For very large payloads that copy costs about as much as `JSON.parse`. What moves off the main thread is the network handling, string decoding, cache reads and writes, and the comparison with the cached copy.

For the internals (message protocol, cache layout, build pipeline), see [ARCHITECTURE.md](ARCHITECTURE.md).

## Features

- **Worker-based fetching:** fetching, parsing and caching run in a Web Worker. If the worker can't run, requests run on the main thread without caching, through the same API.
- **Stale-while-revalidate cache:** IndexedDB cache with expiry (`ttl`), a maximum entry count, and a `clearCache()` for logout.
- **Signal-based API:** read-only Angular Signals that work in zoneless apps.
- **No build setup:** the worker ships inside the package. There is nothing to add to `angular.json`.
- **SSR-safe:** on the server, resources stay `idle` and make no requests.

---

## Installation

```bash
npm install ngx-offload-client
```

Requires Angular 21 and a browser with Web Workers and IndexedDB (all current browsers).

## Quick start

```ts
import { Component, inject } from '@angular/core';
import { OffloadClient } from 'ngx-offload-client';

interface User {
  id: number;
  name: string;
}

@Component({
  selector: 'app-users',
  template: `
    @if (users.isLoading()) {
      <p>Refreshing…</p>
    }
    @if (users.error(); as error) {
      <p>Failed: {{ error.message }}</p>
    }
    @for (user of users.value() ?? []; track user.id) {
      <p>{{ user.name }}</p>
    }
    <button (click)="users.reload()">Reload</button>
  `,
})
export class UsersComponent {
  private readonly client = inject(OffloadClient);

  readonly users = this.client.resource<User[]>({ url: '/api/users' });
}
```

The request starts as soon as `resource()` is called. If a cached copy exists, `value()` is filled from it first (`source()` is `'cache'`), then replaced by the network response (`source()` is `'network'`). If the request fails, `value()` keeps the last good data and `error()` explains what went wrong.

`resource()` must be called in an injection context, such as a field initializer. The request is cancelled when the component is destroyed.

### Reactive requests

Pass a function instead of an object and the request follows your signals:

```ts
export class ProductComponent {
  private readonly client = inject(OffloadClient);
  readonly id = input.required<string>();
  readonly page = signal(1);

  readonly product = this.client.resource<Product>(() => ({
    url: `/api/products/${this.id()}`,
    params: { page: this.page() },
  }));
}
```

Every time `id` or `page` changes the request runs again, cancelling the one in flight. `value()` keeps the previous data until the new response arrives, so the template never flashes empty, and `isLoading()` is `true` in the meantime.

A reactive request is read for the first time after Angular has set the component's inputs, not in the field initializer, so `input.required()` is safe to read in it. `isLoading()` is `true` from the start, and a change that lands before that first read is folded into it rather than causing a second request.

### Query parameters

```ts
readonly results = this.client.resource<Page<Product>>({
  url: '/api/products',
  params: { q: this.query(), page: 1, tag: ['new', 'sale'], archived: null },
});
```

`null` and `undefined` are left out, so optional filters need no branching. Keys are sorted before they are appended, so `{ page: 1, q: 'a' }` and `{ q: 'a', page: 1 }` hit the same cache entry.

### Retries and timeouts

```ts
provideOffloadClient({
  timeout: 10_000,
  retry: { attempts: 3, delay: 300 }, // 300 ms, 600 ms, 1200 ms
});
```

`timeout` bounds each attempt, not the request as a whole: three attempts with a 10 s timeout can take 30 s plus backoff before the resource reports an error.

Network failures and timeouts are always retried; HTTP responses only when the status is one of `408`, `425`, `429`, `500`, `502`, `503` or `504`. A `Retry-After` header wins over the computed backoff, capped at `maxDelay`.

A configured `retry` applies only to idempotent methods (`GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE`), so a `POST` is never sent twice behind your back. To retry one anyway, ask for it on the request:

```ts
this.client.resource({ url: '/api/orders', method: 'POST', body: order, retry: 2 });
```

Backoff delays are cancelled as soon as the resource is destroyed, so teardown never waits one out.

### Sending data

Other HTTP methods work the same way. Outside an injection context, for example in a click handler, pass an `injector` so the request is still cancelled when the component is destroyed:

```ts
import { Component, inject, Injector } from '@angular/core';
import { OffloadClient, OffloadResource } from 'ngx-offload-client';

@Component({/* ... */})
export class NewUserComponent {
  private readonly client = inject(OffloadClient);
  private readonly injector = inject(Injector);

  saved?: OffloadResource<User>;

  save(user: Omit<User, 'id'>) {
    this.saved = this.client.resource<User>(
      { url: '/api/users', method: 'POST', body: user },
      { injector: this.injector },
    );
  }
}
```

Only `GET` responses are cached by default. A request with another method is cached only when you give it a `cacheKey`.

### Cache modes

| Mode               | Reads the cache | Goes to the network | Writes the cache |
| ------------------ | --------------- | ------------------- | ---------------- |
| `'default'`        | yes             | yes                 | yes              |
| `'reload'`         | no              | yes                 | yes              |
| `'only-if-cached'` | yes             | no                  | no               |
| `'no-store'`       | no              | yes                 | no               |

```ts
// Pull-to-refresh: don't show the stale copy again, just fetch.
this.client.resource({ url: '/api/feed', cacheMode: 'reload' });

// Render instantly from disk, with no request at all.
this.client.resource({ url: '/api/feed', cacheMode: 'only-if-cached' });
```

`'only-if-cached'` resolves straight from IndexedDB with `source()` of `'cache'`, and reports a miss (or an entry past its `ttl`) as an `OffloadError` with `status` 504. It always misses in the main-thread fallback, which has no cache.

### Clearing the cache

```ts
await inject(OffloadClient).clearCache();
```

Cache keys are based on the URL, not on the user. Call `clearCache()` when the user logs out or changes, so the next user never sees the previous user's cached data.

---

## Configuration (optional)

```ts
import { provideOffloadClient } from 'ngx-offload-client';

bootstrapApplication(AppComponent, {
  providers: [
    provideOffloadClient({
      baseUrl: 'https://api.example.com/v1',
      headers: () => ({ Authorization: `Bearer ${getToken()}` }),
      ttl: 24 * 60 * 60 * 1000, // ignore cached data older than a day
      maxEntries: 200,
    }),
  ],
});
```

| Option             | Default                | Description                                                                    |
| ------------------ | ---------------------- | ------------------------------------------------------------------------------ |
| `baseUrl`          | document base URI      | Prefix for relative request URLs.                                              |
| `headers`          | `{}`                   | Headers for every request. A function is called again for each request.        |
| `credentials`      | `'same-origin'`        | Default fetch `credentials` mode.                                              |
| `dbName`           | `'ngx-offload-client'` | IndexedDB database name.                                                       |
| `maxEntries`       | `200`                  | Maximum cached responses; the oldest are evicted first. `0` = no limit.        |
| `ttl`              | `null`                 | Maximum age of cached data in ms. `null` = never expires.                      |
| `timeout`          | `null`                 | Abort a request after this many ms. `null` = wait indefinitely.                |
| `retry`            | `0`                    | Extra attempts for failed requests, or a full policy. Idempotent methods only. |
| `retryOnReconnect` | `false`                | Reload reads that failed offline when the browser comes back online.           |

Register `provideOffloadClient()` in the application's root providers. `OffloadClient` is a root service, so providers in lazy routes are not used.

## API

### `OffloadClient.resource<T>(request, options?)`

`request` is either an object or a function returning one. A function is re-read whenever a signal it touched changes, and the resource fetches again.

**Request**

| Option         | Default               | Description                                                                                                                                                                                             |
| -------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`          | (required)            | Absolute, or relative to `baseUrl`.                                                                                                                                                                     |
| `method`       | `'GET'`               | `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH` or `DELETE`. `GET` and `HEAD` reject a `body`.                                                                                                         |
| `params`       | none                  | Query parameters. Keys are sorted, `null`/`undefined` are dropped, arrays repeat the key, `Date` becomes ISO 8601.                                                                                      |
| `headers`      | none                  | Merged over the configured headers.                                                                                                                                                                     |
| `body`         | none                  | A string, `Blob`, `ArrayBuffer` or typed array is sent as-is; a `FormData` or `URLSearchParams` is encoded on the main thread first (neither can be posted to a worker); anything else is sent as JSON. |
| `credentials`  | from config           | Fetch `credentials` mode for this request.                                                                                                                                                              |
| `responseType` | `'json'`              | `'json'` or `'text'`. An empty JSON body becomes `null`.                                                                                                                                                |
| `cacheKey`     | `"GET <url>"` for GET | Other methods are cached only when a key is given. `false` disables caching.                                                                                                                            |
| `ttl`          | from config           | Overrides the configured `ttl`.                                                                                                                                                                         |
| `timeout`      | from config           | Abort this request after this many ms.                                                                                                                                                                  |
| `retry`        | from config           | `2`, or `{ attempts, delay, maxDelay, statuses }`. Set per request to retry a `POST` or `PATCH`.                                                                                                        |

**Options**

| Option          | Description                                                                                |
| --------------- | ------------------------------------------------------------------------------------------ |
| `injector`      | Cancels the resource when this injector is destroyed. Needed outside an injection context. |
| `manualCleanup` | Skips automatic cleanup. Call `destroy()` yourself.                                        |

**Returns an `OffloadResource<T>`**

| Member        | Description                                                                  |
| ------------- | ---------------------------------------------------------------------------- |
| `value()`     | Latest data: cached first, then from the network. Kept when a request fails. |
| `status()`    | `'idle'`, `'loading'`, `'resolved'` or `'error'`.                            |
| `source()`    | `'cache'` or `'network'`: where `value()` came from.                         |
| `error()`     | An `OffloadError` when the latest request failed, otherwise `undefined`.     |
| `isLoading()` | `true` while a request is in flight (cached data may already be shown).      |
| `reload()`    | Runs the request again and cancels the one in flight.                        |
| `destroy()`   | Cancels the request and stops updates.                                       |

### `OffloadClient.request<T>(request, options?)`

The same request pipeline as a promise, for code that has nowhere to put a signal: a route guard, a resolver, a form submit.

```ts
const user = await this.client.request<User>({ url: '/api/users/7' });

// Cancellable:
const controller = new AbortController();
const slow = this.client.request<Report>({ url: '/api/report' }, { signal: controller.signal });
controller.abort();
```

Caching, retries and timeouts behave exactly as they do for `resource()`, but the promise settles once, on the final result — a cached copy is not delivered separately. It rejects with an `OffloadError`, including on the server, where no request is made.

### `OffloadClient.invalidate(target)`

Drops cached responses after a mutation, without throwing away the whole cache:

```ts
await this.client.request({ url: '/api/users/7', method: 'PATCH', body: changes });

await this.client.invalidate({ url: '/api/users/7' }); // one entry
await this.client.invalidate({ prefix: '/api/users' }); // the whole collection
```

Pass the same request shape you would give `resource()` and the matching cache key is worked out for you, `params` included. A `{ prefix }` is resolved against `baseUrl` like any request URL and matches every cached `GET` response underneath it, so `{ prefix: '/api/users' }` covers `/api/users`, `/api/users/7` and `/api/users?page=2`. Invalidating a request that is not cached rejects, rather than quietly doing nothing, and so does invalidating after the client's injector has been destroyed.

### `OffloadClient.prefetch(request)`

Warms the cache for something the user has not asked for yet:

```ts
<a (mouseenter)="client.prefetch({ url: `/api/products/${id}` })" [routerLink]="...">
```

Resolves to whether the request succeeded, and never rejects, so it is safe to fire and forget. A cached copy that is still fresh is left alone, so prefetching the same target on every hover costs one request rather than one per hover. Success does not promise a cache entry: a request with no cache key, or one running on the main-thread fallback, has nowhere to store the response.

### `OffloadClient.clearCache()`

Deletes every cached response. Returns a `Promise<void>` that resolves once the cache is empty and **rejects if it could not be emptied** — including when the client's injector has already been destroyed, so a logout flow never mistakes "nothing happened" for "the cache is gone". On the server it resolves immediately, since there is no cache there.

### `OffloadError`

Extends `Error`. For HTTP errors (any non-2xx response) it also has `status`, `statusText` and `body` (the raw response text). For network, parse and worker failures, only `message` is set.

---

## Things to know

- **HttpClient interceptors don't apply.** Requests are made with `fetch` inside the worker. Use the `headers` config function for auth tokens.
- **Content Security Policy:** the worker is started from a `blob:` URL. If your app sets a CSP, allow `worker-src blob:`. If the browser blocks the worker anyway, requests run on the main thread without caching.
- **Identical reads share one request.** Two components asking for the same `GET`, `HEAD` or `OPTIONS` request (same URL, headers and options) at the same time make one network request between them. Other methods are never shared. On the main-thread fallback each request runs on its own.
- **Server-side rendering:** on the server, resources stay `idle`. The browser makes the request after hydration.

---

## Recipes

**Search as you type, with one request per term**

```ts
readonly term = signal('');
readonly results = this.client.resource<Product[]>(() => ({
  url: '/api/search',
  params: { q: this.term() },
  ttl: 60_000,
}));
```

Each new term cancels the request in flight and keeps the last results on screen. Repeating a term that is still cached answers from disk.

**Mutate, then refresh what it touched**

```ts
async archive(id: string) {
  await this.client.request({ url: `/api/users/${id}`, method: 'DELETE' });
  await this.client.invalidate({ prefix: '/api/users' });
  this.users.reload();
}
```

**Offline-first screen**

```ts
readonly feed = this.client.resource<Post[]>({ url: '/api/feed', cacheMode: 'only-if-cached' });
```

Renders from IndexedDB with no request at all. Pair it with a `'reload'` resource behind a refresh button.

**Show how stale the data is**

```ts
@if (feed.source() === 'cache') {
  <p>Showing data from {{ feed.updatedAt() | date: 'short' }}</p>
}
```

---

## Roadmap

- [x] **Phase 1 (1.0):** Web Worker offloading for REST APIs, IndexedDB caching and Angular Signals.
- [x] **Phase 1.5:** Reactive requests, query parameters, timeouts, retries with backoff, request deduplication, cache modes, targeted invalidation, prefetching and a promise API.
- [ ] **Phase 2:** Multi-tenant configuration (interceptors and guards handled in the worker).
- [ ] **Phase 3:** High-frequency streams (WebSockets and SSE) with background buffering and configurable UI update throttling.

---

## Development

```bash
npm install
npm test        # bundles the worker, then runs the unit tests (Vitest)
npm run build   # bundles the worker, then builds the library into dist/ngx-offload-client
npm run watch   # development build in watch mode
npm run format  # format projects/ and scripts/ with Prettier (CI checks this)
```

The worker ([offload.worker.ts](projects/ngx-offload-client/src/lib/workers/offload.worker.ts)) is type-checked and bundled together with `idb` by [scripts/build-worker.mjs](scripts/build-worker.mjs) into a generated `offload-worker.source.ts` file, which is not committed. The script runs automatically before `build`, `watch` and `test`. `watch` does not pick up worker changes: run `npm run build:worker` after editing worker or `core/` code.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit together.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) to get started, and please follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security problem, see [SECURITY.md](SECURITY.md).

Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
