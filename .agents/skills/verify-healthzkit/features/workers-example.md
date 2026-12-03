# Workers example (on-demand checks, HTML index)

`apps/example-hono` runs on Cloudflare Workers (locally: `wrangler dev` / workerd). It never calls `kit.start()`; every probe runs its checks on demand. `/` is an HTML page linking the three probe routes. Readiness uses `httpAdapter({ url: "https://example.com", timeout: 1_500 })` from `@healthzkit/http`.

Source: `apps/example-hono/src/index.ts`, `apps/example-hono/wrangler.jsonc`, `packages/http/src/**`. No tests in the example; `packages/http/tests/**` cover the adapter.

## Sub-features

- **WK-1** Index page: heading and three links to the probe routes, built from the request origin.
- **WK-2** Liveness/startup: 200 `{"status":"ok",...,"checks":{"process":...}}`.
- **WK-3** Readiness via `httpAdapter`: 200 when the upstream is reachable, 503 otherwise, with errors hidden.
- **WK-4** Methods: 405 + `allow: GET, HEAD` for POST on health routes.

## How to get to it (user POV)

- Open `http://127.0.0.1:8787/` and click a probe link; or curl the routes.

## Driving it with control-healthzkit

Preconditions: `$H prepare hono` (default `prepare` includes it).

Browser (proven):

```js
// after browser_navigate('http://127.0.0.1:8787/')
await expect(page.getByRole("heading", { name: "healthzkit example endpoints" })).toBeVisible();
await expect(page.getByRole("link")).toHaveCount(3);
await page.getByRole("link", { name: "GET /healthz/live" }).click();
await expect(page).toHaveURL("/healthz/live");
await expect(page.getByText('"status":"ok"')).toBeVisible();
```

Then `$H capture wk-live`.

API:

```bash
$H api GET /healthz/live --target hono      # 200
$H api GET /healthz/startup --target hono   # 200
$H api GET /healthz/ready --target hono     # 503 in the Inspect sandbox (see gotcha)
$H api POST /healthz/live --target hono     # 405, allow: GET, HEAD
```

To prove `httpAdapter` success/failure paths, use a lab module instead: `const { httpAdapter } = await importPackage("@healthzkit/http")` against `http://127.0.0.1:3100/` (200) and `http://127.0.0.1:9/` (refused).

## Gotchas

- In the Inspect sandbox workerd cannot reach `https://example.com` (it bypasses the egress proxy), so `/healthz/ready` is 503 `upstream: fail`. Treat that as environmental; report a WK-3 success path as skipped or prove it with the lab.
- Wrangler hot-reloads `src/index.ts`; changes in `packages/http` or core need a rebuild, which `prepare` does automatically (and restarts wrangler).
- Responses from workerd are gzip-encoded (`content-encoding: gzip`); `api` prints the decoded body.
- Deploying (`wrangler deploy`) is out of scope locally.
