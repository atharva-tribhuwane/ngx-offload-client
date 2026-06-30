# 🚀 ngx-data-engine (or ngx-worker-cache)

> **Zero Main-Thread Blocking.** A modern, high-performance background data client 
> for Angular that marries Web Workers, IndexedDB, and Signals.

[![npm version](https://img.shields.io/npm/v/ngx-data-engine.svg)](https://www.npmjs.com/package/ngx-data-engine)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Standard Angular `HttpClient` handles heavy tasks like JSON parsing, array mapping, 
and database writes directly on the main thread—causing visible UI micro-stutters 
when dealing with large datasets or high-frequency streams.

**ngx-data-engine** shields your UI. It spins up isolated Web Workers to manage 
network lifecycles, parses massive JSON strings in the background, commits data 
to an asynchronous IndexedDB cache, and delivers crisp, pre-processed payloads 
straight to raw Angular Signals.
