# Fastify and Express example

Fastify 5 and Express 5 servers on Node.js 22.12+, each serving the same healthzkit kit through a small drop-in: [`src/healthz-plugin.ts`](./src/healthz-plugin.ts) for Fastify and [`src/healthz-mount.ts`](./src/healthz-mount.ts) for Express. The [framework guide](https://healthzkit.dev/guide/frameworks) shows both files verbatim. `vp run test:docs` fails when the guide drifts from them.

Copy the drop-in into your application. Fastify and Express stay dependencies of this example. `healthzkit` does not depend on either.

The kit, pool, and shutdown order match [`../example-node`](../example-node): a process check for liveness and startup, a scheduled Postgres check for readiness, filtered output, `closeTimeoutMs: 5_000`, and the same `createShutdown` helper.

## Run locally

From the repository root, with a Postgres you can reach:

```bash
vp install
vp run --filter '@healthzkit/example-frameworks...' build
DATABASE_URL=postgres://postgres:example@localhost:5432/postgres vp run --filter @healthzkit/example-frameworks start:fastify
# or start:express
```

`PORT` defaults to `3000`. Probe `/healthz/startup`, `/healthz/live`, and `/healthz/ready` as in the Node example. `/` stands in for application traffic: it answers `{"message":"hello"}` and returns 503 once the drain begins.

## Shutdown

`SIGTERM` or Ctrl-C calls `beginDrain()`. Readiness and `/` return 503 at once, and liveness stays 200. After 5 s the server stops accepting connections and waits for active requests: `app.close()` for Fastify, `server.close()` for Express. Then the process awaits `kit.close()` (bounded by `closeTimeoutMs`) and ends the pool it owns. A hung check makes `kit.close()` reject, and the process exits with status 1 without calling `pool.end()`. A 25 s hard deadline covers anything else that stalls.

## Validate

```bash
vp run -r build
vp run --filter @healthzkit/example-frameworks test
```

The tests run both servers on real sockets with a mocked pool. They cover every probe, `HEAD`, 405 with `Allow`, conditional requests, redaction, the drain, shutdown order, the kit close deadline, and the Fastify `prefix` and `basePath` options. A second suite starts each entry point as a process, sends `SIGTERM`, and checks the drain and a clean exit. Neither suite replaces a run against a real database.
