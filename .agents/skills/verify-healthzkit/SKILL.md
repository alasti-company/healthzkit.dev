---
name: verify-healthzkit
description: Run and verify healthzkit locally — the Node.js example service (Hono + Postgres, /healthz probes, scheduled readiness, graceful drain), the Cloudflare Workers example under wrangler dev, a scratch "lab" kit for core-library and adapter behavior, and the Mintlify docs site. Use whenever healthzkit must run locally to check a change, including when the Verification agent loads it from .inspect/verification/config.yml.
---

# Verify healthzkit locally

healthzkit is a library, so "the product" is what an application built on it serves: `/healthz/live`, `/healthz/ready`, and `/healthz/startup` with JSON (or text) bodies and HTTP status codes. There is no sign-in anywhere. Verify a change through the surface it affects:

| Surface                                     | Origin                  | What it exercises                                                                                      |
| ------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `node` — `apps/example-node`                | `http://127.0.0.1:3100` | Core runner, HTTP mapping, output filtering, scheduled readiness against real Postgres, drain/shutdown |
| `hono` — `apps/example-hono` (wrangler dev) | `http://127.0.0.1:8787` | On-demand checks in Workers, `@healthzkit/http`, the HTML index page                                   |
| `lab` — scratch kit from a `/tmp` module    | `http://127.0.0.1:3200` | Any core option or adapter the examples do not configure                                               |
| `docs` — `apps/docs` (Mintlify)             | `http://127.0.0.1:3333` | Documentation pages and navigation                                                                     |

The helper is `.agents/skills/verify-healthzkit/control-healthzkit` (Node, no extra deps). Run it from the repository root. It writes only under `/tmp/verify-healthzkit/` (logs, `state.json`, artifacts) and never edits tracked files. Feature map: `features/README.md`. Launch internals and the full gotcha list: `reference.md`.

## Quick start

```bash
H=.agents/skills/verify-healthzkit/control-healthzkit
export VERIFY_RUN=pr-check          # artifact directory name under /tmp/verify-healthzkit/artifacts/
$H prepare                          # node + hono; add `docs` or use `all` when docs changed
$H api GET /healthz/ready           # status, headers, body from the node example
```

`prepare` installs (only when `pnpm-lock.yaml` changed), builds with `vp run -r build` (only when package/example source changed since its last build), starts or reuses Postgres (`verify-healthzkit-pg`, `127.0.0.1:55433`), the node example, and wrangler dev, then waits until node `/healthz/ready` and `/` both return 200 and hono `/` and `/healthz/live` return 200. Cold: ~10 s with dependencies installed and the Postgres image cached; the first `docker pull postgres:17-alpine` can take several minutes. Warm: under 1 s. After you or a rebase changes source, just rerun `prepare`: it rebuilds and restarts what it owns. Never restart processes by hand.

## Commands

```bash
$H prepare [node|hono|docs|all] [--rebuild]   # start/reuse and wait until usable (default: node hono)
$H up [targets]                               # same, without waiting
$H doctor                                     # read-only: processes, ports, built vs current source, shared browser; exit 1 if stale/dead
$H shared-login                               # confirms the shared browser at 127.0.0.1:9222; no auth to add
$H api <METHOD> <path> [--target node|hono|lab|docs] [--data '<json>'|@file] [-H 'k: v'] [--save name]
$H watch [paths...] [--target node] [--seconds 12] [--until 'ready=503'] [--save name]   # probe timeline, 2 polls/s
$H db stop | db start | db status | db sql 'select 1'   # Postgres outage/recovery for readiness
$H drain [--signal SIGTERM] [--save name]     # signal the node example, record live/ready/'/' until exit
$H lab /tmp/verify-healthzkit/<file>.mjs [--start]  # serve a scratch kit on :3200; `$H lab-stop` stops it
$H capture <name> [--url <substring>]         # shared browser app tab -> <name>.png + <name>.aria.txt
$H gif <video.mp4>                            # GIF beside a recording_end video (<=15 s, <=10 MB)
$H logs [node|hono|docs|lab] [lines]
$H cleanup                                    # stop helper processes, remove its container; artifacts kept
```

`api` uses one connection per request and prints `HTTP <status>`, response headers, and the body. `--save` (also on `watch` and `drain`) writes `<name>.txt` into `/tmp/verify-healthzkit/artifacts/$VERIFY_RUN/` (default `adhoc`), adding `-2`, `-3` instead of overwriting, and prints the path.

## Drive with Inspect's browser tools

