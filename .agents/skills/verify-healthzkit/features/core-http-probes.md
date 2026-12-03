# Probe routes, HTTP status mapping, output filtering

The core turns check results into responses on `{basePath}/live`, `/ready`, and `/startup` (default `basePath` `/healthz`). `createFetchHandler` serves GET and HEAD, returns 405 with `Allow: GET, HEAD` for other methods on health paths, and 404 elsewhere. Rollup: any `fail` → `fail` (503 unless `onFail.httpStatus`), any `degraded` → `degraded` (200 unless `onDegraded.httpStatus`). `output.exposeError` / `exposeMetadata` / `detail` control what leaves the process (both examples set `exposeError: false, exposeMetadata: false`); `output.format` picks JSON or text. Responses carry `Cache-Control: no-store`.

Source: `packages/healthzkit/src/http.ts` (fetch handler), `healthkit.ts` (routing, status resolution, drain), `rollup.ts`, `runner.ts`, `executor.ts`, `timeout.ts`, `formatter/{json,text,redact}.ts`, `types.ts`. Tests: `packages/healthzkit/tests/{http,healthkit,output,formatter}*`.

## Sub-features

- **HP-1** Route matching: live/ready/startup run checks of that type; other paths 404.
- **HP-2** Methods: GET with body, HEAD without body, others 405 + `allow: GET, HEAD`.
- **HP-3** Status mapping: ok → 200, fail → 503, degraded → 200, per-check and default `onFail`/`onDegraded` overrides.
- **HP-4** Output filtering: errors and metadata are exposed by default; `exposeError: false` hides errors, `exposeMetadata: false` hides metadata, and a JSON Pointer list (`["/region"]`) allowlists scalar leaves. `detail: "status"` drops per-check detail.
- **HP-5** Formats: JSON (`application/json`) vs text (`text/plain`).
- **HP-6** Timeouts: a check slower than `timeout`/`defaults.timeout` fails.

## How to get to it (user POV)

- An operator or kubelet calls `GET /healthz/live|ready|startup` on an app built with healthzkit (the node and hono examples).
- A developer sets options in `createHealthKit({...})` — reproduced with a `lab` module.

## Driving it with control-healthzkit

Preconditions: `$H prepare` (node + hono).

- HP-1/2 on the node example:
  ```bash
  $H api GET /healthz/live          # HTTP 200, {"status":"ok",...,"checks":{"process":{...}}}
  $H api GET /healthz/startup       # HTTP 200, process check
  $H api HEAD /healthz/ready        # HTTP 200, empty body, content-type application/json
  $H api POST /healthz/ready        # HTTP 405, allow: GET, HEAD
  $H api GET /healthz/nope          # HTTP 404 (Hono not found)
  ```
  The node example hides errors/metadata: a failing check shows only `status` and `latency`.
- HP-3..6 with a lab module, e.g. `/tmp/verify-healthzkit/lab-status.mjs`:
  ```js
  export default async () => ({
    output: { exposeError: true, exposeMetadata: ["/region"] },
    defaults: { timeout: 200 },
    checks: [
      {
        name: "cache",
        type: ["readiness"],
        adapter: {
          check: async () => ({ status: "degraded", metadata: { region: "eu", secret: "x" } }),
        },
        onDegraded: { httpStatus: 299 },
      },
      {
        name: "boom",
        type: ["liveness"],
        adapter: {
          check: async () => {
            throw new Error("kaboom");
          },
        },
      },
      {
        name: "slow",
        type: ["startup"],
        adapter: { check: () => new Promise((r) => setTimeout(() => r({ status: "ok" }), 1000)) },
      },
    ],
  });
  ```
  ```bash
  $H lab /tmp/verify-healthzkit/lab-status.mjs
  $H api GET /healthz/ready --target lab --save hp3-degraded   # HTTP 299, "degraded", "metadata":{"region":"eu"} (no secret)
  $H api GET /healthz/live --target lab                         # HTTP 503, "error":"kaboom"
  $H api GET /healthz/startup --target lab                      # HTTP 503, "error":"Check \"slow\" timed out after 200ms"
  $H lab-stop
  ```
  Add `output: { format: "text" }` for HP-5: body like `status: ok` / `db: ok (15ms)`, `content-type: text/plain`.
  These three responses were observed while proving the skill.
- Browser (optional): `browser_navigate` to `http://127.0.0.1:3100/healthz/live`; assert `page.getByText('"status":"ok"')`.

## Gotchas

- Lab ports: `:3200` must be free; a stale lab is stopped by `$H lab-stop`. Lab failures (import errors) are in `$H logs lab`.
- A lab module returning a plain object gets `createHealthKit` applied; return a `HealthKit` to test constructor validation separately (constructor errors appear in the lab log and `lab` fails).
- The node example's `/` route is application code, not healthzkit; it returns 503 while draining or when Postgres is down.
