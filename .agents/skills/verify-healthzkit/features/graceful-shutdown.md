# Drain and graceful shutdown

On SIGTERM/SIGINT the node example calls `kit.beginDrain()` (readiness → 503 with empty `checks`, scheduling stops), answers business requests with 503, keeps liveness 200, waits a 5 s propagation delay, closes the HTTP server, then `kit.close()` and `pool.end()`. A 25 s hard deadline exits 1. Repeated signals share one shutdown.

Source: `apps/example-node/src/shutdown.ts` (`createShutdown`), `apps/example-node/src/index.ts` (signal wiring, `drainMs`, `deadlineMs`), `apps/example-node/src/app.ts` (`beginDrain`), `packages/healthzkit/src/healthkit.ts` (`beginDrain`, `stop`, `close`). Tests: `apps/example-node/tests/app.test.ts`, `packages/healthzkit/tests/{close,lifecycle}.test.ts`.

## Sub-features

- **GS-1** Immediate drain: `/healthz/ready` 503 `{"status":"fail",...,"checks":{}}` and `/` 503 right after the signal.
- **GS-2** Liveness unaffected: `/healthz/live` 200 until the listener closes.
- **GS-3** Propagation delay: listener keeps accepting for ~5 s, then connections are refused.
- **GS-4** Clean exit: the process exits shortly after the listener closes (not at the 25 s deadline).
- **GS-5** Idempotence: a second signal does not restart the shutdown.

## How to get to it (user POV)

- Kubernetes sends SIGTERM during a rollout; Ctrl-C locally.

## Driving it with control-healthzkit

Preconditions: `$H prepare node`, and the shared browser not on `http://127.0.0.1:3100` (navigate it elsewhere first).

```bash
$H drain --save gs-drain
# expected (proven):
#   before: /healthz/live=200(ok)  /healthz/ready=200(ok)  /=200
#   +  0.0s  sent SIGTERM to pid N
#   +  0.0s  /healthz/live=200(ok)  /healthz/ready=503(fail)  /=503
#   ...      (same until ~4.5 s)
#   process exited after 5.0s
$H prepare node                     # start it again
```

GS-5: `$H drain --signal SIGINT` covers the other signal; for a double signal, send one manually with `kill -TERM <pid from $H doctor>` right after starting `drain` and check that the timeline is unchanged. The process exit code is not observable (the process is reparented); a deadline exit shows `Shutdown deadline exceeded` in the log tail that `drain` prints.

## Gotchas

- Keep-alive clients (a browser tab on `:3100`, `fetch`/undici, `curl --keepalive` loops) hold sockets open and push the exit to the 25 s deadline with `Shutdown deadline exceeded`. The helper's probes are one-connection-per-request so that this does not happen by accident.
- `drain` removes node from the helper state; `doctor` will then report it as not started until `prepare node`.