1. Call `browser_state` once if the shared browser is not running (it starts it).
2. `$H prepare && $H shared-login` (add `docs` to `prepare` when needed).
3. `browser_navigate` to the origin and confirm the landmark in the returned accessibility tree:
   - hono `http://127.0.0.1:8787/` → `heading "healthzkit example endpoints"` and three links `GET /healthz/startup|live|ready`.
   - node `http://127.0.0.1:3100/healthz/ready` → a `text` node containing `{"status":"ok"` and `"database":{"status":"ok"` (Chrome's JSON viewer, with a `checkbox "Pretty-print"`). `/` shows `{"message":"hello"}`.
   - docs `http://127.0.0.1:3333/guide/getting-started` → `navigation "Pages"` and `heading "Getting started"`.
4. Drive with `browser_repl` (a `step` on every call while recording; assert with `expect`; never `page.evaluate` to act). Examples:
   ```js
   await page.getByRole("link", { name: "GET /healthz/live" }).click();
   await expect(page).toHaveURL("/healthz/live");
   await expect(page.getByText('"status":"ok"')).toBeVisible();
   ```
   ```js
   // readiness after `$H db stop` (run from Bash between calls); the DB check refreshes every 5 s
   for (let i = 0; i < 20; i++) {
     await page.reload();
     if ((await page.locator("body").innerText()).includes('"status":"fail"')) break;
     await sleep(500);
   }
   await expect(page.getByText('"database":{"status":"fail"')).toBeVisible();
   ```
   ```js
   const nav = page.getByRole("navigation", { name: "Pages" });
   await nav.getByRole("button", { name: "Databases" }).click();
   await nav.getByRole("link", { name: "Postgres" }).click();
   await expect(page.getByRole("heading", { name: "Postgres adapter", exact: true })).toBeVisible();
   ```
5. Save the state with `$H capture <name>` (it picks the tab on one of the origins above; `--url` to choose). Wrap one behavior per `recording_start` / `recording_end`, then `$H gif <video path from recording_end>`.

Most claims about probe status codes and bodies are better proven with `api`, `watch`, and `drain` output than with screenshots; use the browser for the hono HTML page, the docs, and when a reviewer needs to see the flow.

## Backend and side effects

- Status mapping and methods: `$H api HEAD /healthz/live` (200, empty body), `$H api POST /healthz/ready` (405, `allow: GET, HEAD`), `$H api GET /nope` (404 from Hono).
- Readiness outage: `$H db stop`, then `$H watch /healthz/ready --until 'ready=503' --save outage`, then `$H db start` and watch for 200. Expect up to ~7 s (5 s interval + 2 s timeout) before the cached result flips.
- Shutdown: `$H drain --save drain`. Expected: `ready=503(fail)` and `/=503` immediately, `live=200(ok)` throughout, connections refused at ~5 s, then `process exited`. Then `$H prepare node`.
- Database: `$H db sql 'select count(*) from pg_stat_activity'` (pool connections), or `docker exec verify-healthzkit-pg psql -U postgres -h 127.0.0.1`.
- Anything the examples do not configure (custom `onFail`/`onDegraded` status, `format: "text"`, `exposeError`, `basePath`, rollup, hooks, an adapter): write a lab module under `/tmp/verify-healthzkit/` and serve it. See `features/core-http-probes.md` for the module shape.
- Unit tests remain the fastest proof for library internals: `vp test` (root) or `vp run --filter <package> test`. Real-service adapter tests: `tools/integration/README.md` (Docker Compose, other ports).

## Fixtures

No users or seed data. Postgres is a stock `postgres:17-alpine` with password `example` (URL `postgres://postgres:example@127.0.0.1:55433/postgres`, also passed to lab modules as `pgUrl`). Load extra SQL with `$H db sql '<statements>'`; it lives only in the helper's container and disappears on `cleanup`.

## Cannot run locally

Report these as skipped: Kubernetes probes/rollouts (`apps/example-node/k8s.yaml`), the Docker image build in CI terms (you may still `docker build -f apps/example-node/Dockerfile .`), `wrangler deploy`, Mintlify hosting, npm publishing. In the Inspect sandbox the hono example's `/healthz/ready` returns 503 because workerd cannot reach `https://example.com` through the egress proxy; treat that as environmental, not a regression (`/healthz/live` and `/healthz/startup` must be 200).

## Gotchas (short list; more in reference.md)

- Before `drain`, navigate the shared browser away from `:3100`; a browser tab or keep-alive client holding a socket keeps `server.close()` waiting until the 25 s deadline (`Shutdown deadline exceeded`, exit 1).
- The docs' first `prepare docs` downloads `mint@4.2.890` through npx (1–3 min); later starts take ~7 s.
- `getByRole('heading', { level: 1 })` is not filtered by level in this driver; use the heading name with `exact: true`.
