# Prometheus and OpenTelemetry example

Long-lived Node.js process that records healthzkit check duration, execution count, failure count, and status transitions. `@prometheus-io/client` (the maintained Prometheus client; `prom-client` is the old package name) and `@opentelemetry/*` stay in this application. They are not dependencies of `healthzkit` or the adapter packages.

The same modules are the [Prometheus and OpenTelemetry](https://healthzkit.dev/guide/observability) guide. `vp run test:docs` fails when that guide drifts from these files, and `vp test` fails when the wiring drifts from the hook API.

## Run

From the repository root, after `vp install` and `vp run -r build`:

```bash
vp run --filter @healthzkit/example-telemetry start
```

Prometheus metrics listen on `0.0.0.0:9464/metrics`. `METRICS_HOST`, `METRICS_PORT`, and `SHUTDOWN_DEADLINE_MS` override the bind address, port, and shutdown deadline. OpenTelemetry metrics export to the console every 60 seconds. Replace `ConsoleMetricExporter` with an OTLP exporter in your process.

`SIGTERM` or Ctrl-C calls `kit.beginDrain()`, then races `kit.close()`, the metrics server, and `provider.shutdown()` against one deadline. This process is not for Workers or other serverless hosts. Run checks on demand there, and export through the host's telemetry pipeline.

## Test

```bash
vp run --filter @healthzkit/example-telemetry test
```
