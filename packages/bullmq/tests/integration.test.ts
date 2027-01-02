import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { describe, expect, it } from "vite-plus/test";
import {
  closeTwice,
  expectNoReconnect,
  marker,
  readinessKit,
  refusedPort,
  serviceUrl,
} from "../../../tools/shared/test-support/integration.ts";
import { bullmqAdapter } from "../src/bullmq.ts";

function queue(host: string, port: number, connectionName?: string) {
  const client = new Queue(`healthzkit-${randomUUID()}`, {
    skipMetasUpdate: true,
    connection: {
      host,
      port,
      ...(connectionName ? { connectionName } : {}),
      connectTimeout: 1_000,
      commandTimeout: 1_000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      enableOfflineQueue: false,
    },
  });
  client.on("error", () => {});
  return client;
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "BullMQ real-service integration",
  () => {
    it("reads empty queue counts repeatedly and leaves the supplied Queue open after kit close", async () => {
      const url = new URL(serviceUrl("REDIS"));
      const name = marker("hz-bullmq");
      const client = queue(url.hostname, Number(url.port || 6379), name);
      // The adapter never opens a connection of its own and has nothing to release.
      const adapter = bullmqAdapter({
        queue: client,
        bullmqVersion: 6,
        thresholds: { waiting: 0, paused: 0 },
      });
      const kit = readinessKit(adapter);
      try {
        await client.waitUntilReady();
        for (let index = 0; index < 5; index++) {
          expect(await adapter.check()).toMatchObject({
            status: "ok",
            metadata: {
              counts: { waiting: 0, paused: 0, prioritized: 0, delayed: 0 },
            },
          });
        }
        const listClients = async () => {
          const redis = await client.getBackend().client;
          return redis.clientList();
        };
        expect(await listClients()).toContain(`name=${name}`);
        await closeTwice(kit);
        expect(await client.getJobCounts("waiting")).toMatchObject({ waiting: 0 });
        expect(await listClients()).toContain(`name=${name}`);
        await client.close();
        expect((await adapter.check()).status).toBe("fail");
      } finally {
        await kit.close();
        await client.close();
      }
    }, 15_000);

    it("reads real backlog states and applies thresholds before and after pausing", async () => {
      const url = new URL(serviceUrl("REDIS"));
      const client = queue(url.hostname, Number(url.port || 6379));
      try {
        await client.waitUntilReady();
        await client.add("waiting", {});
        await client.add("prioritized", {}, { priority: 1 });
        await client.add("delayed", {}, { delay: 3_600_000 });
        const adapter = bullmqAdapter({
          queue: client,
          bullmqVersion: 6,
          thresholds: { waiting: 1, paused: 0, prioritized: 1, delayed: 1 },
        });
        expect(await adapter.check()).toMatchObject({
          status: "ok",
          metadata: { counts: { waiting: 1, paused: 0, prioritized: 1, delayed: 1 }, exceeded: [] },
        });
        for (const state of ["waiting", "prioritized", "delayed"] as const) {
          expect(
            await bullmqAdapter({
              queue: client,
              bullmqVersion: 6,
              thresholds: { [state]: 0 },
            }).check(),
          ).toMatchObject({ status: "degraded", metadata: { exceeded: [state] } });
        }
        await client.pause();
        expect(await adapter.check()).toMatchObject({
          status: "ok",
          metadata: {
            counts: { waiting: 1, paused: 0, prioritized: 1, delayed: 1 },
            exceeded: [],
          },
        });
        expect(
          await bullmqAdapter({
            queue: client,
            bullmqVersion: 6,
            thresholds: { waiting: 0, paused: 0 },
          }).check(),
        ).toMatchObject({ status: "degraded", metadata: { exceeded: ["waiting"] } });
      } finally {
        try {
          await client.obliterate({ force: true });
        } finally {
          await client.close();
        }
      }
    }, 15_000);

    it("bounds refused connections and leaves the supplied Queue for the caller to close", async () => {
      const port = await refusedPort();
      const client = queue("127.0.0.1", port);
      const adapter = bullmqAdapter({ queue: client, bullmqVersion: 6 });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 3; index++) {
          expect((await adapter.check()).status).toBe("fail");
        }
        await closeTwice(kit);
        await expectNoReconnect(port, 400);
      } finally {
        await kit.close();
        await client.close();
      }
    }, 15_000);
  },
);
