import { createHealthKit } from "healthzkit";
import { pgAdapter } from "@healthzkit/postgres/pg";
import type { Pool } from "pg";

export function createKit(pool: Pool) {
  return createHealthKit({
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
}
