# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-26

### Added

- Reactive requests: `resource()` accepts `() => OffloadRequest` and re-fetches whenever a signal it reads changes, keeping the previous value until the new response arrives.
- `params`: query strings with sorted keys (so equivalent parameters share a cache key), array values, `Date` values and dropped `null`/`undefined`.
- `timeout`, per request or as a default, covering the response body as well as the response.
- `retry`: extra attempts with exponential backoff, honouring `Retry-After`. Applied to idempotent methods by default; opt a `POST` in per request.
- Request deduplication: identical concurrent reads share one network request, matched on method, URL, response type, credentials mode and headers.
- `cacheMode`: `'default'`, `'reload'`, `'only-if-cached'` (status 504 on a miss) and `'no-store'`.
- `OffloadClient.request()`: the same pipeline as a promise, with `AbortSignal` support.
- `OffloadClient.prefetch()`: warms the cache without delivering anything and without throwing.
- `OffloadClient.invalidate()`: drops one cached response, or every response under a URL prefix.
- `retryOnReconnect` (default `false`): when enabled, a read that failed with no HTTP response reloads itself once the browser is back online.
- `HEAD` and `OPTIONS` methods; a body on `GET` or `HEAD` is now rejected with a message pointing at `params`.
- `OffloadResource.updatedAt()` and `hasValue()`.

### Fixed

- Overflow eviction could delete the cache entry it had just written, because `storedAt` is the request's start time and a slow response can be the oldest row in the index.
- `FormData` and `URLSearchParams` bodies were `JSON.stringify`'d into `{}`. Neither type can be posted to a worker, so both are now encoded on the main thread into the `multipart/form-data` or `application/x-www-form-urlencoded` body `fetch` would have sent, boundary included.
- A `clearCache()` promise never settled if the client was destroyed while it was in flight, and resolved — reporting success for a cache it had not touched — if the client was already destroyed. It now rejects in both cases.
- A worker that died with requests in flight had every one of them re-sent on the main thread, including a `POST` or `PATCH` the worker may already have sent. Only idempotent methods are repeated now; the rest fail with an error that says so. A worker that never started, such as one blocked by CSP, has sent nothing, so its pending requests are all re-sent.
- The client could start a new worker after its injector was destroyed, leaving one running with nothing to terminate it.
- A worker reply that failed to deserialize (`messageerror`) left the resource loading forever; it now falls back to the main thread like any other dead worker.
- `clearCache()` and `invalidate()` reported success when the worker died before running them, although the entries were still in IndexedDB and would be served again.
- `clearCache()` and `invalidate()` left in-flight requests joinable, so a request made just after a logout could share one that started before it and be handed the previous user's data. Those requests are no longer shared, though they still finish for the callers that asked.
- A response fetched before an `invalidate()` could be written back to IndexedDB after it, putting the stale entry straight back. `invalidate()` now records when each key and prefix was dropped, the way `clearCache()` already did for the whole cache.
- `invalidate()` resolved without doing anything once the client's injector was destroyed, so code that invalidates after a mutation was told stale data was gone while it was still in IndexedDB. It rejects now, like `clearCache()`.
- After the worker fell back to the main thread, `clearCache()` and `invalidate()` resolved without touching IndexedDB, so entries the worker had written survived a logout. The fallback now edits IndexedDB itself.
- A config field passed as `undefined` erased its default: `provideOffloadClient({ maxEntries: undefined })` turned eviction off. Such fields now keep their defaults.

## [1.0.0] - 2026-12-06

First public release.

### Added

- `OffloadClient.resource()`: runs an HTTP request in a Web Worker and exposes the result as read-only signals (`value`, `status`, `error`, `source`, `isLoading`) with `reload()` and `destroy()`.
- Stale-while-revalidate IndexedDB cache: cached data is shown first, then replaced by the network response. Identical responses are detected and not re-sent to the main thread.
- Cache options: `ttl`, `maxEntries` (oldest entries evicted first), custom `cacheKey` per request, and `OffloadClient.clearCache()`.
- `provideOffloadClient()` for `baseUrl`, default headers (static or computed per request), `credentials`, `dbName`, `maxEntries` and `ttl`.
- `OffloadError` with `status`, `statusText` and `body` for HTTP errors.
- Main-thread fallback (without caching) when Web Workers are unavailable or the worker is blocked, for example by a Content Security Policy.
- Automatic cancellation when the owning component or injector is destroyed.
- Server-side rendering support: resources stay `idle` on the server.

[Unreleased]: https://github.com/atharva-tribhuwane/ngx-offload-client/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/atharva-tribhuwane/ngx-offload-client/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/atharva-tribhuwane/ngx-offload-client/releases/tag/v1.0.0
