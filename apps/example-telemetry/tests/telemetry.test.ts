import type { Server } from "node:http";
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import type { ResourceMetrics } from "@opentelemetry/sdk-metrics";
import { createHealthKit, type CheckStatus } from "healthzkit";
import { Counter, register as globalRegister, type Registry } from "@prometheus-io/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  closeServer,
  createHealthTelemetry,
  shutdownWithin,
  startPrometheusServer,
  type HealthTelemetry,
} from "../src/telemetry.ts";

const allowedLabels = ["name", "status", "source"];

afterEach(() => {
  vi.restoreAllMocks();
});

function otelPoints(exported: ResourceMetrics[], name: string) {
  const points: Array<{ attributes: Record<string, unknown>; count: number; sum?: number }> = [];
  for (const resource of exported) {
    for (const scope of resource.scopeMetrics) {
      for (const metric of scope.metrics) {
        if (metric.descriptor.name !== name) continue;
        for (const point of metric.dataPoints) {
          const value = point.value;
          if (typeof value === "number")
            points.push({ attributes: point.attributes, count: value });
          else points.push({ attributes: point.attributes, count: value.count, sum: value.sum });
        }
      }
    }
  }
  return points;
}

function pointValue(
  exported: ResourceMetrics[],
  name: string,
  labels: Record<string, string>,
): number {
  const match = otelPoints(exported, name).find((point) =>
    Object.entries(labels).every(([key, value]) => point.attributes[key] === value),
  );
  expect(match, `${name} ${JSON.stringify(labels)}`).toBeDefined();
  return match?.count ?? 0;
}

async function counterValue(register: Registry, name: string, labels: Record<string, string>) {
  const metric = register.getSingleMetric(name);
  expect(metric).toBeInstanceOf(Counter);
  const snapshot = await (metric as Counter<string>).get();
  return (
    snapshot.values.find((sample) =>
      Object.entries(labels).every(([key, value]) => sample.labels[key] === value),
    )?.value ?? 0
  );
}

function assertLabelKeys(attributes: Record<string, unknown>) {
  expect(Object.keys(attributes).sort()).toEqual([...allowedLabels].sort());
}

async function withTelemetry(
  run: (telemetry: HealthTelemetry, exporter: InMemoryMetricExporter) => Promise<void>,
) {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const telemetry = createHealthTelemetry({ exporter });
  try {
    await run(telemetry, exporter);
  } finally {
    await telemetry.provider.shutdown();
  }
}

function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP port");
  return address.port;
}

