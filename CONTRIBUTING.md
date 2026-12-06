# Contributing to ngx-offload-client

Thanks for taking the time to contribute. Bug reports, fixes, docs and ideas are all welcome.

By taking part in this project you agree to follow its [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting bugs and asking for features

- Search the [existing issues](https://github.com/atharva-tribhuwane/ngx-offload-client/issues) first.
- Open a new issue with the bug report or feature request template.
- For bugs, include the library version, the Angular version, the browser, and the smallest example that shows the problem.
- **Security problems** must not be reported in public issues. See [SECURITY.md](SECURITY.md).

## Development setup

Requirements: Node.js `^20.19`, `^22.12` or `>=24`, and npm.

```bash
git clone https://github.com/atharva-tribhuwane/ngx-offload-client.git
cd ngx-offload-client
npm install
npm test -- --watch=false
npm run build
```

| Script                 | What it does                                                                 |
| ---------------------- | ---------------------------------------------------------------------------- |
| `npm test`             | Bundles the worker, then runs the unit tests (Vitest, jsdom) in watch mode.  |
| `npm run build`        | Bundles the worker, then builds the package into `dist/ngx-offload-client`.  |
| `npm run watch`        | Development build in watch mode.                                             |
| `npm run build:worker` | Type-checks and bundles the worker only.                                     |

Read [ARCHITECTURE.md](ARCHITECTURE.md) before larger changes. It explains how a request travels from a component through the worker and back, and how the worker is bundled.

### Things to know

- The worker code (`src/lib/workers/`) and the shared core (`src/lib/core/`) are bundled into a generated file, `offload-worker.source.ts`. It is git-ignored and must never be edited by hand.
- `npm run watch` does not pick up worker changes. Run `npm run build:worker` after editing worker or `core/` code.
- Worker code is type-checked against the `webworker` library, so it can't use `window` or `document`.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Make your change, with a test that fails without it.
3. Make sure `npm test -- --watch=false` and `npm run build` both pass.
4. Format the code: `npx prettier --write projects scripts`.
5. Update [README.md](README.md) if the public API or behavior changed, and add a line under **Unreleased** in [CHANGELOG.md](CHANGELOG.md).
6. Open a pull request and fill in the template.

### Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
fix: keep cached value when the request is aborted
feat: add responseType 'blob'
docs: explain cache keys in the README
```

Mark breaking changes with `!` (for example `feat!: rename OffloadResource.source`) and describe them in the commit body.

## Releasing (maintainers)

1. Move the **Unreleased** entries in `CHANGELOG.md` to a new version heading, and update the links at the bottom.
2. Set the same version in `projects/ngx-offload-client/package.json`.
3. Commit, then tag and push: `git tag -a v<version> -m "v<version>"` and `git push --follow-tags`.
4. Run `npm run release`. It runs the tests, builds the package, and publishes `dist/ngx-offload-client` to npm.
5. Create a GitHub release from the tag, with the changelog entries as notes.
