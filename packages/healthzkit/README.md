# healthzkit

Framework-agnostic **liveness**, **readiness**, and **startup** probes for Node.js. Define checks as small adapters; **healthzkit** runs them in parallel, rolls up overall status, maps that to HTTP status and a JSON or plain-text body, and optionally **schedules** checks in the background so probes can read cached results instead of hitting dependencies on every request.

Docs: [healthzkit.dev](https://healthzkit.dev)

```bash
npm install healthzkit hono @healthzkit/postgres pg
```

The package is ESM-only. Runtime: Node.js 22.12+ (CI). Other runtimes with `fetch` / `Response` work for the Fetch helper.

## Quick start (Hono)

```ts
import { Hono } from "hono";
import { createFetchHandler, createHealthKit } from "healthzkit";
import { pgAdapter } from "@healthzkit/postgres/pg";

const kit = createHealthKit({
  output: { exposeError: false, exposeMetadata: false },
  defaults: { timeout: 2_000 },
  checks: [
    {
      name: "process",
      type: ["liveness", "startup"],
      adapter: { check: async () => ({ status: "ok" }) },
    },
    {
      name: "db",
      type: ["readiness"],
      adapter: pgAdapter({ connectionString: process.env.DATABASE_URL! }),
      schedule: { intervalMs: 30_000 },
    },
  ],
});

kit.start();

const app = new Hono();
const health = createFetchHandler(kit);
app.all("/healthz/*", (c) => health(c.req.raw));

export default app;
```

Point Kubernetes (or any orchestrator) at `GET /healthz/live`, `GET /healthz/ready`, and `GET /healthz/startup`. The handler also accepts HEAD and returns **405** for other methods. A failed readiness check returns **503** by default so the instance is taken out of rotation.

`kit.start()` is for a long-lived process. `pgAdapter({ connectionString })` opens an adapter-owned pool with `max: 1` and no query deadline. Pass the application's existing pool, with finite connection and statement limits, when you already have one. On `SIGTERM` or `SIGINT`, call `kit.beginDrain()` to make readiness fail immediately while liveness stays available. Give the load balancer time to remove the instance, then stop accepting connections and wait for active HTTP handlers to finish. Call `await kit.close()` before ending the application-owned pool with `await pool.end()`. If `kit.close()` times out, exit with failure rather than waiting for the pool to release a hung check's borrowed client. Keep the entire shutdown inside a deadline shorter than the orchestrator grace period. Serverless hosts run checks on demand and skip `kit.start()`. Complete framework wiring is in the [framework guide](https://healthzkit.dev/guide/frameworks). The runnable long-lived app is [`apps/example-node`](https://github.com/alasti-company/healthzkit.dev/tree/main/apps/example-node).

## Fetch, Next.js, Bun, Workers

`createFetchHandler` mounts the default routes on any Fetch-API server:

```ts
import { createFetchHandler, createHealthKit } from "healthzkit";

const kit = createHealthKit({
  output: { exposeError: false, exposeMetadata: false },
  checks: [
    {
      name: "process",
      type: ["liveness", "startup"],
      adapter: { check: async () => ({ status: "ok" }) },
    },
  ],
});

const handler = createFetchHandler(kit);

Deno.serve(handler); // also: Bun.serve({ fetch: handler })
```

GET and HEAD are served on the live, ready, and startup routes. The handler forwards every response header. Other methods on those routes return **405** with `Allow: GET, HEAD`. Unknown paths return **404**. Add a real readiness check before you rely on `/healthz/ready`. With the default rollup, a route that matches no checks returns 200. Call `kit.start()` only in a long-lived process.

```ts app/healthz/[route]/route.ts
import { createFetchHandler } from "healthzkit";
import { kit } from "../kit";

const handle = createFetchHandler(kit);

export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const OPTIONS = handle;
```

Build `kit` with filtered output, a process check for liveness and startup, and a real readiness check. Route Handlers are not cached by default. Leave out the `dynamic` export (it is rejected when Cache Components is enabled), and do not add `dynamic = "force-static"`, `revalidate`, or `"use cache"`.

On serverless Next.js hosts, the platform can freeze or discard an instance between invocations. Run checks on demand: omit `schedule` and do not call `kit.start()`. There is no process-wide drain on these hosts, so do not call `kit.beginDrain()`, `kit.close()`, or `pool.end()` at the end of a request. A long-lived `next start` process can schedule readiness, but Next.js owns its HTTP server and signal handling. The drain-then-close order needs a server you close yourself, such as a custom server. Without one, use the on-demand kit. See the [Next.js and Vercel guide](https://healthzkit.dev/guide/frameworks#nextjs-and-vercel) for the tested kit setup and host-specific behavior.

## Express

Install Express 5 and copy this middleware. Mount the quick start kit with `app.use(healthz(kit))`. Copy every header, including `Cache-Control` and `Allow`.

```ts healthz-mount.ts
import type { NextFunction, Request, Response } from "express";
import type { HealthKit } from "healthzkit";

export function healthz(kit: HealthKit) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const out = await kit.handleRequest({ method: req.method, path: req.baseUrl + req.path });
    if (!out) return next();
    // end(), not send(): send() adds an ETag and can answer a conditional probe with 304.
    res.status(out.status).set(out.headers).end(out.body);
  };
}
```

`handleRequest` covers startup, liveness, readiness, HEAD, and 405. Draining and bounded shutdown for Express, Fastify, Elysia, Hono, Next.js, and Node `http` are in the [framework guide](https://healthzkit.dev/guide/frameworks).

## `handleRequest`

If you already have a router, pass the incoming path:

```ts
const res = await kit.handleRequest({ path: "/healthz/ready", method: "GET" });
if (res) {
  // res.status, res.headers, res.body
}
```

`handleRequest` returns `null` when the path is not a probe route, so you can try it first and fall through.

## Structured results and observability

`await kit.checkLiveness()` and `await kit.checkReadiness()` return a typed
`HealthResponse` (`status`, `timestamp`, `checks`) without HTTP serialization. They
use the same checks, deadlines, in-flight deduplication, cache, `treatAs`, and rollup
as the HTTP methods. HTTP status mapping and output filtering happen afterward.
Structured results and hook payloads retain errors and metadata even when
`output.exposeError` is false. Treat them as internal diagnostics.

Hooks need no telemetry dependency. For example, log executions and accumulate
counts/durations in memory for your metrics exporter:

```ts
const counts = new Map<string, number>();
const durations = new Map<string, number>();
const kit = createHealthKit({
  checks: [
    { name: "process", type: ["liveness"], adapter: { check: async () => ({ status: "ok" }) } },
  ],
  hooks: {
    onCheckComplete(event) {
      console.info("health check", event);
      const key = `${event.name}:${event.status}:${event.source}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      durations.set(key, (durations.get(key) ?? 0) + event.duration);
    },
    onStatusChange(event) {
      console.info(`${event.name}: ${event.previousStatus} -> ${event.status}`);
    },
  },
});
const result = await kit.checkLiveness(); // HealthResponse, not an HTTP response
console.info(result.status);
```

For Prometheus and OpenTelemetry, record these events in your process. The recipe is the [observability guide](https://healthzkit.dev/guide/observability), and the runnable module is [`apps/example-telemetry`](https://github.com/alasti-company/healthzkit.dev/tree/main/apps/example-telemetry). Count duration, executions, and failures from `onCheckComplete`, and status transitions from `onStatusChange`. Use the check name, status, and source as labels. Leave error text and adapter metadata off those labels. Cached reads, including stale-cache failures, do not emit these hooks; read `cachedAt` on the structured result. Start the exporter with the process and shut it down inside the same deadline as `kit.close()`. Keep `@prometheus-io/client`, `prom-client`, and `@opentelemetry/*` in your application.

Both hooks receive the check `name`, configured probe `type` array, effective
`status` (after `treatAs`), execution `duration` in milliseconds, completion
`timestamp` (ISO), `result` (`CheckResult`), and `source`:

| Situation                                    | Hook behavior                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| On-demand execution                          | One completion with source `"on-demand"`                                                          |
| Initial/interval background execution        | One completion with source `"scheduled"`, even without probe traffic                              |
| Concurrent callers sharing an execution      | No additional events, including across probe types and structured/HTTP callers                    |
| Scheduling adopts an on-demand execution     | Keeps the original `"on-demand"` source; no additional event                                      |
| Cached reads, including stale-cache failures | No execution or transition event; use structured probe results to observe staleness               |
| Execution times out                          | One failure completion at the deadline; no additional event for repeated reads or late settlement |

`onStatusChange` additionally receives `previousStatus`. It tracks **per-check
execution status**, not aggregate probe status or custom rollup changes. The first
observation establishes the baseline; unchanged results emit only completion.
`stop()` resets the baseline and suppresses events from unfinished executions in
the stopped lifecycle. `close()` also suppresses hook events for checks still in
flight when shutdown starts. Restarting does not manufacture an event for reused work.

Callbacks are invoked in completion-then-transition order, receive separate cloned
payloads, and are not awaited. Synchronous exceptions and rejected promises are
ignored, so they cannot fail probes or stop scheduling. Keep synchronous callback
work short; enqueue expensive telemetry. Metadata that cannot be structured-cloned
is omitted from hook payloads, while the execution event still fires and structured
results retain the original metadata. Rollup functions always receive internal
diagnostics, including when HTTP error exposure is disabled.

## Routes and `basePath`

| Path                 | Behavior                                        |
| -------------------- | ----------------------------------------------- |
| `{basePath}/live`    | Runs checks whose `type` includes `"liveness"`  |
| `{basePath}/ready`   | Runs checks whose `type` includes `"readiness"` |
| `{basePath}/startup` | Runs checks whose `type` includes `"startup"`   |

Default `basePath` is `/healthz`. Override with `basePath` in config (e.g. `/api/health` → `/api/health/live`).

## Checks and adapters

Each check is a `CheckConfig`:

- **`name`** — Key in the response `checks` object. Must be unique across all checks, including different probe types; duplicate names throw during construction. Check names and the checks list are captured at construction, so later changes to the original configuration do not change them.
- **`type`** — One or more of `"liveness"`, `"readiness"`, and `"startup"`. Only checks that include the probe type run for that probe. With the default rollup, no matching checks returns **200** with empty `checks`; a custom rollup still determines the status.
- **`adapter`** — Must implement `HealthAdapter`: `check(context?: CheckContext): Promise<AdapterResult>`.
- **`timeout`** — Per-check timeout in ms. Default is **5000**, unless overridden by `defaults.timeout`.
- **`schedule`** — Optional `{ intervalMs, jitterMs? }`. When `kit.start()` has been called, the adapter runs in the background and results are **cached** (see [Scheduling](#scheduling)). Omit `jitterMs` for a fixed interval. Set it to spread replicas.
- **`onFail`** — Optional `httpStatus`, `treatAs` (e.g. map `"fail"` to `"degraded"` for rollup and body while adjusting HTTP status rules).
- **`onDegraded`** — Optional `httpStatus` override when this check and the overall rollup are `"degraded"` (see [HTTP status](#http-status)).

`AdapterResult`:

- **`status`**: `"ok" | "degraded" | "fail"`.
- **`error`**: Optional `Error` or string (included in the serialized check unless `output.exposeError` is `false`).
- **`metadata`**: Optional object merged into the check result.

Thrown errors from `adapter.check()` are treated as **`fail`** with the error message retained internally and included in full HTTP output when `exposeError` is true; status-only output omits errors.

Official adapters (Postgres, Redis, Kafka, S3, Prisma, Drizzle, and more) live in [`@healthzkit/*` packages](https://healthzkit.dev).

## Deadlines and cancellation

Healthzkit calls `check(context?: CheckContext)`, where `context.signal` is an `AbortSignal` that aborts when the check deadline expires or when `close()` starts. Existing zero-argument adapters continue to work. You can pass the signal to an API that supports cancellation:

```ts
import type { HealthAdapter } from "healthzkit";

const adapter: HealthAdapter = {
  async check(context) {
    const response = await fetch("https://api.example/health", {
      signal: context?.signal,
    });
    return { status: response.ok ? "ok" : "fail" };
  },
};
```

A deadline bounds the health response; it does not forcibly cancel driver work. Scheduling jitter waits before a background run starts and does not change this deadline. A probe does not wait out a pending initial delay. Adapters must use the signal with an API that supports cancellation. The HTTP adapter forwards it to `fetch`; database adapters may need driver-specific cancellation or client timeouts.

Within one kit, concurrent requests for the same check share one operation, including liveness and readiness requests. If it times out, later requests fail immediately until the underlying operation settles. A late result cannot turn that timeout into a success. After settlement, checks without an active scheduled cache start a fresh operation on the next request. Scheduled checks keep serving the cached result until a later interval refreshes it. Other checks and other kit instances run independently. Stopping or restarting scheduling does not release pending adapter work.

## Timing configuration

`timeout`, `defaults.timeout`, and `schedule.intervalMs` must be integer milliseconds from **1** to **2,147,483,647** (the timer limit), inclusive. `createHealthKit()` and `new HealthKit()` throw a `RangeError` during construction for invalid values, with the field and check name where applicable. Defaults are validated even when overridden by every check.

`schedule.jitterMs`, when set, must be an integer from **0** through that check's `intervalMs`, inclusive. **0** selects a fixed interval, the same schedule as omitting `jitterMs`. A value above the interval, or a negative, fractional, or non-finite value, throws a `RangeError` naming the check and `schedule.jitterMs`.

Zero does **not** disable a timeout or an interval. Those settings reject zero, along with negative, fractional, non-finite, and oversized values, instead of relying on runtime timer coercion. Omit `timeout` to inherit `defaults.timeout` or **5,000ms**; omit `schedule` to run on demand. Timing settings are captured at construction, so mutating the original defaults or schedule afterward does not change them.

## Scheduling

For expensive checks (database, external APIs), run them on a timer and serve probes from cache:

```ts
const kit = createHealthKit({
  checks: [
    {
      name: "db",
      type: ["readiness"],
      adapter: { check: async () => ({ status: "ok" }) },
      schedule: { intervalMs: 30_000 },
    },
  ],
});

kit.start(); // starts background intervals for checks that define schedule
// ... on shutdown:
await kit.close();
```

- **`start()`** is idempotent (second call is a no-op).
- **`stop()`** clears intervals, pending jitter delays, and the cache.
- When a cached result is used, that check’s **`latency`** is **0** and **`cachedAt`** is an ISO timestamp on the check result.

Scheduled runs use the check's **`timeout`**, then **`defaults.timeout`**, then **5,000ms**. A timeout replaces the cached result with a failure. Refreshes do not overlap: if an adapter remains pending after its timeout, later refreshes skip it until it settles. A late result cannot overwrite the timeout failure.

A cached success becomes a failure when its age reaches **`intervalMs + jitterMs + timeout`**. `jitterMs` is **0** when it is omitted, so the limit stays **`intervalMs + timeout`**. That window is one interval, the maximum jitter delay, and one refresh deadline. Healthzkit does not serve a cached success older than the limit. Failures follow your configured `onFail` behavior. While the initial scheduled check is pending, probes await that same check and share its result or timeout. If that run is still waiting for its initial jitter delay, the probe starts it immediately and then shares it. When scheduling is inactive and there is no cached result, probes run the check on demand with the same timeout.

Scheduling timers use `unref` when available so they do not keep the process alive by themselves.

### Jitter

Replicas that call `start()` together can run the same scheduled check at the same moments and burst traffic onto a dependency. Opt in per check with `schedule.jitterMs`:

```ts
schedule: { intervalMs: 30_000, jitterMs: 5_000 }
```

Omit `jitterMs`, or set it to **0**, and the first run starts immediately, then repeats every `intervalMs`. Healthzkit does not draw a random delay for that schedule.

When `jitterMs` is greater than 0, each initial run and each refresh draws a new uniform integer from **0** through **`jitterMs`** milliseconds, inclusive. The initial run waits only that delay. Each refresh attempt waits **`intervalMs` plus a new draw**. If the previous adapter run is still pending, that attempt is skipped until it settles. Refresh attempts are at least `intervalMs` apart and at most **`intervalMs + jitterMs`** apart. `stop()` drops a delay that has not started a run. `start()` after `stop()` draws new delays. Checks draw independently.

Jitter only moves the start of a background run. The check deadline still begins when the adapter run starts, and it still lasts for the check's **`timeout`**, then **`defaults.timeout`**, then **5,000ms**. A probe does not wait out a remaining initial delay, so that response stays inside the check deadline. The freshness limit includes `jitterMs` so a refresh that uses the full extra delay can still finish inside its deadline. The deadline itself does not grow.

## Startup and draining

```ts
let initialized = false;
const kit = createHealthKit({
  checks: [
    {
      name: "initialization",
      type: ["startup"],
      adapter: { check: async () => ({ status: initialized ? "ok" : "fail" }) },
    },
  ],
});
// Set initialized from your application initialization code.
// Serve kit.handleStartup() directly or mount createFetchHandler(kit).
// During your application's shutdown handler:
kit.beginDrain();
kit.stop();
```

Set `initialized` to `true` when initialization finishes. Startup checks use the same timeout, cache, rollup, and HTTP rules as other checks. Pending startup work is awaited until it settles or times out. Success is not latched: later probes re-evaluate on demand or read the scheduled cache. Kubernetes stops invoking its startup probe after success. With no startup checks, startup returns 200 with empty checks. Startup does not automatically gate readiness; include a check in both types if needed.

`beginDrain()` permanently puts this instance into draining state. Every new readiness request immediately returns **503**, with health status `fail` and empty `checks`, even if cached checks are healthy or custom rollup/HTTP settings would return success. Pending readiness requests also fail when their checks finish. Draining does not cancel pending work, stop scheduling, or change startup/liveness evaluation. Liveness can still fail independently. Both JSON and text output keep their configured format.

Repeated `beginDrain()`, `start()`, and `stop()` calls are safe. `stop()` only stops scheduling and clears its cache; on-demand checks remain usable. `start()` can restart scheduling after `stop()`, but neither resets drain state. Create a new kit for a new application lifecycle. No signal handlers or resource cleanup are installed: your application owns shutdown and adapter resources.

`handleRequest()` recognizes exact live, ready, and startup paths, accepts GET (also when method is omitted) and HEAD, and returns 405 with `Allow: GET, HEAD` for other methods on recognized paths. HEAD runs the same checks but omits the response body. Unknown paths return `null`. `createFetchHandler()` also strips URL query strings and returns 404 for unknown paths.

## Rollup status

Overall `HealthResponse.status` is computed from all check results for that probe:

1. Any **`fail`** → **`fail`** (unless remapped by `onFail.treatAs` on that check).
2. Else any **`degraded`** → **`degraded`**.
3. Else **`ok`**.

Override with `rollup.computeStatus(results)` for custom rules.

## HTTP status

Response **`status`** (HTTP code) is derived from the rolled-up health status and your config:

- Any check with **`status === "fail"`** and **`onFail.httpStatus`** set → that value is returned (first matching check in config order wins among failed checks with a custom status).
- Else if rollup is **`fail`**: `defaults.onFail.httpStatus` or **503**.
- Else if rollup is **`degraded`**: the first check in config order with **`status === "degraded"`** and **`onDegraded.httpStatus`** set wins. If none matches, use `defaults.onDegraded.httpStatus` or **200**. A degraded override never takes precedence over a failed rollup.
- Else **200**.

Note: `onFail.treatAs` changes the **check** status before HTTP mapping. A failure remapped to `"degraded"` uses `onDegraded.httpStatus` / degraded defaults, not `onFail.httpStatus`. Custom rollups to `"ok"` or `"fail"` do not use degraded overrides.

## Output

`output` on the root config:

- **`format`**: `"json"` (default) or `"text"`.
  - JSON: `Content-Type: application/json`, full output serializes `HealthResponse` after applying exposure controls.
  - Text: `Content-Type: text/plain`, human-readable lines (`status:`, then each check with latency and optional error).
- **`exposeError`**: Default **true**. If **false**, the `error` field is omitted from each check in the payload.
- **`exposeMetadata`**: Default **true**, preserving all adapter metadata in JSON. Set **false** to omit metadata, or pass a readonly array of JSON Pointer paths such as `["/region", "/service/version"]` to include only those scalar leaves. An empty array omits metadata. Text output never includes metadata.
- **`detail`**: `"full"` (default) or `"status"`. Status-only JSON is exactly `{"status":"ok"}` (or `"degraded"` / `"fail"`); text is exactly `status: ok`. It omits timestamps, check names, latency, cache details, errors, and metadata, regardless of other exposure settings.

Every health response includes `Cache-Control: no-store`, for successful and failing checks. Fetch helpers preserve this header, including on HEAD responses with no body. Your framework integration should forward all response headers.

### Public endpoints

Use status-only output for endpoints exposed outside your trusted network:

```ts
import { createHealthKit } from "healthzkit";

const kit = createHealthKit({
  checks: [
    {
      name: "process",
      type: ["liveness"],
      adapter: { check: async () => ({ status: "ok" }) },
    },
  ],
  output: {
    detail: "status",
    exposeError: false,
    exposeMetadata: false,
  },
});
```

If you need per-check status and timing, use `detail: "full"` with `exposeError: false` and `exposeMetadata: false`. Check names remain visible in full output. To expose selected metadata, use `exposeMetadata: ["/region", "/service/version"]` and review those values for sensitive content.

Allowlists use exact JSON Pointer paths, with `~1` for `/` and `~0` for `~` in a key. Only own data properties of plain objects are traversed, and only strings, booleans, null, and finite numbers are copied. Selecting `/service` does not include an object or its children; select `/service/version` explicitly. Arrays (including their elements), accessors, class instances, inherited properties, and non-JSON values are excluded. Invalid or missing paths and paths containing `__proto__`, `prototype`, `constructor`, or `toJSON` segments are ignored. There are no wildcards. This prevents a newly added nested secret or custom serializer from being included through an allowed parent.

These controls filter only serialized HTTP output in both formats. Check execution, scheduler caches, internal structured diagnostics, custom rollup inputs, and HTTP status selection retain full diagnostics. Observability integrations should use internal results before output filtering. `HealthResponse` continues to describe the full internal response; status-only JSON has only its `status` field.

The error-exposure default remains **true** for compatibility; metadata remains exposed by default too. No breaking default change or version migration is required. Opt in to safer public settings when upgrading. Previously, `exposeError: false` also removed errors before custom rollup evaluation; rollups now always receive the captured error so output settings cannot alter health evaluation.

## Types (public API)

Exported from `healthzkit`:

**Runtime**

- `createHealthKit(config)` → `HealthKit`
- `HealthKitCloseTimeoutError`: close deadline error with `timeoutMs`
- `HealthKit`: `start()`, `stop()`, `close(): Promise<void>`, `beginDrain()`, `checkLiveness()`, `checkReadiness()`, `checkStartup()`, `handleRequest(req)`, `handleLiveness()`, `handleReadiness()`, `handleStartup()`

- `toFetchResponse(res, method?)` → Fetch `Response` (`HEAD` omits the body)
- `createFetchHandler(kit)` → `(request: Request) => Promise<Response>`

**Types**

- `HealthkitConfig`, `CheckConfig`, `CheckContext`, `HealthAdapter`, `AdapterResult`, `CheckResult`, `HealthResponse`
- `CheckStatus`, `CheckType`, `RollupConfig`, `OutputConfig`, `DefaultsConfig`
- `AgnosticRequest`, `AgnosticResponse`
- `ObservabilityHooks`, `CheckCompleteEvent`, `StatusChangeEvent`

`AgnosticResponse` is `{ status: number; headers: Record<string, string>; body: string }` so you can map it to Express, Fastify, `fetch` `Response`, etc.

## Development (this repo)

From the package directory:

```bash
vp install
vp test
vp pack
```

See the repo root `AGENTS.md` for Vite+ / `vp` conventions.

## Shutdown and disposal

```ts
// First stop accepting traffic and drain your application's requests.
// Then release resources created by health adapters:
await kit.close();
```

`stop()` only stops scheduling and clears cached results. You can restart scheduling or run checks on demand afterward. It does not dispose adapters. `close()` is terminal and immediately stops scheduling; every call returns the same promise, including after a cleanup failure.

Close aborts any non-aborted `AbortSignal` passed to checks that are still running with `Error("HealthKit is closing")` (operations that already timed out retain their timeout reason), then waits for requests already accepted by the kit and for the underlying scheduled and on-demand adapter operations to settle. A check's response timeout does not end its underlying work. Drivers that honor the signal can settle and release borrowed connections promptly; drivers that ignore it still run until they finish or hit their own timeout. By default, close has no shutdown deadline, so an adapter that never settles can keep close pending. Drain application traffic separately before closing.

Once close begins, `start()` throws `Error("HealthKit is closed")`. `handleLiveness()`, `handleReadiness()`, and matching `handleRequest()` calls reject with that error. Unmatched paths still return `null`; path matching remains available. Requests accepted before close retain their normal timeout and result handling; a pending scheduled result can report that scheduling was stopped.

Close calls each distinct adapter object's optional `dispose()` hook once, after pending work settles or the configured close deadline expires. Check-only custom adapters remain valid. All cleanup hooks are attempted even if another hook fails. Cleanup failures cause close to reject with an `AggregateError` if cleanup finishes before the close deadline (or none is configured). Its `errors` array follows adapter configuration order. Repeated close calls retain that rejection and do not retry cleanup. Check failures are reported through health responses, not added to cleanup errors.

Set `closeTimeoutMs` when you create the kit to bound the entire close operation, including accepted requests, underlying checks, and disposal. It must be an integer from **1** through **2,147,483,647** milliseconds; invalid values throw a `RangeError` at construction. The deadline starts on the first `close()` call. Omit it to keep unlimited waiting.

```ts
import { createHealthKit, HealthKitCloseTimeoutError } from "healthzkit";
import { httpAdapter } from "@healthzkit/http/http";

const kit = createHealthKit({
  closeTimeoutMs: 10_000,
  checks: [
    {
      name: "api",
      type: ["readiness"],
      adapter: httpAdapter({ url: "https://example.com" }),
    },
  ],
});

// After draining application traffic:
try {
  await kit.close();
} catch (error) {
  if (!(error instanceof HealthKitCloseTimeoutError)) throw error;
  console.error(`Health checks or cleanup exceeded ${error.timeoutMs}ms`);
}
```

When the deadline fires, close stops waiting for pending work, attempts every distinct adapter's `dispose()`, and rejects with `HealthKitCloseTimeoutError` (`name: "HealthKitCloseTimeoutError"`, `timeoutMs` equal to the configured limit). A hung disposal hook cannot extend that deadline. Disposal may run while checks are still pending. The deadline does not force driver work or cleanup to finish, and it does not add another signal abort. Accepted health requests retain their own timeout and result handling. Late cleanup failures are observed internally; repeated close calls keep the same timeout rejection and do not retry disposal. Keep an application-level deadline for server shutdown and resources you own.

Official adapters dispose only resources they create. Supplied clients, pools, connections, and their agents remain yours to close. Persistent drivers use their `end`, `close`, `quit`, `disconnect`, or `destroy` API as appropriate; checked-out pool connections are released before pool cleanup. AWS SDK v3 clients use `destroy()`. When you pass `config` to an AWS SDK v3 adapter, disposal calls `destroy()` on the constructed client, including its request handler and any agents owned by that handler. Passing `config.requestHandler` (including handler options with custom agents) transfers their shutdown lifecycle to that client. To retain ownership of a shared handler or agent, construct the AWS client yourself and pass `client`; the adapter never destroys supplied clients. KafkaJS checks run serially and disconnect their admin after each check. Later checks retry failed disconnects before creating another admin, returning a failed result while cleanup remains blocked. Disposal retries retained failures and reports any remaining errors. HTTP-based Upstash and MinIO clients have no client disposal API here; caller-provided HTTP agents remain caller-owned.

For official adapters that expose `dispose()`, direct users can call `await adapter.dispose?.()` for terminal, idempotent disposal that waits for active checks. Later direct checks return a failure without opening resources. Do not reuse a disposed adapter in another kit. Share an adapter across checks in the same kit only when those checks should share its resource lifetime.

For custom adapters, implement `dispose(): void | Promise<void>` to release only resources the adapter owns. Make it idempotent if the same adapter might be disposed directly or shared across kits. Do not await `kit.close()` from inside that kit's check or disposal hook, because close waits for those callbacks.
