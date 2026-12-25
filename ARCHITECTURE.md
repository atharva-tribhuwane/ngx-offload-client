# ngx-offload-client — Architecture & Flow

This document explains how the library works internally: which file does what, how a request travels from a component to the network and back, how caching works, and how the worker gets built and shipped. For usage, see [README.md](README.md).

---

## 1. The big picture

The library moves HTTP fetching, response decoding/parsing and IndexedDB caching off Angular's main thread into a **Web Worker**, and hands the results back to components as **Angular Signals**.

```
┌──────────────────────────── MAIN THREAD ────────────────────────────┐        ┌──────────────── WEB WORKER (Blob URL) ────────────────┐
│                                                                     │        │                                                       │
│  Component                                                          │        │  offload.worker.ts  (message router)                  │
│     │ client.resource({ url: '/api/users' })                        │        │     │                                                 │
│     ▼                                                               │        │     ▼                                                 │
│  OffloadClient  (offload-client.ts)                                 │        │  executeRequest()  (core/execute-request.ts)          │
│     │ resolveRequest(): absolute URL, headers, cacheKey, ttl        │        │     │  1. read cache  ──► IdbCache (idb-cache.ts)     │
│     ▼                                                               │        │     │  2. fetch()     ──► network                     │
│  OffloadResourceRef  ── signals: value/status/error/source          │        │     │  3. compare / parse                             │
│     ▲                                                               │        │     │  4. write cache ──► IdbCache                    │
│     │ OffloadEvent callbacks                                        │        │     ▼                                                 │
│  Transport  (transport.ts)                                          │ post   │  reply(id, event)                                     │
│     WorkerTransport ───────────── MainToWorker messages ────────────┼──────► │                                                       │
│                     ◄──────────── WorkerToMain messages ────────────┼─────── │                                                       │
│     MainThreadTransport (fallback, no worker, no cache)             │Message │                                                       │
└─────────────────────────────────────────────────────────────────────┘        └───────────────────────────────────────────────────────┘
                     Both sides share the message types in core/protocol.ts
```

Key ideas:

- **Stale-while-revalidate.** If a cached response exists, it is shown immediately (`CACHE_HIT`), then the network response replaces it (`FRESH_DATA`), or confirms it (`NOT_MODIFIED`).
- **One shared core.** The request lifecycle (`executeRequest`) is plain TypeScript with no Angular or worker dependencies. The worker runs it with an IndexedDB cache; the fallback runs it on the main thread with no cache.
- **Zero consumer setup.** The worker is pre-bundled into a JavaScript **string** at build time and started from a `Blob` URL at runtime, so apps don't need to configure anything in `angular.json`.

---

## 2. File map

### Repository layout

```
ngx-offload-client/
├── README.md                      User-facing docs (also copied into dist on build)
├── ARCHITECTURE.md                This file
├── CHANGELOG.md                   Release notes (also copied into dist on build)
├── CONTRIBUTING.md                Dev setup, conventions, release steps
├── CODE_OF_CONDUCT.md / SECURITY.md
├── LICENSE
├── .github/                       CI workflow (test + build), issue and PR templates
├── package.json                   Workspace scripts + dev dependencies (NOT the published package.json)
├── angular.json                   Angular CLI workspace: build (ng-packagr) and test (vitest) targets
├── tsconfig.json                  Root TS config; references lib, spec and worker configs
├── scripts/
│   └── build-worker.mjs           Type-checks and bundles the worker into a string module
└── projects/ngx-offload-client/   The library itself
    ├── package.json               The PUBLISHED package.json (name, version, peer deps)
    ├── ng-package.json            ng-packagr config: entry = src/public-api.ts, output = dist/
    ├── tsconfig.lib.json          Library compile config (excludes worker-only files)
    ├── tsconfig.lib.prod.json     Prod build: partial compilation mode, no declaration maps
    ├── tsconfig.spec.json         Test compile config (vitest globals)
    ├── tsconfig.worker.json       Type-checks the worker against the `webworker` lib (no DOM)
    └── src/
        ├── public-api.ts          Everything the package exports
        └── lib/
            ├── config.ts                   Config interface, defaults, DI token, provideOffloadClient()
            ├── offload-client.ts           OffloadClient service + OffloadResourceRef (signals)
            ├── offload-error.ts            OffloadError class
            ├── transport.ts                WorkerTransport / MainThreadTransport
            ├── transport.spec.ts           Tests for the worker-failure fallback
            ├── core/
            │   ├── protocol.ts             Message types shared by main thread and worker
            │   ├── execute-request.ts      Stale-while-revalidate request lifecycle
            │   └── execute-request.spec.ts Tests for the lifecycle
            ├── offload-client.spec.ts      Tests for the service/resource
            └── workers/
                ├── offload.worker.ts       Worker entry point (message router)
                ├── idb-cache.ts            IndexedDB-backed ResponseCache (uses `idb`)
                ├── idb-cache.spec.ts       Tests for ignoring writes after clear()
                └── offload-worker.source.ts  AUTO-GENERATED, git-ignored: the bundled worker as a string
```

