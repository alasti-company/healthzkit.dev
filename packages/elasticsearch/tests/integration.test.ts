import { Client, type ClientOptions } from "@elastic/elasticsearch";
import { describe, expect, it } from "vite-plus/test";
import {
  assertDisposed,
  closeTwice,
  expectNoReconnect,
  readinessKit,
  refusedPort,
  servicePort,
  serviceUrl,
  socketsTo,
  waitFor,
} from "../../../tools/shared/test-support/integration.ts";
import { elasticsearchAdapter } from "../src/elasticsearch.ts";

const limits: ClientOptions = {
  requestTimeout: 1_000,
  pingTimeout: 1_000,
  maxRetries: 0,
  resurrectStrategy: "none",
};

function expectReached(status: string): void {
  expect(status === "ok" || status === "degraded").toBe(true);
}

describe.skipIf(process.env.HEALTHZKIT_INTEGRATION !== "1")(
  "elasticsearch real-service integration",
  () => {
    it("reuses a supplied client after probes, a missing-index error, and kit close", async () => {
      const port = servicePort("ELASTICSEARCH");
      const client = new Client({ node: serviceUrl("ELASTICSEARCH"), ...limits });
      const adapter = elasticsearchAdapter({ client });
      const failing = elasticsearchAdapter({
        client,
        metadata: async (resolved) => {
          await resolved.indices.get({ index: "healthzkit-missing" });
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        let steady: string | undefined;
        for (let index = 0; index < 5; index++) {
          const result = await adapter.check();
          expectReached(result.status);
          steady ??= result.status;
          expect(result.status).toBe(steady);
          expect(result.metadata).toMatchObject({
            clusterStatus: expect.stringMatching(/^(green|yellow)$/),
          });
        }
        const baseline = socketsTo(port);
        expect(baseline).toBeGreaterThan(0);
        const failure = await failing.check();
        expect(failure.status).toBe("fail");
        expect(failure.error).toMatchObject({ meta: { statusCode: 404 } });
        expect(socketsTo(port)).toBe(baseline);
        expect((await adapter.check()).status).toBe(steady);
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect((await client.cluster.health()).status).toMatch(/^(green|yellow)$/);
        expect(socketsTo(port)).toBe(baseline);
      } finally {
        await kit.close();
        await client.close();
        await waitFor(() => socketsTo(port) === 0, 2_000);
      }
    }, 15_000);

    it("closes an owned client after a missing-index error and does not reconnect", async () => {
      const port = servicePort("ELASTICSEARCH");
      const baseline = socketsTo(port);
      let fail = true;
      const adapter = elasticsearchAdapter({
        config: { node: serviceUrl("ELASTICSEARCH"), ...limits },
        metadata: async (client) => {
          if (!fail) return {};
          fail = false;
          await client.indices.get({ index: "healthzkit-missing" });
          return {};
        },
      });
      const kit = readinessKit(adapter);
      try {
        const failed = await adapter.check();
        expect(failed.status).toBe("fail");
        expect(failed.error).toMatchObject({ meta: { statusCode: 404 } });
        await waitFor(() => socketsTo(port) > baseline, 2_000);
        const open = socketsTo(port);
        expectReached((await adapter.check()).status);
        expect(socketsTo(port)).toBe(open);
        await closeTwice(kit);
        await waitFor(() => socketsTo(port) === baseline, 2_000);
        assertDisposed(await adapter.check());
        expect(socketsTo(port)).toBe(baseline);
      } finally {
        await kit.close();
      }
    }, 15_000);

    it("reports a refused connection and does not reconnect an owned client", async () => {
      const port = await refusedPort();
      const adapter = elasticsearchAdapter({
        config: { node: `http://127.0.0.1:${port}`, ...limits },
      });
      const kit = readinessKit(adapter);
      try {
        for (let index = 0; index < 3; index++) {
          const result = await adapter.check();
          expect(result.status).toBe("fail");
          expect(result.error).toBeTruthy();
          expect(socketsTo(port)).toBe(0);
        }
        await closeTwice(kit);
        assertDisposed(await adapter.check());
        expect(socketsTo(port)).toBe(0);
        await expectNoReconnect(port, 400);
      } finally {
        await kit.close();
      }
    }, 15_000);
  },
);
