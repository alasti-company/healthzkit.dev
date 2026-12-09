import { createHealthKit } from "healthzkit";
import {
  closeServer,
  createHealthTelemetry,
  shutdownWithin,
  startPrometheusServer,
} from "./telemetry.ts";

function integerInRange(
  value: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
) {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`Invalid ${name}`);
  return parsed;
}

const telemetry = createHealthTelemetry();
const kit = createHealthKit({
  output: { exposeError: false, exposeMetadata: false },
  checks: [
    {
      name: "process",
      type: ["liveness", "readiness", "startup"],
      adapter: { check: async () => ({ status: "ok" }) },
      schedule: { intervalMs: 10_000 },
    },
  ],
  hooks: telemetry.hooks,
});

const port = integerInRange(process.env.METRICS_PORT, 9464, "METRICS_PORT", 0, 65535);
const deadlineMs = integerInRange(
  process.env.SHUTDOWN_DEADLINE_MS,
  10_000,
  "SHUTDOWN_DEADLINE_MS",
  1,
  2_147_483_647,
);
const hostname = process.env.METRICS_HOST ?? "0.0.0.0";

kit.start();
const server = await startPrometheusServer(telemetry.register, port, hostname);
const address = server.address();
const boundPort = address !== null && typeof address === "object" ? address.port : port;
console.info(`Prometheus metrics on http://${hostname}:${boundPort}/metrics`);

let pending: Promise<void> | undefined;
function shutdown() {
  if (pending) return pending;
  kit.beginDrain();
  pending = shutdownWithin(deadlineMs, [
    () => kit.close(),
    () => closeServer(server),
    () => telemetry.provider.shutdown(),
  ]).catch((error: unknown) => {
    console.error(
      error instanceof Error && error.message === "Shutdown deadline exceeded"
        ? "Shutdown deadline exceeded"
        : "Shutdown failed",
    );
    process.exit(1);
  });
  return pending;
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void shutdown();
  });
}
