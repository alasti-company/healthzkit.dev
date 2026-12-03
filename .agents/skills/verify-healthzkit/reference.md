# verify-healthzkit reference

## Launch internals

- **State:** `/tmp/verify-healthzkit/state.json` records each started process (pid = process-group id, command, log, source hash it was built from), the lockfile hash of the last install, and the source hash of the last build. Logs: `/tmp/verify-healthzkit/<service>.log`.
- **Install:** `vp install --frozen-lockfile` runs only when `pnpm-lock.yaml` differs from the recorded hash (always on the first run in a sandbox; ~1 s when already installed).
- **Build:** `vp run -r build` (~5 s) runs when dist is missing or the hash of `packages/*/src/**`, `packages/*/package.json`, `apps/example-node/{src,package.json}`, `apps/example-hono/src`, and `tools/shared` (tracked and untracked files) changed. A rebuild restarts node and hono. The docs server is not restarted: Mintlify hot-reloads MDX and `docs.json`.
- **node:** `node dist/index.mjs` in `apps/example-node` with `DATABASE_URL` pointed at the helper's Postgres and `PORT=3100` (the README default 3000 collides with Mintlify's default).
- **hono:** `wrangler dev --ip 127.0.0.1 --port 8787 --persist-to /tmp/verify-healthzkit/wrangler-state` in `apps/example-hono`, with metrics off. Wrangler writes `apps/example-hono/.wrangler/` (gitignored).
- **docs:** `npx --yes mint@4.2.890 dev --port 3333 --no-open` in `apps/docs` (the version pinned by the package's `dev` script). Writes only to `~/.mintlify` and the npx cache.
- **Postgres:** container `verify-healthzkit-pg` (label `verify-healthzkit=1`), `postgres:17-alpine` (same image as `tools/integration/compose.yml`, so pulls are shared), published on `127.0.0.1:55433` so it never collides with the integration suite's `55432`. Readiness is `psql -tAc 'select 1'` inside the container.
- **Ownership:** a port is reused only when its listener belongs to a process group the helper started. Otherwise the helper stops and prints the holder's pid and command; it never kills foreign processes. A container with the same name but without the label is refused too.
- **Zombies:** processes are reparented to the sandbox's init, which does not reap them, so the helper treats a `Z` state in `/proc/<pid>/stat` as exited.
- **Node heap:** the default V8 heap here is ~580 MiB. The build, wrangler, and Mintlify run fine within it; the repository sets no `--max-old-space-size`, so the helper adds none.

## Lab modules

`$H lab <file.mjs> [--start]` imports the built `healthzkit` from `packages/healthzkit/dist`, calls the module's default export, and serves the result with `createFetchHandler` on `127.0.0.1:3200` (any non-health path is 404, other methods on health paths are 405). `--start` calls `kit.start()` so `schedule` options take effect. The default export receives:

- `healthzkit`: the built core module (`createHealthKit`, `HealthKit`, `createFetchHandler`, `toFetchResponse`).
- `importPackage(spec)`: imports a workspace package's built export, e.g. `"@healthzkit/postgres/pg"`, `"@healthzkit/http"`, `"@healthzkit/redis/ioredis"`; it reads the package's `exports` map, so it fails clearly when a subpath is missing.
- `importFrom(workspaceDir, spec)`: imports a driver from that workspace's `node_modules`, e.g. `importFrom("apps/example-node", "pg")` or `importFrom("packages/redis", "ioredis")` (drivers are dev dependencies of their adapter package).
- `pgUrl`: the helper's Postgres URL.

It may return either a config object or a `HealthKit`. Lab output is logged to `/tmp/verify-healthzkit/lab.log`; module errors show there and in the `lab` failure output. Rebuilds happen automatically before the lab starts.

## Gotchas

- **Keep-alive delays drain.** The example's `server.close()` waits for open connections. A tab on `:3100` in the shared browser, or a client polling over keep-alive, holds the process until the 25 s hard deadline, which logs `Shutdown deadline exceeded` and exits 1. The helper's probes use one connection per request so `drain` measures the app, not the probe. If a claim is about shutdown with keep-alive clients, reproduce it deliberately and say so.
- **Hono readiness in the sandbox.** `upstream` targets `https://example.com`; workerd does not use the sandbox's HTTP proxy, so it fails fast (`{"status":"fail",...}`, 503).
- **Chrome JSON viewer.** Probe responses render as one text node plus a `Pretty-print` checkbox; assert with `page.getByText('"status":"ok"')` substrings, and reload rather than waiting because the page does not update by itself.
- **Readiness lag is expected.** The node example's database check is scheduled every 5 s with a 2 s timeout; a flip takes up to ~7 s. Do not report the lag as a bug.
- **`prepare` after `drain`.** `drain` removes node from the state; `prepare node` starts a fresh one in ~1 s.
- **Docs headings.** Mintlify pages contain many headings; select with `{ name: '<page title>', exact: true }`. Adapter groups in the sidebar (`Queues`, `Databases`, `Storage`, `Search`, `Runtime`, `Platforms`, `HTTP`) are collapsed buttons; click the group before its page link.
- **First docker pull is slow.** `postgres:17-alpine` took several minutes to pull in a fresh sandbox; `prepare` prints when it is pulling. Later runs reuse the image.
- **Formatting.** `vp check` formats tracked files; this skill's helper has no extension, so oxfmt ignores it.
