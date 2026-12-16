# @healthzkit/s3

## 1.0.0

### Major Changes

- 0573082: Remove the AWS SDK v2 exports. `dynamoV2Adapter`, `s3V2Adapter`, `@healthzkit/dynamo/v2`, and `@healthzkit/s3/v2` are gone. Use `dynamoV3Adapter` from `@healthzkit/dynamo` or `@healthzkit/dynamo/v3`, and `s3V3Adapter` from `@healthzkit/s3` or `@healthzkit/s3/v3`.

### Minor Changes

- 38f567b: Pass the check's `AbortSignal` to adapter `metadata` hooks as an optional second argument: `MetadataFn<TClient>` is now `(client, signal?) => metadata`, and the HTTP hook is `(response, signal?) => metadata`. The signal is the same object as `CheckContext.signal`, or `undefined` when `check()` runs without a context. Existing one-argument hooks keep working and still typecheck. Forward the signal only to driver calls that accept a per-operation abort; adapters do not cancel hook work themselves, do not close supplied clients, and merge the hook's returned metadata unchanged.

### Patch Changes

- Updated dependencies [38f567b]
  - @healthzkit/shared@0.2.0

## 0.1.0

### Minor Changes

- a145239: Add optional adapter disposal and terminal, idempotent `kit.close()`. Wait for accepted requests and underlying checks before attempting all distinct adapters' cleanup; aggregate cleanup failures without retrying. Preserve reusable scheduling-only `stop()` and check-only adapter compatibility.

  Dispose adapter-owned clients and pools across persistent drivers and AWS SDK v3 without closing supplied clients. Add a shared lifecycle helper, protect lazy initialization against concurrent checks, and use a private Mongoose connection instead of the application's global singleton. Preserve MongoDB adapter `close()` as a reusable reset and add terminal `dispose()` separately.

### Patch Changes

- 893f788: Propagate check cancellation to AWS SDK v3 requests, AWS SDK v2 per-operation
  requests, and Elasticsearch cluster health requests without closing shared clients.
  Preserve cancellation reasons and request settlement before retrying. Document
  cancellation coverage and driver timeout limits across official adapters.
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

- fcdd98b: chore: sync versions with rest of the packages

## 0.0.1

### Patch Changes

- b6e5fc5: feat: init @healthzkit/s3 adapter
