# ngx-offload-client

> **0% Main-Thread Blocking.** A high-performance, multi-threaded data engine for Angular that shifts network lifecycles, heavy JSON parsing, and IndexedDB caching entirely to Web Workers—driven cleanly by Angular Signals.

[![npm version](https://img.shields.io/npm/v/ngx-offload-client.svg)](https://www.npmjs.com/package/ngx-offload-client)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

---

## The Problem

Standard Angular `HttpClient` processes network responses directly on the main UI thread. When your app fetches a massive REST API payload (e.g., several megabytes of rows) or handles high-frequency real-time updates, the browser has to freeze the UI while it parses strings, loops through arrays, and commits data to local storage. This results in **dropped frames, frozen animations, and unresponsive user inputs**.

## The Solution

`ngx-offload-client` acts as a shield for your UI thread. It moves the entire data orchestration loop into isolated background **Web Workers**. 

1. **Instant Loading:** It immediately pulls the last known state from a persistent, asynchronous **IndexedDB** cache and drops it into an Angular Signal for instantaneous rendering.
2. **Background Processing:** Simultaneously, it fetches data from your API, handles heavy string serialization/JSON parsing, and diffs the data array entirely in the background.
3. **Fluid UI Updates:** It passes only the clean, ready-to-render payload across the thread bridge, triggering ultra-targeted, fine-grained DOM updates via **Signals**.

---

## Features

* ** True Multi-Threading:** Offloads network operations, string parsing, and dataset processing away from the main loop.
* ** Instant-On Local Cache:** Native asynchronous IndexedDB integration for offline-first, millisecond-level initial paint.
* ** Fine-Grained Reactivity:** Returns native, read-only Angular Signals—perfectly optimized for modern, Zone-less Angular architectures.
* ** Lightweight & Tree-shakable:** Built directly on vanilla browser primitives (`Worker` and `idb`) keeping your bundle lean.

---

## Roadmap

We are building this engine incrementally to ensure bulletproof stability and top-tier developer ergonomics:

- [x] **Phase 1 (Current):** Main-Thread Offloading for REST APIs via Web Workers + IndexedDB Caching + Angular Signals.
- [ ] **Phase 2:** Multi-tenant configuration support (Interceptors and Guards handled at the worker level).
- [ ] **Phase 3:** High-frequency Streaming API pipelines (WebSockets & SSE) featuring background buffering and customizable UI update throttling.

---

## Installation

```bash
npm install ngx-offload-client
