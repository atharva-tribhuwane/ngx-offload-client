# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 1.x     | Yes       |

## Reporting a vulnerability

Please do **not** report security problems in public issues, discussions or pull requests.

Report them privately through GitHub instead:
<https://github.com/atharva-tribhuwane/ngx-offload-client/security/advisories/new>

Please include:

- the affected version,
- what an attacker could do, and under which conditions,
- steps or a small example that reproduces the problem.

You can expect a first reply within 7 days. Once the problem is confirmed, a fix is prepared and released, and the advisory is published with credit to you, unless you prefer not to be named.

## Security notes for users

- **Cached responses are stored unencrypted** in the browser's IndexedDB. Anyone with access to the browser profile can read them. Use `cacheKey: false` for responses that must never be stored.
- **Cache keys don't include headers or the current user.** Call `OffloadClient.clearCache()` on logout, or pass a per-user `cacheKey`, so one user never sees another user's cached data.
- **Content Security Policy:** the worker is started from a `blob:` URL, so a CSP must allow `worker-src blob:`. If it doesn't, requests run on the main thread without caching.