### What each source file is for

| File | Runs on | Responsibility |
|---|---|---|
| [public-api.ts](projects/ngx-offload-client/src/public-api.ts) | — | Public surface: `OffloadClient`, `provideOffloadClient`, `OffloadError` and the public types. Anything not exported here is internal. |
| [config.ts](projects/ngx-offload-client/src/lib/config.ts) | Main | `OffloadClientConfig` interface, `DEFAULT_CONFIG`, the `OFFLOAD_CLIENT_CONFIG` injection token (defaults to `DEFAULT_CONFIG` via a root factory, so config is optional), and `provideOffloadClient()` which shallow-merges user config over the defaults. |
| [offload-client.ts](projects/ngx-offload-client/src/lib/offload-client.ts) | Main | `OffloadClient` (root service): turns a user-friendly `OffloadRequest` into a fully resolved `WorkerRequest`, lazily creates the transport, and creates resources. `OffloadResourceRef`: holds the signals and maps incoming events to signal updates. |
| [offload-error.ts](projects/ngx-offload-client/src/lib/offload-error.ts) | Main | `OffloadError extends Error`. Rebuilt from a `SerializedError` (real `Error` objects can't cross `postMessage` cleanly). Carries `status`, `statusText`, `body`. |
| [params.ts](projects/ngx-offload-client/src/lib/params.ts) | Main | `withParams()`: appends `params` to a URL with sorted keys, so equivalent parameters produce one cache key. |
| [retry.ts](projects/ngx-offload-client/src/lib/retry.ts) | Main | `resolveRetry()`: expands the `OffloadRetry` shorthand into the `RetryPolicy` the worker runs on. |
| [transport.ts](projects/ngx-offload-client/src/lib/transport.ts) | Main | The `Transport` abstraction (`send`, `invalidate`, `clearCache`, `destroy`) and its two implementations. `createTransport()` picks one. |
| [core/protocol.ts](projects/ngx-offload-client/src/lib/core/protocol.ts) | Both | The contract between threads: `WorkerRequest`, `MainToWorker`, `OffloadEvent`, `WorkerToMain`, `SerializedError`, and `isTerminal()`. Everything must be structured-cloneable. |
| [core/execute-request.ts](projects/ngx-offload-client/src/lib/core/execute-request.ts) | Both | `executeRequest()`: the cache → fetch → compare → cache-write lifecycle, including the retry loop and the timeout deadline. Also defines the `ResponseCache` interface and `CacheEntry`, plus body/header encoding helpers. |
| [core/inflight.ts](projects/ngx-offload-client/src/lib/core/inflight.ts) | Worker | `InflightRequests`: one network request per `dedupeKey()`, fanned out to every listener, aborted when the last one leaves, unshared when its cache entry is removed. |
| [workers/offload.worker.ts](projects/ngx-offload-client/src/lib/workers/offload.worker.ts) | Worker | Worker entry. Routes `CONFIGURE` / `REQUEST` / `ABORT` / `CLEAR` / `INVALIDATE` messages, keeps a detach function per request id, and replies with `{ ...event, id }`. |
| [workers/idb-cache.ts](projects/ngx-offload-client/src/lib/workers/idb-cache.ts) | Worker | `openIdbCache()` + `IdbCache`: the IndexedDB implementation of `ResponseCache`, with schema upgrade, LRU-style eviction by `storedAt`, and graceful failure (returns `null`). |
| `workers/offload-worker.source.ts` | Main | **Generated.** `export const OFFLOAD_WORKER_SOURCE = "<minified worker JS>"`. Imported by `transport.ts`. Never edit; never commit. |
| [scripts/build-worker.mjs](scripts/build-worker.mjs) | Build | Runs `tsc -p tsconfig.worker.json` (type-check only), then esbuild-bundles `offload.worker.ts` + `idb` into a minified IIFE and writes it out as the string module above. |

### Why the worker files are excluded from the library build

`tsconfig.lib.json` excludes `offload.worker.ts` and `idb-cache.ts`. ng-packagr never compiles them directly; they only reach the package **inside** the generated string. This is also why `idb` is a **devDependency**: it's bundled into the worker string, so consumers never install it.

`tsconfig.worker.json` type-checks the worker against `lib: ["es2022", "webworker"]` (no DOM), so worker code can't accidentally use `document`, `window`, etc.

`core/` is shared: the worker bundle includes its own copy of `execute-request.ts` and `protocol.ts`, and the library build includes another copy for `MainThreadTransport` and the types.

---

## 3. Layers

```
┌─────────────────────────────────────────────────────────────┐
│ Public API      OffloadClient.resource() / clearCache()     │  offload-client.ts, config.ts, offload-error.ts
│                 OffloadResource<T> signals                  │
├─────────────────────────────────────────────────────────────┤
│ Transport       WorkerTransport | MainThreadTransport       │  transport.ts
│                 id ↔ listener bookkeeping, abort, crash     │
├─────────────────────────────────────────────────────────────┤
│ Protocol        MainToWorker / WorkerToMain / OffloadEvent  │  core/protocol.ts
├─────────────────────────────────────────────────────────────┤
│ Core            executeRequest(request, cache, signal, emit)│  core/execute-request.ts
├─────────────────────────────────────────────────────────────┤
│ Storage         ResponseCache → IdbCache (IndexedDB)        │  workers/idb-cache.ts
└─────────────────────────────────────────────────────────────┘
```

Each layer only talks to the one below it through a small interface (`Transport`, the protocol messages, `ResponseCache`). That's what lets the same core run in the worker or on the main thread, and what makes `executeRequest` testable with a fake cache and a mocked `fetch`.

---

## 4. Request flow, step by step

### 4.1 Setup (optional)

```ts
bootstrapApplication(App, {
  providers: [provideOffloadClient({ baseUrl: '/api', ttl: 60_000 })],
});
```

`provideOffloadClient()` registers `{ ...DEFAULT_CONFIG, ...config }` under `OFFLOAD_CLIENT_CONFIG`. Without it, the token's root factory returns `DEFAULT_CONFIG`:

| Option | Default | Used where |
|---|---|---|
| `baseUrl` | document base URI | `OffloadClient.resolveUrl()` |
| `headers` | `{}` (object or function) | `OffloadClient.resolveRequest()`; a function is called **per request** |
| `credentials` | `'same-origin'` | passed to `fetch` |
| `dbName` | `'ngx-offload-client'` | sent to the worker in `CONFIGURE` |
| `maxEntries` | `200` (`0` = unlimited) | sent to the worker in `CONFIGURE` |
| `ttl` | `null` (never expires) | per-request default, overridable |

### 4.2 Component creates a resource

```ts
users = inject(OffloadClient).resource<User[]>({ url: 'users' });
```

Inside `OffloadClient.resource()`:

1. **Cleanup wiring.** Unless `manualCleanup` is set, it needs a `DestroyRef`: from `options.injector`, or from the current injection context (`assertInInjectionContext` throws otherwise). When that injector is destroyed (e.g. the component), `ref.destroy()` runs.
2. **SSR check.** On the server (`isPlatformBrowser` false), `start` is `null`, so the resource never starts and stays `idle`.
3. Creates an `OffloadResourceRef<T>`, whose constructor immediately calls `reload()`.

### 4.3 `reload()` starts the request

In `OffloadResourceRef.reload()`:

1. Cancels any in-flight request (`cancel()`).
2. Sets `status = 'loading'`, clears `error`. **`value` is kept**, so the UI shows previous data while refreshing.
3. Creates a fresh `token = {}` and stores it in `current`. Every event callback checks `this.current === token`; events for an older, superseded request are silently dropped. This guards against races after `reload()`.
4. Calls `start(listener)` → `OffloadClient.send()`.

### 4.4 Resolving the request (main thread)

`OffloadClient.resolveRequest()` converts `OffloadRequest` → `WorkerRequest`:

| Field | Rule |
|---|---|
| `method` | defaults to `'GET'` |
| `url` | `resolveUrl()`: absolute URLs (`https:`, `data:`…) pass through; otherwise joined with `baseUrl` (trimming duplicate slashes; protocol-relative `//host` skips `baseUrl`) and resolved against `document.baseURI`. **Must** happen on the main thread, because inside a Blob worker the base URL is `blob:…`, and relative URLs would break. |
| `headers` | `{ ...configHeaders, ...request.headers }`; a header function is evaluated now, so a fresh auth token is picked up each request. |
| `cacheKey` | `false` → `null` (no cache). Given string → used. Otherwise `"GET <absolute url>"` for GET, `null` for other methods. |
| `credentials` | request → config |
| `responseType` | defaults to `'json'` |
| `ttl` | request value if not `undefined` (so `null` is a valid override) → config |

A `FormData` or `URLSearchParams` body is encoded into a `Blob` by [core/body.ts](projects/ngx-offload-client/src/lib/core/body.ts) before the request is posted, because neither type is structured-cloneable. The encoding follows the `multipart/form-data` serializer in the HTML standard (line breaks in names and text values become CRLF), and the boundary is lowercase: `fetch` reads the `Content-Type` off `blob.type`, which the `Blob` constructor lowercases, so a boundary with capitals would not match the one written into the body.

If anything throws here or while posting (e.g. `DataCloneError` for a body holding a function), `send()` catches it and delivers an `ERROR` event instead of throwing, so the resource ends in `status = 'error'`.

### 4.5 Transport selection (first use only)

The transport is created **lazily** on first `send()`/`clearCache()` through the `transport` getter, and shared by all resources (`OffloadClient` is a root singleton).

`createTransport()`:

```
Worker and Blob exist?
 ├─ yes → try new WorkerTransport()
 │         ├─ ok    → use it
 │         ├─ throws          → MainThreadTransport
 │         └─ fires `error` later (e.g. CSP blocks blob: workers)
 │                  → WorkerTransport switches itself to a MainThreadTransport
 └─ no  → MainThreadTransport
```

`WorkerTransport` constructor:

1. `URL.createObjectURL(new Blob([OFFLOAD_WORKER_SOURCE]))` → `new Worker(blobUrl)`.
2. Attaches a `message` listener (routes replies by id) and an `error` listener. Most browsers report a blocked or failed worker with this event instead of throwing in the constructor. On `error`, the worker is terminated, a `MainThreadTransport` takes over, and every later `send()`/`clearCache()` goes to it. If the worker never posted `READY` (it never ran, e.g. blocked by CSP), every pending request is re-sent through it, since none can have gone out. Otherwise only pending **idempotent** requests (`GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE`) are re-sent; a pending `POST` or `PATCH` is failed with an `ERROR` instead, because the worker may already have sent it and a repeat could place a second order.
3. Posts `CONFIGURE { dbName, maxEntries }` **before any request**. `postMessage` is ordered, so the worker always configures its cache first.

### 4.6 Sending to the worker

`WorkerTransport.send()`:

1. Allocates `id = nextId++`, stores `pending.set(id, { listener, request })`.
2. Posts `REQUEST { id, request }`.
3. Returns an abort function: if the id is still pending, remove it and post `ABORT { id }` (or, after a fallback, abort its main-thread copy).

### 4.7 Inside the worker

`offload.worker.ts` on `REQUEST`:

1. Computes `dedupeKey(request)` and joins the matching in-flight request, or starts one. The join is **synchronous**, so an `ABORT` that arrives while IndexedDB is still opening still works. Only read-only methods get a key; everything else runs on its own.
2. The shared run awaits `cachePromise` (set by `CONFIGURE` to `openIdbCache(...)`; resolves to `null` if IndexedDB is unavailable).
3. Calls `executeRequest(request, cache, signal, emit)`, where `emit` fans events out to every id waiting on that key.
4. Stores a detach function under `id`, and removes it on the terminal event. `ABORT` detaches; the shared `fetch` is aborted only when the last listener has left.

On `CLEAR` and `INVALIDATE` it first calls `inflight.unshare(...)`, synchronously, before the cache operation is awaited: every in-flight request whose cache entry the operation covers stops being joinable, so a request made after a logout or an invalidation cannot attach to one that started before it and be handed the data that was just removed. The running requests themselves are not aborted — their listeners asked before the operation and are owed an answer — and `IdbCache` separately refuses to write their responses back (§7).

### 4.8 `executeRequest()`: the core lifecycle

```
                 ┌─────────────────────────────────────┐
                 │ cache && cacheKey ?                 │
                 └───────────────┬─────────────────────┘
                     yes         │          no
          ┌──────────────────────┘          └──────────────┐
          ▼                                                │
  cache.get(key)  (read errors → treated as miss)          │
          │                                                │
  entry exists AND (ttl null OR age ≤ ttl)?                │
     │ yes                         │ no / expired          │
     ▼                             │                       │
  parse entry.text                 │                       │
   ├─ ok   → emit CACHE_HIT        │                       │
   │         remember cachedText   │                       │
   └─ fail → cache.delete(key)     │                       │
          │                        │                       │
          ▼────────────────────────▼───────────────────────▼
                         fetch(url, { method, headers, body, credentials, signal })
                         text = await response.text()
                               │
             ┌─────────────────┼────────────────────────────┐
     !response.ok              │ ok                    throws (network, abort,
             │                 │                        JSON parse error)
             ▼                 ▼                             ▼
   emit ERROR {status,   text === cachedText ?          emit ERROR {message}
   statusText, body}      ├─ yes → emit NOT_MODIFIED     return (no cache write)
   return (no cache       └─ no  → emit FRESH_DATA(parse(text))
   write)                          │
                                   ▼
                     cache.put({ key, text, storedAt: startedAt })
                     (after delivery; failures ignored)
```

Details worth knowing:

- **Raw text is cached, not parsed objects.** This makes "did anything change?" a cheap string comparison (`text === cachedText`) and avoids posting a duplicate payload across threads when nothing changed. The entry is parsed on read.
- **Expired entries are skipped, not deleted.** `ttl` is per request, so "expired" is only true for the reader that asked; deleting would let a short-ttl screen take away what a long-ttl screen still shows offline. The entry is overwritten under the same key after the next successful fetch anyway.
- **Cache modes.** `cacheMode` decides which halves of the diagram run: `'reload'` skips the read, `'no-store'` skips both, `'only-if-cached'` skips the network and reports a miss as status 504.
- **Corrupt entries** (unparseable) are deleted, and the request falls through to the network.
- **Cache write happens after delivery**, so a slow or failing IndexedDB never delays or breaks the response. Errors from `get`/`put`/`delete` are all swallowed.
- **HTTP errors and network errors never write to the cache**, so a good cached entry is never replaced by an error.
- **Abort gate.** Every emit goes through `send()`, which checks `signal.aborted`. After an abort, nothing more is emitted.
- **Event guarantee:** at most one `CACHE_HIT`, then exactly one terminal event (`FRESH_DATA`, `NOT_MODIFIED`, `CACHE_ONLY` or `ERROR`), unless aborted.
- **Retries.** The fetch is one `attemptFetch()` call inside a loop. Network failures and timeouts always qualify; HTTP responses only on the configured statuses. The delay is `delay * 2 ** (attempt - 1)` capped at `maxDelay`, or `Retry-After` when the server sent one, and the wait is abortable.
- **Timeouts.** `startDeadline()` builds a signal that follows the caller's and also fires after `timeout` ms. It covers reading the body as well, and because the caller's signal is untouched a timeout stays distinguishable from an abort.
- **Request body encoding:** strings, `Blob`, `ArrayBuffer` and typed arrays are sent as-is (a `FormData` or `URLSearchParams` arrives already encoded as a `Blob`, see `core/body.ts`); anything else (`undefined` excluded) is `JSON.stringify`'d, and `Content-Type: application/json` is added unless a content-type header was already given (checked case-insensitively).
- **Response parsing:** `responseType: 'text'` → raw string; `'json'` → `JSON.parse`, with an empty body becoming `null`.

### 4.9 Back to the main thread

Worker → `postMessage({ ...event, id })`.

`WorkerTransport`'s message handler:

1. Looks up the listener by `id`. If it's gone (aborted or destroyed), the message is dropped.
2. If the event is **terminal** (`isTerminal()` = anything except `CACHE_HIT`), deletes the listener.
3. Calls the listener.

`OffloadResourceRef` listener: drops the event if its token is stale; on a terminal event clears `current`/`abort`; then `handle(event)`:

| Event | `value` | `source` | `status` | `error` |
|---|---|---|---|---|
| `CACHE_HIT` | cached payload | `'cache'` | stays `'loading'` | — |
| `CACHE_ONLY` | cached payload | `'cache'` | `'resolved'` | — |
| `FRESH_DATA` | network payload | `'network'` | `'resolved'` | — |
| `NOT_MODIFIED` | unchanged (cached value stays) | `'network'` | `'resolved'` | — |
| `ERROR` | **unchanged** (keeps cached/previous data) | unchanged | `'error'` | `new OffloadError(...)` |

`isLoading` is a `computed(() => status() === 'loading')`. Every event that carries a payload also sets `hasValue` and `updatedAt` — the entry's `storedAt` for cached data, the arrival time for fresh data.

### 4.10 Resource state machine

```
           (server / destroyed before start)
                  idle
                   │ reload()  [browser only]
                   ▼
   ┌──────────►  loading  ── CACHE_HIT ──► loading (value from cache)
   │               │
   │   FRESH_DATA / NOT_MODIFIED        ERROR
   │               ▼                      ▼
   │           resolved                 error
   │               │                      │
   └──── reload() ─┴──────────────────────┘

   destroy() while loading → idle  (in-flight request aborted)
```

---

## 5. Sequence diagrams

### Cache hit, then fresh data

```
Component    OffloadResourceRef   OffloadClient   WorkerTransport      Worker          IndexedDB    Network
    │ resource()      │                 │               │                 │                │           │
    │────────────────►│ reload()        │               │                 │                │           │
    │                 │ status=loading  │               │                 │                │           │
    │                 │────start───────►│ resolveRequest│                 │                │           │
    │                 │                 │──send────────►│ REQUEST{id}     │                │           │
    │                 │                 │               │────────────────►│ get(key)       │           │
    │                 │                 │               │                 │───────────────►│           │
    │                 │                 │               │   CACHE_HIT     │◄───────────────│           │
    │                 │◄────────────────────────────────│◄────────────────│ fetch()        │           │
    │ value=cached    │ source=cache    │               │                 │───────────────────────────►│
    │                 │                 │               │   FRESH_DATA    │◄───────────────────────────│
    │                 │◄────────────────────────────────│◄────────────────│ put(text)      │           │
    │ value=fresh     │ status=resolved │               │ (listener freed)│───────────────►│           │
```

### `reload()` while a request is in flight

```
reload() → cancel(): current = null, abort()
              └─ WorkerTransport: pending.delete(id) → post ABORT{id}
                                                             └─ worker: controller.abort()
                                                                   └─ fetch rejects; send() gate blocks emits
         → new token, new REQUEST{id+1}
Any late reply for the old id → no listener → dropped.
Even if one slipped through, the stale token check in OffloadResourceRef drops it.
```

### `clearCache()` (e.g. on logout)

```
OffloadClient.clearCache()
  ├─ server → resolves immediately (there is no cache there)
  ├─ client already destroyed → rejects (nothing was cleared, so it must not look like success)
  └─ browser → transport.clearCache()
        WorkerTransport: id, listener → post CLEAR{id}
           worker: (await cachePromise)?.clear() → reply CLEARED (or ERROR)
        promise resolves on CLEARED, rejects on ERROR
        MainThreadTransport: clears the IndexedDB store directly from the main thread
        (a worker may have written entries before it died); resolves at once if there is no database
```

---

## 6. The message protocol

Defined in [core/protocol.ts](projects/ngx-offload-client/src/lib/core/protocol.ts). Everything must survive `structuredClone` (no functions, no class instances like `Error`, `FormData` or `URLSearchParams`; `Blob`, `ArrayBuffer` and typed arrays are fine).

**Main → Worker (`MainToWorker`)**

| Type | Fields | Purpose |
|---|---|---|
| `CONFIGURE` | `dbName`, `maxEntries` | Open the IndexedDB cache. Sent once, first. |
| `REQUEST` | `id`, `request: WorkerRequest` | Run a request. |
| `ABORT` | `id` | Abort that request's `fetch`. |
| `CLEAR` | `id` | Wipe the cache store. |
| `INVALIDATE` | `id`, `key` or `prefix` | Delete one entry, or every entry under a key prefix. |

**Worker → Main (`WorkerToMain` = `OffloadEvent & { id }`, or `READY`)**

| Type | Terminal? | Meaning |
|---|---|---|
| `CACHE_HIT` | no | Cached payload (+ `storedAt`); network request still running. |
| `CACHE_ONLY` | yes | Cached payload (+ `storedAt`) for `cacheMode: 'only-if-cached'`; no request was made. |
| `FRESH_DATA` | yes | Network payload that differs from the cache (or no cache). |
| `NOT_MODIFIED` | yes | Network response is byte-identical to the cached text already delivered. |
| `ERROR` | yes | `SerializedError { message, status?, statusText?, body? }`. |
| `CLEARED` | yes | Reply to `CLEAR` and to `INVALIDATE`. |
| `READY` | — | Posted once when the worker script starts, with no `id`. Before it, no request can have reached the network. |

Ids are allocated by `WorkerTransport` from one counter shared by requests and clears.

---

## 7. Caching (IndexedDB)

Implemented in [workers/idb-cache.ts](projects/ngx-offload-client/src/lib/workers/idb-cache.ts) on top of the [`idb`](https://github.com/jakearchibald/idb) promise wrapper.

- **Database:** `dbName` (default `ngx-offload-client`), version `CACHE_DB_VERSION = 1` (in `core/execute-request.ts`, shared with the main-thread fallback).
- **Store:** `entries`, `keyPath: 'key'`, with an index on `storedAt`.
- **Record:** `CacheEntry { key: string; text: string; storedAt: number }`. `storedAt` is the time the request **started**, not when it finished.
- **Upgrade:** deletes *all* object stores and recreates `entries`. Bump `CACHE_DB_VERSION` whenever the stored shape changes; losing the cache is fine because everything can be re-fetched.
- **`blocking()`:** if another tab opens a newer version, this connection closes so the upgrade isn't stuck.
- **Unavailable IndexedDB** (some private modes, etc.): `openIdbCache` returns `null`, and requests just go to the network without caching.
- **Eviction:** in the same `readwrite` transaction as `put`, if `count > maxEntries`, the oldest entries (by `storedAt`) are deleted, skipping the key just written — a slow response can be the oldest row in the index, and a write must never evict itself. Because every successful fetch rewrites `storedAt`, this behaves like "least recently refreshed".
- **TTL:** checked at read time in `executeRequest`, not in storage. An entry found expired is skipped but kept, because `ttl` belongs to the reader, not to the entry.
- **Prefix deletion:** `invalidate({ prefix })` walks an `IDBKeyRange.bound(prefix, prefix + '\uffff')` cursor, which is exactly the keys starting with `prefix`.
- **Writes after an emptying:** `clear()` records `clearedAt`, and `invalidate()` records the time per key and per prefix (the last `REMEMBERED_INVALIDATIONS = 100` of each, oldest dropped first); `put()` skips an entry whose `storedAt` is at or before any of those. A request that was in flight at a logout, or at an invalidation after a mutation, cannot put back what was just taken away. `delete()` keeps no record: it is the internal removal of an entry this code could not parse, and the fetch that follows it must still be able to write. This only covers the tab that called it.
- **Cache key:** defaults to `"GET <absolute url>"`. Headers are **not** part of the key, so responses that depend on who is logged in share a key. Call `clearCache()` on logout, or pass an explicit `cacheKey` per user.

---

## 8. Fallback: `MainThreadTransport`

Used when `Worker`/`Blob` don't exist, when creating the worker throws, or when the worker fires `error` later (typically a Content-Security-Policy without `worker-src blob:`). In the last case `WorkerTransport` keeps running and forwards everything to its own `MainThreadTransport`.

- Runs the **same** `executeRequest` with `cache = null`, so there are no `CACHE_HIT`/`NOT_MODIFIED` events and no caching.
- Each request gets an `AbortController`; the returned abort function calls `controller.abort()`.
- `clearCache()` and `invalidate()` edit IndexedDB directly from the main thread, since a worker may have written entries before it died. With no database (nothing was ever cached) they resolve without creating one.
- `destroy()` aborts everything in flight.

The public API and signals behave identically; only caching and the threading benefit are lost.

---

## 9. Lifecycle & cleanup

| What | When it's cleaned up |
|---|---|
| A resource's in-flight request | `reload()` (replaced), `destroy()`, or the owning injector's `DestroyRef` (e.g. component destroyed). With `manualCleanup: true`, only when you call `destroy()`. |
| The worker + Blob URL | When the root injector holding `OffloadClient` is destroyed (`DestroyRef` in the constructor → `transport.destroy()` → `worker.terminate()` + `URL.revokeObjectURL`). |
| Pending requests on worker failure | Worker `error` event → worker terminated, Blob URL revoked, pending requests re-sent on the main thread if the worker never started; otherwise only idempotent ones, and a pending `POST`/`PATCH` is failed, not repeated. |
| After `destroy()` | `destroyed = true`; `reload()` becomes a no-op; status goes `loading → idle` if it was loading. |

---

## 10. Build & packaging pipeline

```
npm run build
  │
  ├─ prebuild:  npm run build:worker  (scripts/build-worker.mjs)
  │     1. tsc -p projects/ngx-offload-client/tsconfig.worker.json   (type-check only, webworker lib)
  │     2. esbuild: bundle offload.worker.ts + core/* + idb
  │        → format iife, target es2022, minified, no legal comments
  │     3. write src/lib/workers/offload-worker.source.ts:
  │          export const OFFLOAD_WORKER_SOURCE = "<minified JS>";
  │
  ├─ build:     ng build  (@angular/build:ng-packagr, production config)
  │     entry: src/public-api.ts  → dist/ngx-offload-client
  │     tsconfig.lib.prod.json: partial compilation (publishable Ivy), no declaration maps
  │     transport.ts imports OFFLOAD_WORKER_SOURCE → the worker string ends up in the FESM bundle
  │
  └─ postbuild: copy README.md and LICENSE into dist/ngx-offload-client
```

- `npm run watch` and `npm test` also run `build:worker` first (`prewatch`, `pretest`), since `transport.ts` can't compile without the generated file.
- **Changing worker code** (`offload.worker.ts`, `idb-cache.ts`, or `core/*`) requires re-running `npm run build:worker`. `ng build --watch` doesn't watch the worker; restart `npm run watch` or run `build:worker` manually.
- The generated file is listed in `.gitignore`.
- Two `package.json` files: the **root** one is the private workspace (scripts and dev tools); **`projects/ngx-offload-client/package.json`** is what's published (name, version, `peerDependencies` on Angular 21, `sideEffects: false`).
- `tsconfig.json` path mapping `ngx-offload-client → ./dist/ngx-offload-client` lets a local app in the workspace import the built package by name.

---

## 11. Tests

Run with `npm test` (Angular's `@angular/build:unit-test` builder with **Vitest** and **jsdom**).

| Spec | Covers |
|---|---|
| [core/execute-request.spec.ts](projects/ngx-offload-client/src/lib/core/execute-request.spec.ts) | The lifecycle in isolation with a fake `ResponseCache` and mocked `fetch`: no-cache path, cache-then-fresh, `NOT_MODIFIED`, falsy cached values, TTL expiry, corrupt entries, cache read/write failures, HTTP errors (no caching), network/parse errors, abort, empty JSON → `null`, text responses, body encoding. |
| [transport.spec.ts](projects/ngx-offload-client/src/lib/transport.spec.ts) | `WorkerTransport` with a fake `Worker`: after an `error` event, pending and later idempotent requests finish on the main thread, a pending `POST` is failed rather than repeated once the worker has started (and re-sent if it never did), and `clearCache()` resolves. |
| [workers/idb-cache.spec.ts](projects/ngx-offload-client/src/lib/workers/idb-cache.spec.ts) | `IdbCache` against an in-memory stand-in for the `idb` transaction API: writes from before a `clear()` are skipped, overflow eviction drops the oldest but never the key just written, a write from before an `invalidate()` of its key or its prefix is skipped, and prefix matching is by string. |
| [core/inflight.spec.ts](projects/ngx-offload-client/src/lib/core/inflight.spec.ts) | `dedupeKey()` grouping and separation, and `InflightRequests`: one run for many listeners, no sharing for a request that writes, abort only when the last listener leaves, and `unshare()` keeping a later request from joining one the cache no longer holds. |
| [params.spec.ts](projects/ngx-offload-client/src/lib/params.spec.ts) · [retry.spec.ts](projects/ngx-offload-client/src/lib/retry.spec.ts) | Query-string building (sorting, arrays, dates, existing query, fragment) and retry-shorthand expansion. |
| [offload-client.spec.ts](projects/ngx-offload-client/src/lib/offload-client.spec.ts) | The service and signals through `TestBed`: loading into signals, `baseUrl` + header merging, `OffloadError` mapping, setup failures surface as errors, `reload()` cancellation, cleanup on injector destroy, injection-context requirement, SSR `idle`. jsdom has no real Worker, so these exercise the `MainThreadTransport` path. |

Not unit-tested: the worker message router (`offload.worker.ts`). It is covered only indirectly, through the `executeRequest` and `InflightRequests` contracts it wires together.

---

## 12. Design decisions at a glance

| Decision | Why |
|---|---|
| Worker shipped as a string + Blob URL | Works from `node_modules` with no bundler or `angular.json` config in the consuming app. |
| URL resolution on the main thread | A Blob worker's base URL is `blob:…`; relative URLs can't resolve there. |
| Cache raw text, compare strings | Cheap change detection; skips re-posting identical payloads (`NOT_MODIFIED`). |
| Cache write after delivery | Storage latency/failures never affect what the user sees. |
| Errors never overwrite cache; `value` survives errors | Offline or failing APIs still show the last good data. |
| `SerializedError` → `OffloadError` | `Error` instances don't round-trip through `postMessage`. |
| Token per `reload()` + listener removal on abort | Two independent guards against stale responses. |
| Lazy, shared transport | No worker is spawned until something is actually requested; one worker per app. |
| Deduplication in the worker, not the client | The worker is the one place every resource's request passes through, so sharing works across components that know nothing about each other. |
| Fingerprint covers headers and credentials | Two requests may only share a response if nothing that could change it differs. |
| Config `retry` limited to idempotent methods | A retried POST can create a second order; opting a POST in is a per-request decision. |
| Transport interface + `cache: null` fallback | Same code path and API whether or not a worker is available. |
| Signals, not Observables | Fits zoneless Angular; templates read `value()` / `status()` directly. |
| Not routed through `HttpClient` | Requests run in the worker, so `HttpClient` interceptors don't apply. Use the `headers` config (a function for dynamic auth tokens). |
