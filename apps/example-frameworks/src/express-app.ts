import express from "express";
import type { Pool } from "pg";
import { healthz } from "./healthz-mount.ts";
import { createKit } from "./kit.ts";

export function createExpressApplication(pool: Pool) {
  let draining = false;
  const kit = createKit(pool);
  const app = express();
  app.use(healthz(kit));
  app.get("/", (_req, res) => {
    if (draining) res.status(503).json({ error: "shutting down" });
    else res.json({ message: "hello" });
  });
  return {
    app,
    kit,
    beginDrain: () => {
      draining = true;
      kit.beginDrain();
      kit.stop();
    },
  };
}