describe("health telemetry", () => {
  it("records duration, executions, failures, and status transitions on bounded labels", async () => {
    await withTelemetry(async (telemetry, exporter) => {
      let status: CheckStatus = "ok";
      const kit = createHealthKit({
        output: { exposeError: false, exposeMetadata: false },
        checks: [
          {
            name: "database",
            type: ["readiness"],
            adapter: {
              check: async () => ({
                status,
                error: "secret-error",
                metadata: { token: "secret-meta" },
              }),
            },
          },
        ],
        hooks: telemetry.hooks,
      });
      await kit.checkReadiness();
      status = "degraded";
      await kit.checkReadiness();
      status = "fail";
      await kit.checkReadiness();
      await telemetry.reader.forceFlush();

      const ok = { name: "database", status: "ok", source: "on-demand" };
      const degraded = { name: "database", status: "degraded", source: "on-demand" };
      const fail = { name: "database", status: "fail", source: "on-demand" };
      expect(await counterValue(telemetry.register, "healthzkit_check_executions_total", ok)).toBe(
        1,
      );
      expect(
        await counterValue(telemetry.register, "healthzkit_check_executions_total", degraded),
      ).toBe(1);
      expect(
        await counterValue(telemetry.register, "healthzkit_check_executions_total", fail),
      ).toBe(1);
      expect(await counterValue(telemetry.register, "healthzkit_check_failures_total", fail)).toBe(
        1,
      );
      expect(
        await counterValue(telemetry.register, "healthzkit_check_failures_total", degraded),
      ).toBe(0);
      expect(
        await counterValue(telemetry.register, "healthzkit_check_status_changes_total", ok),
      ).toBe(0);
      expect(
        await counterValue(telemetry.register, "healthzkit_check_status_changes_total", degraded),
      ).toBe(1);
      expect(
        await counterValue(telemetry.register, "healthzkit_check_status_changes_total", fail),
      ).toBe(1);

      const text = await telemetry.register.metrics();
      expect(text).not.toMatch(/secret-error|secret-meta/);
      expect(text).toMatch(
        /healthzkit_check_duration_seconds_count\{name="database",status="fail",source="on-demand"\} [1-9]/,
      );
      for (const line of text.split("\n")) {
        if (!line.startsWith("healthzkit_")) continue;
        const body = /\{([^}]*)\}/.exec(line)?.[1] ?? "";
        for (const key of body.split(",").map((part) => part.split("=")[0])) {
          expect(["name", "status", "source", "le"]).toContain(key);
        }
      }
      expect(globalRegister.getSingleMetric("healthzkit_check_executions_total")).toBeUndefined();

      const exported = exporter.getMetrics();
      expect(pointValue(exported, "healthzkit.check.executions", fail)).toBe(1);
      expect(pointValue(exported, "healthzkit.check.failures", fail)).toBe(1);
      expect(pointValue(exported, "healthzkit.check.status_changes", degraded)).toBe(1);
      const duration = otelPoints(exported, "healthzkit.check.duration").find(
        (point) => point.attributes.status === "fail",
      );
      expect(duration?.count).toBe(1);
      expect(duration?.sum).toBeGreaterThanOrEqual(0);
      for (const point of otelPoints(exported, "healthzkit.check.executions")) {
        assertLabelKeys(point.attributes);
        expect(JSON.stringify(point.attributes)).not.toMatch(/secret-error|secret-meta/);
      }
      await kit.close();
    });
  });

  it("does not count a failure that treatAs remaps before the hook", async () => {
    await withTelemetry(async (telemetry) => {
      const kit = createHealthKit({
        checks: [
          {
            name: "database",
            type: ["readiness"],
            onFail: { treatAs: "degraded" },
            adapter: { check: async () => ({ status: "fail", error: "secret-error" }) },
          },
        ],
        hooks: telemetry.hooks,
      });
      await kit.checkReadiness();
      const degraded = { name: "database", status: "degraded", source: "on-demand" };
      expect(
        await counterValue(telemetry.register, "healthzkit_check_executions_total", degraded),
      ).toBe(1);
      expect(
        await counterValue(telemetry.register, "healthzkit_check_failures_total", {
          ...degraded,
          status: "fail",
        }),
      ).toBe(0);
      await kit.close();
    });
  });

  it("shares one event across concurrent callers", async () => {
    await withTelemetry(async (telemetry) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const kit = createHealthKit({
        checks: [
          {
            name: "database",
            type: ["readiness"],
            adapter: {
              check: async () => {
                calls += 1;
                await gate;
                return { status: "ok" };
              },
            },
          },
        ],
        hooks: telemetry.hooks,
      });
      const pending = Promise.all([kit.checkReadiness(), kit.checkReadiness()]);
      release();
      await pending;
      expect(calls).toBe(1);
      expect(
        await counterValue(telemetry.register, "healthzkit_check_executions_total", {
          name: "database",
          status: "ok",
          source: "on-demand",
        }),
      ).toBe(1);
      await kit.close();
    });
  });

  it("leaves cached and stale reads out of the hook metrics", async () => {
    await withTelemetry(async (telemetry) => {
      let calls = 0;
      const kit = createHealthKit({
        checks: [
          {
            name: "database",
            type: ["readiness"],
            schedule: { intervalMs: 60_000 },
            adapter: {
              check: async () => {
                calls += 1;
                return {
                  status: "ok",
                  error: "secret-error",
                  metadata: { token: "secret-meta" },
                };
              },
            },
          },
        ],
        hooks: telemetry.hooks,
      });
      try {
        kit.start();
        const fresh = await kit.checkReadiness();
        expect(fresh.checks.database?.status).toBe("ok");
        expect(fresh.checks.database?.cachedAt).toBeDefined();
        const again = await kit.checkReadiness();
        expect(again.checks.database?.cachedAt).toBe(fresh.checks.database?.cachedAt);
        expect(calls).toBe(1);

        const cachedAt = Date.parse(fresh.checks.database?.cachedAt ?? "");
        vi.spyOn(Date, "now").mockReturnValue(cachedAt + 120_000);
        const stale = await kit.checkReadiness();
        vi.restoreAllMocks();
        expect(stale.checks.database?.status).toBe("fail");
        expect(stale.checks.database?.cachedAt).toBe(fresh.checks.database?.cachedAt);
        expect(stale.checks.database?.error).toContain("stale");
        expect(calls).toBe(1);

        const scheduled = { name: "database", status: "ok", source: "scheduled" };
        expect(
          await counterValue(telemetry.register, "healthzkit_check_executions_total", scheduled),
        ).toBe(1);
        expect(
          await counterValue(telemetry.register, "healthzkit_check_failures_total", {
            name: "database",
            status: "fail",
            source: "scheduled",
          }),
        ).toBe(0);
        expect(await telemetry.register.metrics()).not.toMatch(/secret-error|secret-meta|stale/);
      } finally {
        await kit.close();
      }
    });
  });

  it("serves the registry and shuts the exporter down inside one deadline", async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const telemetry = createHealthTelemetry({ exporter });
    const kit = createHealthKit({
      checks: [
        {
          name: "process",
          type: ["liveness"],
          adapter: { check: async () => ({ status: "ok" }) },
        },
      ],
      hooks: telemetry.hooks,
    });
    const server = await startPrometheusServer(telemetry.register, 0, "127.0.0.1");
    try {
      await kit.checkLiveness();
      const port = portOf(server);
      const metrics = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get("content-type")).toBe(telemetry.register.contentType);
      expect(await metrics.text()).toContain("healthzkit_check_executions_total");
      const missing = await fetch(`http://127.0.0.1:${port}/metrics?unused=1`);
      expect(missing.status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);

      await shutdownWithin(1_000, [
        () => kit.close(),
        () => closeServer(server),
        () => telemetry.provider.shutdown(),
      ]);
      await expect(fetch(`http://127.0.0.1:${port}/metrics`)).rejects.toThrow();
      expect(
        pointValue(exporter.getMetrics(), "healthzkit.check.executions", {
          name: "process",
          status: "ok",
          source: "on-demand",
        }),
      ).toBe(1);
    } finally {
      if (server.listening) await closeServer(server);
    }
  });

  it("rejects the shared deadline while a shutdown task is still pending", async () => {
    await expect(
      shutdownWithin(30, [() => Promise.resolve(), () => new Promise(() => {})]),
    ).rejects.toThrow("Shutdown deadline exceeded");
    await expect(shutdownWithin(0, [])).rejects.toThrow(RangeError);
    await expect(shutdownWithin(2_147_483_648, [])).rejects.toThrow(RangeError);
  });

  it("finishes the sibling task when one shutdown task rejects", async () => {
    let finished = false;
    await expect(
      shutdownWithin(1_000, [
        () => Promise.reject(new Error("close failed")),
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              finished = true;
              resolve();
            }, 20);
          }),
      ]),
    ).rejects.toThrow("close failed");
    expect(finished).toBe(true);
  });
});
