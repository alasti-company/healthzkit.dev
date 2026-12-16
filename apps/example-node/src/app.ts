import { Hono } from "hono";
import { createFetchHandler, createHealthKit } from "healthzkit";
import { pgAdapter } from "@healthzkit/postgres/pg";
import type { Pool } from "pg";

export function createApplication(pool: Pool) {
  let draining = false;
  const kit = createHealthKit({
    output: { exposeError: false, exposeMetadata: false },
    defaults: { timeout: 2_000 },
    closeTimeoutMs: 5_000,
    checks: [
      {
        name: "process",
        type: ["liveness", "startup"],
        adapter: { check: async () => ({ status: "ok" }) },
      },
      {
        name: "database",
        type: ["readiness"],
        adapter: pgAdapter({ client: pool }),
        schedule: { intervalMs: 5_000 },
      },
    ],
  });
  const app = new Hono();
  const healthHandler = createFetchHandler(kit);
  app.all("/healthz/*", (c) => healthHandler(c.req.raw));
  // Application traffic shares the exact same pool as the readiness adapter.
  app.get("/", async (c) => {
    if (draining) return c.json({ error: "shutting down" }, 503);
    try {
      await pool.query("SELECT 1");
      return c.json({ message: "hello" });
    } catch {
      return c.json({ error: "service unavailable" }, 503);
    }
  });
  return {
    app,
    start: () => kit.start(),
    beginDrain: () => {
      draining = true;
      kit.beginDrain();
      kit.stop();
    },
    close: () => kit.close(),
  };
}
