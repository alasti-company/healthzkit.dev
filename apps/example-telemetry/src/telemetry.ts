import { createServer, type Server } from "node:http";
import type { Meter } from "@opentelemetry/api";
import {
  ConsoleMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics";
import { Counter, Histogram, Registry } from "@prometheus-io/client";
import type { CheckCompleteEvent, ObservabilityHooks, StatusChangeEvent } from "healthzkit";

const labelNames = ["name", "status", "source"] as const;
type HealthLabel = (typeof labelNames)[number];

export interface HealthTelemetry {
  register: Registry;
  meter: Meter;
  provider: MeterProvider;
  reader: PeriodicExportingMetricReader;
  hooks: ObservabilityHooks;
}

function labels(event: CheckCompleteEvent): Record<HealthLabel, string> {
  return { name: event.name, status: event.status, source: event.source };
}

/**
 * Record executions on a Prometheus registry and an OpenTelemetry meter.
 * Pass an exporter when the process already has one; otherwise metrics are written to the console once a minute.
 */
export function createHealthTelemetry(options?: {
  register?: Registry;
  exporter?: PushMetricExporter;
  exportIntervalMillis?: number;
}): HealthTelemetry {
  const register = options?.register ?? new Registry();
  const duration = new Histogram<HealthLabel>({
    name: "healthzkit_check_duration_seconds",
    help: "Health check execution duration in seconds",
    labelNames: [...labelNames],
    registers: [register],
  });
  const executions = new Counter<HealthLabel>({
    name: "healthzkit_check_executions_total",
    help: "Health check executions",
    labelNames: [...labelNames],
    registers: [register],
  });
  const failures = new Counter<HealthLabel>({
    name: "healthzkit_check_failures_total",
    help: "Health check executions whose effective status is fail",
    labelNames: [...labelNames],
    registers: [register],
  });
  const transitions = new Counter<HealthLabel>({
    name: "healthzkit_check_status_changes_total",
    help: "Per-check effective status transitions after the first observation",
    labelNames: [...labelNames],
    registers: [register],
  });

  const exporter = options?.exporter ?? new ConsoleMetricExporter();
  const reader = new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: options?.exportIntervalMillis ?? 60_000,
  });
  const provider = new MeterProvider({ readers: [reader] });
  const meter = provider.getMeter("healthzkit");
  const otelDuration = meter.createHistogram("healthzkit.check.duration", {
    description: "Health check execution duration",
    unit: "ms",
  });
  const otelExecutions = meter.createCounter("healthzkit.check.executions", {
    description: "Health check executions",
  });
  const otelFailures = meter.createCounter("healthzkit.check.failures", {
    description: "Health check executions whose effective status is fail",
  });
  const otelTransitions = meter.createCounter("healthzkit.check.status_changes", {
    description: "Per-check effective status transitions after the first observation",
  });

  const hooks: ObservabilityHooks = {
    onCheckComplete(event: CheckCompleteEvent) {
      const values = labels(event);
      duration.observe(values, event.duration / 1000);
      executions.inc(values);
      otelDuration.record(event.duration, values);
      otelExecutions.add(1, values);
      if (event.status === "fail") {
        failures.inc(values);
        otelFailures.add(1, values);
      }
    },
    onStatusChange(event: StatusChangeEvent) {
      const values = labels(event);
      transitions.inc(values);
      otelTransitions.add(1, values);
    },
  };

  return { register, meter, provider, reader, hooks };
}

export function startPrometheusServer(
  register: Registry,
  port = 9464,
  hostname = "127.0.0.1",
): Promise<Server> {
  const server = createServer((request, response) => {
    if (request.url?.split("?")[0] !== "/metrics") {
      response.writeHead(404);
      response.end();
      return;
    }
    void register
      .metrics()
      .then((body) => {
        if (response.writableEnded) return;
        response.writeHead(200, { "content-type": register.contentType });
        response.end(body);
      })
      .catch(() => {
        if (response.writableEnded) return;
        response.writeHead(500);
        response.end();
      });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, () => resolve(server));
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

/** Run shutdown tasks together and reject when `deadlineMs` elapses. */
export async function shutdownWithin(
  deadlineMs: number,
  tasks: ReadonlyArray<() => Promise<unknown>>,
): Promise<void> {
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 2_147_483_647) {
    throw new RangeError("deadlineMs must be an integer from 1 to 2147483647");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Shutdown deadline exceeded")), deadlineMs);
  });
  try {
    const settled = await Promise.race([Promise.allSettled(tasks.map((task) => task())), deadline]);
    const reasons = settled.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (reasons.length === 1) throw reasons[0];
    if (reasons.length > 1) throw new AggregateError(reasons, "Shutdown failed");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
