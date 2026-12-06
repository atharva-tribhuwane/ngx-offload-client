# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/atharva-tribhuwane/ngx-offload-client/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/atharva-tribhuwane/ngx-offload-client/releases/tag/v1.0.0
