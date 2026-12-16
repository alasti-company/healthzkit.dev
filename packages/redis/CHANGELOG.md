# @healthzkit/redis

## 0.2.0

### Minor Changes

- 38f567b: Pass the check's `AbortSignal` to adapter `metadata` hooks as an optional second argument: `MetadataFn<TClient>` is now `(client, signal?) => metadata`, and the HTTP hook is `(response, signal?) => metadata`. The signal is the same object as `CheckContext.signal`, or `undefined` when `check()` runs without a context. Existing one-argument hooks keep working and still typecheck. Forward the signal only to driver calls that accept a per-operation abort; adapters do not cancel hook work themselves, do not close supplied clients, and merge the hook's returned metadata unchanged.
- 2535a60: `upstashAdapter` forwards `CheckContext.signal` when it owns the client. For a check with a context, the `url`/`token` shortcut builds a `Redis` client for that check with the function form of `signal` (`() => context.signal`), so concurrent checks that share the adapter never share a signal or an auto-pipelined request. Checks without a context reuse one client with no signal. A check deadline or `kit.close()` rejects the in-flight `ping()`/`exec()` request with the signal's reason instead of letting it run, and the check does not send a request for a context that is already aborted. Requests the `metadata` hook sends through that check's client use the same signal. A supplied client gets no signal and behaves as before: `ping()` and `exec()` take no per-call signal, and a client-level signal would cancel every request on that client.

### Patch Changes

- Updated dependencies [38f567b]
  - @healthzkit/shared@0.2.0

## 0.1.1

### Patch Changes

- 86c2285: Forward the health check abort signal to node-redis commands and MongoDB pings when that driver call can cancel one operation without closing a supplied client.
- 4074c24: Stop a node-redis client the adapter created when close runs before the connection is ready, including while the first connect is still retrying. Redis 4 clients are disconnected, and close waits for that disconnect. Later clients are destroyed. Connection errors on that client are returned as check results.
- @healthzkit/shared@0.1.0

## 0.1.0

### Minor Changes

- a145239: Add optional adapter disposal and terminal, idempotent `kit.close()`. Wait for accepted requests and underlying checks before attempting all distinct adapters' cleanup; aggregate cleanup failures without retrying. Preserve reusable scheduling-only `stop()` and check-only adapter compatibility.

  Dispose adapter-owned clients and pools across persistent drivers and AWS SDK v3 without closing supplied clients. Add a shared lifecycle helper, protect lazy initialization against concurrent checks, and use a private Mongoose connection instead of the application's global singleton. Preserve MongoDB adapter `close()` as a reusable reset and add terminal `dispose()` separately.

### Patch Changes

- Updated dependencies [a145239]
  - @healthzkit/shared@0.1.0

## 0.0.8

### Patch Changes

- 54939a6: Keep node-redis adapter declarations compatible with Redis 4, 5, and 6 by describing the required client methods without version-specific RedisClientType generics or RESP exports.

## 0.0.7

### Patch Changes

- 05b241b: Split ioredis and iovalkey custom commands into command names and arguments so commands such as `ECHO hello` run successfully. Ignore surrounding and repeated whitespace, and reject empty commands.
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

- c69f281: chore: sync versions and add readmes

## 0.0.1

### Patch Changes

- initial release
