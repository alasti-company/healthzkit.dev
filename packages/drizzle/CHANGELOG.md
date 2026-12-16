# @healthzkit/drizzle

## 0.1.0

### Minor Changes

- 38f567b: Pass the check's `AbortSignal` to adapter `metadata` hooks as an optional second argument: `MetadataFn<TClient>` is now `(client, signal?) => metadata`, and the HTTP hook is `(response, signal?) => metadata`. The signal is the same object as `CheckContext.signal`, or `undefined` when `check()` runs without a context. Existing one-argument hooks keep working and still typecheck. Forward the signal only to driver calls that accept a per-operation abort; adapters do not cancel hook work themselves, do not close supplied clients, and merge the hook's returned metadata unchanged.

### Patch Changes

- Updated dependencies [38f567b]
  - @healthzkit/shared@0.2.0

## 0.0.8

### Patch Changes

- Updated dependencies [a145239]
  - @healthzkit/shared@0.1.0

## 0.0.7

### Patch Changes

- 9554fe3: Await lazy async SQLite queries so health checks execute the SQL probe and report query failures.
- 96ddd89: Detect SQLite sessions before inspecting client methods so libSQL health checks work without a driver override.
- @healthzkit/shared@0.0.2

## 0.0.6

### Patch Changes

- 3b0c4b0: Add npm `description`, `keywords`, `homepage`, and `bugs` so the adapters show up in search. Published `engines.node` is `>=22.12.0`, matching CI.
- Updated dependencies [3b0c4b0]
  - @healthzkit/shared@0.0.2

## 0.0.5

### Patch Changes

- 114bf96: Update build toolchain and development dependencies (Vite+ 0.3.0, tsdown 0.23, pnpm 12, changesets 3) and bump every adapter's driver test dependency to its latest release. Peer dependency ranges, package exports and Node engine requirements are unchanged.
- Updated dependencies [114bf96]
  - @healthzkit/shared@0.0.1

## 0.0.4

### Patch Changes

- fb6d62a: fix: dependency resolution for internal shared tooling

## 0.0.3

### Patch Changes

- e42e026: refactor: migrate to @healthzkit/shared package

## 0.0.2

### Patch Changes

- bed3aea: chore: sync versions

## 0.0.1

### Patch Changes

- d707e13: feat: init @healthzkit/drizzle adapter
