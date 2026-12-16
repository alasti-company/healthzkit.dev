# @healthzkit/mongo

## 0.2.0

### Minor Changes

- 38f567b: Pass the check's `AbortSignal` to adapter `metadata` hooks as an optional second argument: `MetadataFn<TClient>` is now `(client, signal?) => metadata`, and the HTTP hook is `(response, signal?) => metadata`. The signal is the same object as `CheckContext.signal`, or `undefined` when `check()` runs without a context. Existing one-argument hooks keep working and still typecheck. Forward the signal only to driver calls that accept a per-operation abort; adapters do not cancel hook work themselves, do not close supplied clients, and merge the hook's returned metadata unchanged.

### Patch Changes

- Updated dependencies [38f567b]
  - @healthzkit/shared@0.2.0

## 0.1.1

### Patch Changes

- 86c2285: Forward the health check abort signal to node-redis commands and MongoDB pings when that driver call can cancel one operation without closing a supplied client.
- @healthzkit/shared@0.1.0

## 0.1.0

### Minor Changes

- a145239: Add optional adapter disposal and terminal, idempotent `kit.close()`. Wait for accepted requests and underlying checks before attempting all distinct adapters' cleanup; aggregate cleanup failures without retrying. Preserve reusable scheduling-only `stop()` and check-only adapter compatibility.

  Dispose adapter-owned clients and pools across persistent drivers and AWS SDK v3 without closing supplied clients. Add a shared lifecycle helper, protect lazy initialization against concurrent checks, and use a private Mongoose connection instead of the application's global singleton. Preserve MongoDB adapter `close()` as a reusable reset and add terminal `dispose()` separately.

### Patch Changes

- e0d96e0: Add opt-in real-service validation for amqplib, amqp-connection-manager, KafkaJS,
  mysql2, MongoDB and Mongoose, covering repeated probes, failures and caller-owned
  client cleanup. Add disposable Compose services and CI execution; no runtime API changes.
- Updated dependencies [a145239]
  - @healthzkit/shared@0.1.0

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

- dffc0e8: chore: sync version to v0.0.2

## 0.0.1

### Patch Changes

- 89fefb6: init mongodb adapter
