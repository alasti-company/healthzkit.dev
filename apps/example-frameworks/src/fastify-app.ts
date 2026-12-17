import Fastify from "fastify";
import type { Pool } from "pg";
import { healthz } from "./healthz-plugin.ts";
import { createKit } from "./kit.ts";

export function createFastifyApplication(pool: Pool) {
  let draining = false;
  const kit = createKit(pool);
  const app = Fastify();
  void app.register(healthz, { kit });
  app.get("/", async (_request, reply) => {
    if (draining) return reply.status(503).send({ error: "shutting down" });
    try {
      await pool.query("SELECT 1");
      return { message: "hello" };
    } catch {
      return reply.status(503).send({ error: "service unavailable" });
    }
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
