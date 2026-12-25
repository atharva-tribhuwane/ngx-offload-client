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

* **Worker-based fetching:** fetching, parsing and caching run in a Web Worker. If the worker can't run, requests run on the main thread without caching, through the same API.
* **Stale-while-revalidate cache:** IndexedDB cache with expiry (`ttl`), a maximum entry count, and a `clearCache()` for logout.
* **Signal-based API:** read-only Angular Signals that work in zoneless apps.
* **No build setup:** the worker ships inside the package. There is nothing to add to `angular.json`.
* **SSR-safe:** on the server, resources stay `idle` and make no requests.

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

### Sending data

Other HTTP methods work the same way. Outside an injection context, for example in a click handler, pass an `injector` so the request is still cancelled when the component is destroyed:

```ts
import { Component, inject, Injector } from '@angular/core';
import { OffloadClient, OffloadResource } from 'ngx-offload-client';

@Component({ /* ... */ })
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

| Option        | Default                | Description                                                             |
| ------------- | ---------------------- | ----------------------------------------------------------------------- |
| `baseUrl`     | document base URI      | Prefix for relative request URLs.                                       |
| `headers`     | `{}`                   | Headers for every request. A function is called again for each request. |
| `credentials` | `'same-origin'`        | Default fetch `credentials` mode.                                       |
| `dbName`      | `'ngx-offload-client'` | IndexedDB database name.                                                |
| `maxEntries`  | `200`                  | Maximum cached responses; the oldest are evicted first. `0` = no limit. |
| `ttl`         | `null`                 | Maximum age of cached data in ms. `null` = never expires.               |

Register `provideOffloadClient()` in the application's root providers. `OffloadClient` is a root service, so providers in lazy routes are not used.

## API

### `OffloadClient.resource<T>(request, options?)`

**Request**

| Option         | Default               | Description                                                                                                                 |
| -------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `url`          | (required)            | Absolute, or relative to `baseUrl`.                                                                                         |
| `method`       | `'GET'`               | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`.                                                                                  |
| `headers`      | none                  | Merged over the configured headers.                                                                                         |
| `body`         | none                  | A string, `Blob`, `ArrayBuffer` or typed array is sent as-is; a `FormData` or `URLSearchParams` is encoded on the main thread first (neither can be posted to a worker); anything else is sent as JSON. |
| `credentials`  | from config           | Fetch `credentials` mode for this request.                                                                                  |
| `responseType` | `'json'`              | `'json'` or `'text'`. An empty JSON body becomes `null`.                                                                    |
| `cacheKey`     | `"GET <url>"` for GET | Other methods are cached only when a key is given. `false` disables caching.                                                |
| `ttl`          | from config           | Overrides the configured `ttl`.                                                                                             |

**Options**

| Option          | Description                                                                         |
| --------------- | ----------------------------------------------------------------------------------- |
| `injector`      | Cancels the resource when this injector is destroyed. Needed outside an injection context. |
| `manualCleanup` | Skips automatic cleanup. Call `destroy()` yourself.                                 |

**Returns an `OffloadResource<T>`**

| Member        | Description                                                                         |
| ------------- | ----------------------------------------------------------------------------------- |
| `value()`     | Latest data: cached first, then from the network. Kept when a request fails.        |
| `status()`    | `'idle'`, `'loading'`, `'resolved'` or `'error'`.                                   |
| `source()`    | `'cache'` or `'network'`: where `value()` came from.                                |
| `error()`     | An `OffloadError` when the latest request failed, otherwise `undefined`.            |
| `isLoading()` | `true` while a request is in flight (cached data may already be shown).             |
| `reload()`    | Runs the request again and cancels the one in flight.                               |
| `destroy()`   | Cancels the request and stops updates.                                              |

### `OffloadClient.clearCache()`

Deletes every cached response. Returns a `Promise<void>` that resolves once the cache is empty and **rejects if it could not be emptied** — including when the client's injector has already been destroyed, so a logout flow never mistakes "nothing happened" for "the cache is gone". On the server it resolves immediately, since there is no cache there.

### `OffloadError`

Extends `Error`. For HTTP errors (any non-2xx response) it also has `status`, `statusText` and `body` (the raw response text). For network, parse and worker failures, only `message` is set.

---

## Things to know

* **HttpClient interceptors don't apply.** Requests are made with `fetch` inside the worker. Use the `headers` config function for auth tokens.
* **Content Security Policy:** the worker is started from a `blob:` URL. If your app sets a CSP, allow `worker-src blob:`. If the browser blocks the worker anyway, requests run on the main thread without caching.
* **Each resource makes its own request.** Two components asking for the same URL make two requests; they share the cache entry.
* **Server-side rendering:** on the server, resources stay `idle`. The browser makes the request after hydration.

---

## Roadmap

- [x] **Phase 1 (1.0):** Web Worker offloading for REST APIs, IndexedDB caching and Angular Signals.
- [ ] **Phase 2:** Multi-tenant configuration (interceptors and guards handled in the worker).
- [ ] **Phase 3:** High-frequency streams (WebSockets and SSE) with background buffering and configurable UI update throttling.

---

## Development

```bash
npm install
npm test        # bundles the worker, then runs the unit tests (Vitest)
npm run build   # bundles the worker, then builds the library into dist/ngx-offload-client
npm run watch   # development build in watch mode
```

The worker ([offload.worker.ts](projects/ngx-offload-client/src/lib/workers/offload.worker.ts)) is type-checked and bundled together with `idb` by [scripts/build-worker.mjs](scripts/build-worker.mjs) into a generated `offload-worker.source.ts` file, which is not committed. The script runs automatically before `build`, `watch` and `test`. `watch` does not pick up worker changes: run `npm run build:worker` after editing worker or `core/` code.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit together.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) to get started, and please follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security problem, see [SECURITY.md](SECURITY.md).

Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
