# Scheduled readiness against a real dependency

Checks with `schedule: { intervalMs, jitterMs? }` run in the background after `kit.start()`; requests read the cached result (with `cachedAt`) instead of calling the dependency. The node example checks Postgres through `pgAdapter({ client: pool })` every 5 s with a 2 s default timeout, so readiness follows a database outage and recovery within ~7 s while liveness stays process-only.

Source: `packages/healthzkit/src/scheduler.ts` (intervals, jitter, cache, stale rule), `healthkit.ts` (`start`, `stop`), `packages/postgres/src/**` (`pgAdapter`, `postgresAdapter`), `apps/example-node/src/app.ts` (checks), `apps/example-node/src/index.ts` (pool limits). Tests: `packages/healthzkit/tests/{jitter,on-demand,lifecycle}.test.ts`, `apps/example-node/tests/app.test.ts`.

## Sub-features

- **SR-1** Healthy steady state: `/healthz/ready` 200 with `checks.database.status = "ok"` and a recent `cachedAt`.
- **SR-2** Outage: after Postgres stops, the next refresh makes `/healthz/ready` 503 (`fail`); `/healthz/live` stays 200; `/` returns 503 `service unavailable`.
- **SR-3** Recovery: after Postgres restarts, readiness returns to 200 within one interval.
- **SR-4** Cache: repeated requests within an interval return the same `cachedAt` (no extra DB query per request).
- **SR-5** Jitter/interval changes (lab with `--start`).

## How to get to it (user POV)

- kubelet or a load balancer polling `GET /healthz/ready` on the node example while its database goes away and comes back.

## Driving it with control-healthzkit

Preconditions: `$H prepare node`.

```bash
$H api GET /healthz/ready --save sr1-ready                  # HTTP 200, "database":{"status":"ok",...,"cachedAt":...}
$H db stop
$H watch --seconds 15 --until 'ready=503' --save sr2-outage  # /healthz/ready=503(fail), /healthz/live=200(ok), /=503
$H db start
$H watch --seconds 15 --until 'ready=200' --save sr3-recovery
$H api GET /healthz/ready; $H api GET /healthz/ready         # SR-4: same cachedAt within 5 s
```

Browser recording (proven): `browser_navigate` to `http://127.0.0.1:3100/healthz/ready`, `recording_start`, assert `page.getByText('"database":{"status":"ok"')`; run `$H db stop` from Bash; `browser_repl` reload loop until `"status":"fail"` then assert `page.getByText('"database":{"status":"fail"')`; `$H db start`; reload loop until `"status":"ok"`; `recording_end`; `$H gif <video>`.

SR-5 or another adapter: lab module with `--start`, e.g.

```js
export default async ({ importPackage, importFrom, pgUrl }) => {
  const { pgAdapter } = await importPackage("@healthzkit/postgres/pg");
  const pg = await importFrom("apps/example-node", "pg");
  const pool = new pg.Pool({ connectionString: pgUrl, max: 2, connectionTimeoutMillis: 1000 });
  return {
    checks: [
      {
        name: "db",
        type: ["readiness"],
        adapter: pgAdapter({ client: pool }),
        schedule: { intervalMs: 2000, jitterMs: 500 },
      },
    ],
  };
};
```

`$H lab /tmp/verify-healthzkit/lab-pg.mjs --start`, then `$H watch /healthz/ready --target lab`. Pool usage: `$H db sql "select count(*) from pg_stat_activity where datname='postgres'"`.

## Gotchas

- The flip is not instantaneous: up to interval (5 s) + timeout (2 s). Poll with `watch`; never assert on the first request after `db stop`.
- `db stop` logs `Postgres idle connection failed` in the node log; that is the example's intended idle-error handler, not a crash.
- Always `$H db start` before moving on; `prepare` also restarts the container if it is stopped.
- Without `--start` a lab kit runs scheduled checks on demand only — `cachedAt` will be missing.
