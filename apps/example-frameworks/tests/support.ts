import { vi } from "vite-plus/test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Pool } from "pg";
import { createExpressApplication } from "../src/express-app.ts";
import { createFastifyApplication } from "../src/fastify-app.ts";

export function mockPool(fail = false) {
  const query = vi.fn(async () => {
    if (fail) throw new Error("password=secret internal-host");
    return { rows: [] };
  });
  const release = vi.fn();
  const end = vi.fn(async () => {});
  const pool = {
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
    connect: vi.fn(async () => ({ query, release })),
    query,
    end,
  };
  return { pool: pool as unknown as Pool, query, release, end };
}

export type Framework = "fastify" | "express";

/** Listens on an ephemeral port so tests use real sockets, including keep-alive. */
export async function serve(framework: Framework, pool: Pool) {
  if (framework === "fastify") {
    const application = createFastifyApplication(pool);
    await application.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = application.app.server.address() as AddressInfo;
    return {
      ...application,
      url: `http://127.0.0.1:${port}`,
      closeServer: () => application.app.close(),
    };
  }
  const application = createExpressApplication(pool);
  const server = await new Promise<Server>((resolve) => {
    const listening = application.app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = server.address() as AddressInfo;
  return {
    ...application,
    url: `http://127.0.0.1:${port}`,
    closeServer: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
